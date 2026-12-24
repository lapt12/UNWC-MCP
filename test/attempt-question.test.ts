import assert from 'node:assert/strict';
import { test } from 'node:test';

import { noteEmpty, parseAllQuestions, parseAttachments, parseQuestionPage } from '../src/attempt/question.ts';
import { UnwcError } from '../src/errors.ts';

const PAGE = 'https://example.test/webclass/dqstn_question.php?acs_=0';
const BASE = 'https://example.test/webclass/data/course/1/fake/';
const DOWNLOAD = '/webclass/inc/Views/Tools/direct_download_inspector.php';

const page = (question: string, section = '', head = '') => `<html><head><base href="${BASE}">${head}</head><body>
<table width="95%"><tr><td valign="middle"><div class="question">${question}</div>${section}</td></tr></table>
<script src="/webclass/js/vendor.js"></script><script type="module" src="/webclass/js/preview.js"></script></body></html>`;

async function single(question: string, section?: string, head?: string) {
  const questions = await parseQuestionPage(page(question, section, head), PAGE);
  assert.equal(questions.length, 1);
  return questions[0]!;
}

const isLayoutChanged = (error: unknown) => error instanceof UnwcError && error.code === 'LAYOUT_CHANGED';

test('parseQuestionPage: 段落を保って文を読み、画像と音声は base を基準にした URL にする', async () => {
  const question = await single(
    '<font>図を見て<br>答えよ。<hr><img src="./fig1.png" alt="架空の図"></font>',
    `<div class="section1"><table><tr><td><audio controls><source type="audio/mpeg" src="${DOWNLOAD}/a.mp3?tt=attach&amp;c=1">
      <object><embed src="${DOWNLOAD}/a.mp3?tt=attach&amp;c=1"></object></audio></td></tr></table></div>`
  );
  assert.deepEqual(question, {
    questionNo: null,
    text: '図を見て\n答えよ。\n\n[画像 1]\n\n[音声 2]',
    parts: [],
    media: [
      { type: 'image', url: `${BASE}fig1.png`, name: 'fig1.png' },
      { type: 'audio', url: `https://example.test${DOWNLOAD}/a.mp3?tt=attach&c=1`, name: 'a.mp3' }
    ]
  });
});

test('parseQuestionPage: PDF とリンク。同じファイルは 1 つにまとめ、渡せないリンクは知らせる', async () => {
  const question = await single(
    '<a href="doc.pdf">資料</a><a href="doc.pdf">もう一度</a><embed type="application/pdf" src="doc.pdf"><a href="https://other.test/x">外</a>'
  );
  assert.equal(question.text, '資料[PDF 1]もう一度[PDF 1][PDF 1]外 (https://other.test/x)');
  assert.deepEqual(question.media, [{ type: 'pdf', url: `${BASE}doc.pdf`, name: 'doc.pdf' }]);
  assert.deepEqual(question.parts, []);

  const lost = await single('次を読む。<a href="doc.docx">資料</a><iframe src="https://video.test/1">IFRAME</iframe><img src="data:image/png;base64,AAAA"><a href="#top">上へ</a>');
  assert.equal(lost.text, '次を読む。資料上へ');
  assert.equal(lost.parts.length, 1);
  assert.equal(lost.parts[0]!.kind, 'notice');
  assert.match(lost.parts[0]!.text, /リンク、埋め込まれた動画かページ、場所の分からない画像/);
});

test('parseAttachments: 回答の画面にある担当者の添付を読み、提出したファイルと隠れたリンクは読まない', async () => {
  const link = (name: string, style = '') =>
    `<a href='/webclass/file_down.php?target_type=attach&amp;file=0123&amp;contents_id=1&amp;file_name=${encodeURIComponent(name)}&amp;acs_=0' target='download'${style}> &raquo; 添付ファイル : ${name}</a>`;
  const html = `<form name="answer_form">${link('解答 用紙.pdf')}${link('解答 用紙.pdf')}${link('データ.xlsx')}${link('隠れた.pdf', ' style="display:none"')}
<div hidden>${link('隠れた.docx')}</div><fieldset id="QF_1">${link('提出した.pdf')}</fieldset><div class="d-and-d-upload">${link('提出した 2.pdf')}</div>
${link('前の提出.pdf').replaceAll('=attach', '=answer')}</form>${link('外.pdf')}`;
  const found = await parseAttachments(html, 'https://example.test/webclass/dqstn_answer.php');
  assert.deepEqual(found.map(({ questionNo, media }) => [questionNo, media.type, media.name]), [
    [null, 'pdf', '解答 用紙.pdf'],
    [null, 'pdf', '解答 用紙.pdf'],
    [null, 'file', 'データ.xlsx']
  ]);
  assert.match(found[0]!.media.url, /^https:\/\/example\.test\/webclass\/file_down\.php\?target_type=attach/);

  const all = `<form name="answer_form"><dl class="question" id="id_question_1"></dl><div>${link('1.pdf')}</div><dl class="question" id="id_question_2">${link('2.pdf')}</dl></form>`;
  const numbered = await parseAttachments(all, 'https://example.test/webclass/dqstn_answer_all.php');
  assert.deepEqual(numbered.map(({ questionNo, media }) => [questionNo, media.name]), [[1, '1.pdf'], [2, '2.pdf']]);
});

test('parseQuestionPage: 設問の中の添付 (file_down.php) は、名前をクエリーから読む', async () => {
  const page = `<body><div class="question">次の用紙に書く。<a href="/webclass/file_down.php?file=0123&file_name=${encodeURIComponent('用紙.docx')}&acs_=0">用紙</a></div></body>`;
  const questions = await parseQuestionPage(page, 'https://example.test/webclass/dqstn_question.php');
  assert.deepEqual(questions[0]!.media.map(({ type, name }) => [type, name]), [['file', '用紙.docx']]);
  assert.equal(questions[0]!.text, '次の用紙に書く。用紙[ファイル 1]');
  assert.deepEqual(questions[0]!.parts, []);
});

test('parseQuestionPage: 属性、script、コメント、隠れた文を渡さない', async () => {
  const question = await single(
    `<!-- SECRET1 --><p data-note="SECRET2" title="SECRET3">問い</p><style>.k{display:none}</style>
     <div style="display: none">SECRET4</div><div class="k">SECRET5</div><p hidden>SECRET6</p><p style="visibility:hidden">SECRET7</p>
     <script>const VALUE = 'SECRET8';</script><input type="hidden" value="SECRET9">`
  );
  assert.equal(question.text, '問い');
  assert.ok(!JSON.stringify(question).includes('SECRET'));
  assert.ok(question.parts.some(part => part.kind === 'notice' && part.text.includes('初めは画面に出ない文')));
});

test('parseQuestionPage: 隠れた audio は渡し、隠れた画像は渡さない', async () => {
  const question = await single('<button>再生</button><audio style="display:none" src="b.wav"></audio><img hidden src="c.png">');
  assert.deepEqual(question.media.map(({ type, name }) => [type, name]), [['audio', 'b.wav']]);
});

test('parseQuestionPage: 上付き、下付き、下線、番号つきの選択肢を文に残す', async () => {
  const question = await single(
    'x<sup>2</sup>+H<sub>2</sub>O <sup>(1)</sup><sup>②</sup><span style="text-decoration:underline">goes</span><ol type="A"><li>甲</li><li>乙</li></ol><ol start="3"><li>丙</li></ol>'
  );
  assert.equal(question.text, 'x^{2}+H_{2}O ^{(1)}②<u>goes</u>\n\nA. 甲\n\nB. 乙\n\n3. 丙');
});

test('parseQuestionPage: 文字だけにすると意味が変わる所を残す', async () => {
  for (const [html, text] of [
    ['I <u>&nbsp;&nbsp; </u> it.<u></u>', 'I ____ it.'],
    ['I <input type="text"> it.<input type="hidden" value="SECRET"><textarea></textarea>', 'I ____ it.____'],
    ['He <select><option></option><option>go</option><option>goes</option></select>.', 'He [go / goes].'],
    ['a<sup>(n+1)</sup> f<sup>(2)</sup>(x) 10<sup>2<sup>3</sup></sup> a<sup>*</sup>', 'a^{(n+1)} f^{(2)}(x) 10^{2^{3}} a^{*}'],
    ['<u><span style="text-decoration: underline">w</span></u>', '<u>w</u>'],
    ['<span style="text-decoration: overline">A</span>+B <s>x</s> <del>y</del>', '<overline>A</overline>+B <s>x</s> <s>y</s>'],
    ['<ol style="list-style-type: upper-alpha;"><li>甲</li><li>乙</li></ol>', 'A. 甲\n\nB. 乙'],
    ['<ol style="list-style: none"><li>A 甲</li></ol>', 'A 甲'],
    ['<ol type="i"><li>甲</li><li value="4">乙</li></ol>', 'i. 甲\n\niv. 乙'],
    ['<ol start=""><li>甲</li><li value="x">乙</li></ol>', '1. 甲\n\n2. 乙']
  ] as const) {
    const question = await single(html);
    assert.equal(question.text, text);
    assert.deepEqual(question.parts, []);
  }
});

test('parseQuestionPage: 渡せない内容を、黙って落とさない', async () => {
  for (const [html, reason] of [
    ['<div style="display:none"><img src="a.png"></div>', /画面に出ない/],
    ['<svg><path d="M0 0"/><text>R1</text></svg>', /図か数式/],
    ['<math><mfrac><mi>a</mi><mi>b</mi></mfrac></math>', /図か数式/],
    ['<a href="javascript:void(0)" onclick="show()">資料</a>', /script で開くリンク/],
    ['<video src="m.mp4"></video>', /動画/]
  ] as const) {
    const question = await single(`問い${html}`);
    assert.match(question.parts.map(part => part.text).join(), reason);
    assert.deepEqual(question.media, []);
  }
  const ignored = await single('問い<noscript><img src="track.gif">有効にする</noscript><math-field>x^2</math-field>');
  assert.deepEqual([ignored.text, ignored.media, ignored.parts], ['問いx^2', [], []]);
});

test('parseQuestionPage: WebClass の中の URL も、閉じ忘れで文字になった属性も、文に出さない', async () => {
  const link = await single('<a href="http://example.test/webclass/x.php?acs_=SECRET">資料</a>');
  assert.equal(link.text, '資料');
  assert.match(link.parts[0]!.text, /リンク/);
  for (const tag of ['textarea', 'xmp']) {
    const broken = await single(`問い<${tag}><div class="kakuu-player" data-note="SECRET"></div>`);
    assert.equal(broken.text, '問い');
    assert.ok(!JSON.stringify(broken).includes('SECRET'));
    assert.match(broken.parts[0]!.text, /入力欄/);
  }
});

test('parseQuestionPage: ファイル名の改行を除く', async () => {
  assert.equal((await single('<img src="a%0Ab.png">')).media[0]!.name, 'a b.png');
});

test('parseQuestionPage: 余分な閉じタグで div.question からはみ出した文も読む', async () => {
  assert.equal((await single('<div>前半</div></div>後半')).text.replace(/\s+/g, ' '), '前半 後半');
});

test('parseQuestionPage: 新しいエディターの本文は、属性の HTML を読む', async () => {
  const config = '<script class="js-config" type="application/json">{"question_file_base_url":"/webclass/question.php/fake"}</script>';
  const place = '<div class="previewPlace" data-initial-source="&lt;p&gt;本文&lt;/p&gt;&lt;img src=&quot;@file/g.png&quot;&gt;"></div>';
  const question = await single(place, '', config);
  assert.equal(question.text, '本文\n[画像 1]');
  assert.equal(question.media[0]!.url, 'https://example.test/webclass/question.php/fake/g.png');
  await assert.rejects(single(place), isLayoutChanged);
  await assert.rejects(single('<div class="previewPlace"></div>'), isLayoutChanged);
});

test('parseQuestionPage: 設問の画面でなければ止め、noteEmpty は、何も無い設問にだけ空だと書く', async () => {
  await assert.rejects(parseQuestionPage('<html><body><p>エラー</p></body></html>', PAGE), isLayoutChanged);
  const contents = ['', '答えよ。', '<img src="a.png">', '<iframe src="https://video.test/1"></iframe>', '<div class="kakuu-player"></div><script src="kakuu.js"></script>'];
  const isEmpty = await Promise.all(
    contents.map(async content => {
      const parsed = await parseQuestionPage(page(content), PAGE);
      noteEmpty(parsed);
      return parsed[0]!.parts.some(({ text }) => /見つからない設問/.test(text));
    })
  );
  assert.deepEqual(isEmpty, [true, false, false, false, false]);
});

test('parseQuestionPage: script で動く部品は、中身を読まずに、あることだけを知らせる', async () => {
  for (const script of ['<script src="kakuu.js"></script>', '<script>const WORDS = ["SECRET1"];</script>', '<script type="module">SECRET2</script>']) {
    const question = await single(`聞いて答えよ。<div class="kakuu-player" data-kakuu="SECRET3"></div>${script}`);
    assert.equal(question.text, '聞いて答えよ。');
    assert.deepEqual(question.parts.map(part => part.label), ['読めない部品']);
    assert.ok(!JSON.stringify(question).includes('SECRET'));
  }
  assert.equal((await single('聞く。<button onclick="play()">再生</button>')).parts.length, 1);
  // 余分な閉じタグで、部品が設問の外にはみ出したとき。
  assert.equal((await single('問い</div><div class="kakuu-player"></div><script src="kakuu.js"></script>')).parts.length, 1);
  // データだけの script と、ページの終わりにある WebClass の側の script は数えない。
  assert.deepEqual((await single('問い<script type="application/json">{"a":1}</script>')).parts, []);
  assert.deepEqual((await single('問い')).parts, []);
});

const ALL_PAGE = 'https://example.test/webclass/dqstn_answer_all.php?acs_=0';
const section = (no: number, extra = '') => `${extra}<div class="section"><div class="answer-form-container"><table><tr><td><fieldset id="QF_${no}">
  <input type="hidden" name="QuestionAnswer[${no}][style]" value="radio"><label>選択肢${no}</label></fieldset></td></tr><tr><td class="point">( 2 )</td></tr></table></div></div>`;
const item = (no: number, text: string, extra = '') => `<dl class="question" id="id_question_${no}"><dt>設問 ${no}</dt><dd>${text}</dd></dl>${section(no, extra)}`;
const all = (body: string) =>
  `<html><body><form name="answer_form">${body}<table id="QstnOperation"><tr><td><button id="GradeBtn">採点</button></td></tr></table></form></body></html>`;

test('parseAllQuestions: 閉じ忘れのタグで入れ子が崩れても、設問ごとに分ける', async () => {
  const image = '<div class="section"><a href="/webclass/show_image.php?c=dir&amp;t=image" onclick="x()"><img src="s_pic.jpeg"><br>拡大表示</a></div>';
  const audio = `<div class="section"><audio controls><source type="audio/x-wav" src="${DOWNLOAD}/w.wav"></audio></div>`;
  for (const broken of ['<strong><b>一つ目', '<div><div>一つ目', '<table><tr><td>一つ目', '<ul><li>一つ目', '<p>一つ目</p>']) {
    const questions = await parseAllQuestions(all(item(1, broken, audio) + item(2, '二つ目<strong>', image) + item(3, '三つ目')), ALL_PAGE);
    assert.deepEqual(
      questions.map(({ questionNo, text, media, parts }) => [questionNo, text.replace(/\s+/g, ' '), media.map(({ type, name }) => `${type}:${name}`), parts.length]),
      [
        [1, '一つ目 [音声 1]', ['audio:w.wav'], 0],
        [2, '二つ目 [画像 1]', ['image:pic.jpeg'], 0],
        [3, '三つ目', [], 0]
      ],
      broken
    );
    assert.equal(questions[1]!.media[0]!.url, 'https://example.test/webclass/show_image.php?c=dir&t=image');
  }
});

test('parseAllQuestions: 設問の前の文は次の設問に付け、解答欄の中の文と画面のボタンは付けない', async () => {
  const lead = '<h3>大問</h3><img src="/webclass/m.png"><button>保存</button><p hidden>SECRET</p>';
  const read = async (html: string) => (await parseAllQuestions(html, ALL_PAGE)).map(({ text, media, parts }) => [text.replace(/\s+/g, ' '), media.length, parts.length]);
  assert.deepEqual(await read(all(`<p>共通の文</p>${item(1, '一')}${lead}${item(2, '二')}`)), [
    ['共通の文 一', 0, 0],
    ['大問 [画像 1] 二', 1, 0]
  ]);
  // 前の設問の ol が閉じていなくても、番号が混ざらない。
  assert.deepEqual(await read(all(item(1, '<ol><li>一') + item(2, '二'))), [
    ['1. 一', 0, 0],
    ['二', 0, 0]
  ]);
  // 解答欄の終わりが分からないとき。
  const bare = '<input type="radio" name="QuestionAnswer[1][value]">選択肢';
  assert.deepEqual(await read(all(`<dl class="question" id="id_question_1"><dt>設問 1</dt><dd>一</dd></dl>${bare}${item(2, '二')}`)), [
    ['一', 0, 0],
    ['二', 0, 0]
  ]);
});

test('parseAllQuestions: 部品の知らせは、その部品のある設問にだけ付ける', async () => {
  const questions = await parseAllQuestions(all(item(1, '一') + item(2, '二<script src="kakuu.js"></script>')), ALL_PAGE);
  assert.deepEqual(questions.map(({ parts }) => parts.length), [0, 1]);
  // 最初の設問の前の script は WebClass のもの。余分な閉じタグの後と、設問の間の説明の中は、担当教員のもの。
  const script = '<script>f()</script>';
  const stray = await parseAllQuestions(all(`${script}<p>共通の文</p>${item(1, '一')}${item(2, `二</dd></dl>${script}`)}<p>大問${script}</p>${item(3, '三')}`), ALL_PAGE);
  assert.deepEqual(stray.map(({ parts }) => parts.length), [0, 1, 1]);
});

test('parseAllQuestions: 設問が無い、番号が重なる、解答欄と合わない画面では止める', async () => {
  await assert.rejects(parseAllQuestions(all(''), ALL_PAGE), isLayoutChanged);
  await assert.rejects(parseAllQuestions(all(item(1, '一') + item(1, '二')), ALL_PAGE), isLayoutChanged);
  await assert.rejects(parseAllQuestions(all(`${section(2)}${item(1, '一')}`), ALL_PAGE), isLayoutChanged);
  await assert.rejects(parseAllQuestions(all(`<dl class="question" id="id_question_1"><dt>設問 1</dt><dd>一</dd></dl>${section(2)}`), ALL_PAGE), isLayoutChanged);
});

test('parseQuestionPage: 外の CSS で閉じる文や、透明な文、大きさ 0 の文を渡さず、知らせる', async () => {
  for (const hidden of ['class="collapse"', 'class="hide"', 'class="hidden"', 'style="opacity:0"', 'style="font-size:0px"']) {
    const question = await single(`問い<div ${hidden}>SECRET</div>`);
    assert.equal(question.text, '問い', hidden);
    assert.match(question.parts[0]!.text, /画面に出ない/, hidden);
  }
  for (const shown of ['class="collapse in"', 'style="opacity:0.5"', 'style="color:white"']) assert.equal((await single(`<div ${shown}>問い</div>`)).text, '問い', shown);
  // 空白を消すために、親だけを 0 にする書き方。
  assert.equal((await single('<div style="font-size:0"><span style="font-size:16px">問い</span></div>')).text, '問い');
});
