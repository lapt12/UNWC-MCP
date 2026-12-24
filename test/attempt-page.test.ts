import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findAnswerFrame, parseAnswerPage, parseNavigation } from '../src/attempt/page.ts';
import type { AnswerField, AnswerPage } from '../src/attempt/types.ts';

const ID = 'a'.repeat(32);
const URL_OF_PAGE = `https://example.test/webclass/dqstn_answer.php?set_contents_id=${ID}&acs_=1`;
const base64 = (text: string) => Buffer.from(text).toString('base64');

interface PageOptions {
  hidden?: Record<string, string>;
  button?: Record<string, string>;
  config?: Record<string, unknown>;
  extra?: string;
  buttons?: string;
}

const BUTTONS =
  '<input id="QstnNextBtn" name="next" type="button" value="次のページ"><input id="BkmkBtn" name="bookmark" type="button" value="しおり"><button id="GradeBtn" name="grade" type="button">終了</button>';

/** HTTP で得る形 (tbody が無く、属性の引用符もまちまち)。 */
function pageHtml(body: string, { hidden = {}, button = {}, config = {}, extra = '', buttons = BUTTONS }: PageOptions = {}): string {
  const query = new URLSearchParams({ set_contents_id: ID, page: '2', end_page: '3', time_limit: '0', ans: base64('1!#!1!#!0'), ...button });
  const fields = {
    page: '2',
    time_limit: '0',
    MAX_FILE_SIZE: '314572800',
    button_url: `/webclass/dqstn_button.php?${query}`,
    question_url: 'dqstn_question.php?acs_=2',
    ...hidden
  };
  return `<!DOCTYPE html><html><body onload="javascript:formchanged()"><div class="answer-form">
<form name="answer_form" method="POST" enctype="multipart/form-data">
${Object.entries(fields).map(([name, value]) => `<input type=hidden name="${name}" value="${value.replaceAll('&', '&amp;')}">`).join('\n')}
<input type=hidden name=sendCmd>${body}${buttons}</form></div>${extra}
<script class="js-config" type="application/json">${JSON.stringify({ contents_id: ID, branch_mode: false, contents_end_datetime: 0, deadlineRemainTime: -1, ...config })}</script>
</body></html>`;
}

const question = (no: number, style: string, inner: string, points = 2) =>
  `<table class="qstnoptions"><tr><td><fieldset id="QF_${no}"><input type="hidden" name="QuestionAnswer[${no}][style]" value="${style}">${inner}</fieldset></td></tr><tr><td class="point">( ${points} )</td></tr></table>`;

const option = (type: 'radio' | 'checkbox', no: number, value: number, prefix: string, label: string, checked = false) =>
  `<tr><th class="prefix"><label for="${no}_${value}">${prefix}</label></th><td><input id="${no}_${value}" type="${type}" name="QuestionAnswer[${no}][value]${type === 'radio' ? '' : '[]'}" value="${value}"${checked ? ' checked' : ''}></td><td class="option-label${type === 'radio' ? '' : 's'}"><label for="${no}_${value}">${label}</label></td></tr>`;

const select = (no: number, count: number, chosen = 0) =>
  `<select name="QuestionAnswer[${no}][value][]"><option value="未解答">未解答</option>${Array.from({ length: count }, (_, i) => `<option value="${i + 1}"${chosen === i + 1 ? ' selected' : ''}>語${i + 1}</option>`).join('')}</select>`;

async function read(html: string): Promise<AnswerPage> {
  const page = await parseAnswerPage(html, URL_OF_PAGE);
  assert.ok(page);
  return page;
}

async function readField(body: string, options?: PageOptions): Promise<AnswerField> {
  const { fields } = await read(pageHtml(body, options));
  assert.equal(fields.length, 1);
  return fields[0]!;
}

test('画面の情報と、ページごとに回答済みかを読む', async () => {
  const page = await read(pageHtml(question(2, 'text', '<textarea name="QuestionAnswer[2][value]"></textarea>')));
  assert.equal(page.layout, 'single');
  assert.equal(page.contentsId, ID);
  assert.deepEqual([page.page, page.totalPages], [2, 3]);
  assert.deepEqual(page.pages, [
    { page: 1, answered: true },
    { page: 2, answered: true },
    { page: 3, answered: false }
  ]);
  assert.deepEqual([page.canSuspend, page.canFinish, page.branching], [true, true, false]);
  assert.deepEqual([page.remainingSeconds, page.deadlineRemainingSeconds], [null, null]);
  assert.deepEqual(page.notices, []);
  assert.equal(page.questionUrl, 'https://example.test/webclass/dqstn_question.php?acs_=2');
  assert.ok(page.buttonUrl?.startsWith('https://example.test/webclass/dqstn_button.php?'));
});

test('ans が空か、ページの数と合わなければ、回答済みかは不明にする', async () => {
  const body = question(2, 'text', '<textarea name="QuestionAnswer[2][value]"></textarea>');
  for (const ans of ['', base64('!#!!#!'), base64('0!#!1')]) {
    const page = await read(pageHtml(body, { button: { ans } }));
    assert.deepEqual(page.pages.map(entry => entry.answered), [null, null, null]);
  }
});

test('radio: 選択肢、配点、保存済みの回答を読む。値と違う番号は文に残す', async () => {
  const numbered = await readField(question(2, 'radio', `<table class="seloptions">${option('radio', 2, 1, '1.', 'りんご')}${option('radio', 2, 2, '2.', 'a &lt; b<br>みかん', true)}</table>`));
  assert.deepEqual(numbered, {
    questionNo: 2,
    style: 'radio',
    points: 2,
    choices: [{ value: '1', label: 'りんご' }, { value: '2', label: 'a < b みかん' }],
    rows: [],
    minLength: null,
    maxLength: null,
    saved: '2',
    report: null,
    kind: 'single'
  });
  const lettered = await readField(
    question(2, 'radio', `<table>${option('radio', 2, 1, 'A.', 'りんご')}${option('radio', 2, 2, 'B.', '')}${option('radio', 2, 3, 'C.', '<img src="x.png">')}</table>`)
  );
  assert.deepEqual(lettered.choices.map(choice => choice.label), ['A. りんご', 'B.', 'C. [画像]']);
  assert.equal(lettered.saved, null);
});

test('checkbox: 選んだ値をすべて読む', async () => {
  const field = await readField(
    question(2, 'checkbox', `<table>${option('checkbox', 2, 1, '1.', 'ア', true)}${option('checkbox', 2, 2, '2.', 'イ')}${option('checkbox', 2, 3, '3.', 'ウ', true)}</table>`)
  );
  assert.equal(field.kind, 'multiple');
  assert.deepEqual(field.choices.map(choice => choice.label), ['ア', 'イ', 'ウ']);
  assert.deepEqual(field.saved, ['1', '3']);
});

test('新しいエディターの選択肢は、属性の本文を文にする', async () => {
  const source = '&lt;p&gt;属性の&lt;b&gt;本文&lt;/b&gt;&lt;/p&gt;';
  const field = await readField(question(2, 'radio', `<table>${option('radio', 2, 1, '1.', `<div class="previewPlace" data-initial-source="${source}"></div>`)}</table>`));
  assert.deepEqual(field.choices, [{ value: '1', label: '属性の本文' }]);
});

test('ordinal: 保存済みの順位を、正しい順の行番号に直す', async () => {
  const body = (ranks: number[]) =>
    question(2, 'ordinal', `<table class="selcomplex">${ranks.map((rank, i) => `<tr><th>(${i + 1})</th><td>${select(2, 3, rank)}</td><td>句${i + 1}</td><td></td></tr>`).join('')}</table>`);
  const field = await readField(body([2, 3, 1]));
  assert.equal(field.kind, 'ordering');
  assert.deepEqual(field.rows, [1, 2, 3].map(no => ({ no, label: `句${no}`, options: [] })));
  // 1 番目は 3 行目、2 番目は 1 行目、3 番目は 2 行目。
  assert.deepEqual(field.saved, ['3', '1', '2']);
  assert.deepEqual((await readField(body([0, 1, 0]))).saved, ['2', null, null]);
  assert.equal((await readField(body([0, 0, 0]))).saved, null);
});

test('matching と dropdown と wordinput: 行の見出しと選択肢と、保存済みの回答を行の順に読む', async () => {
  const options = [{ value: '1', label: '語1' }, { value: '2', label: '語2' }];
  const matching = await readField(
    question(2, 'matching', `<table class="selcomplex"><tr><th>(1)</th><td>左 1</td><td>&gt;</td><td>${select(2, 2, 2)}<br></td></tr><tr><th>(2)</th><td>左 2</td><td>&gt;</td><td>${select(2, 2)}</td></tr></table>`)
  );
  assert.deepEqual(matching.rows, [{ no: 1, label: '左 1', options }, { no: 2, label: '左 2', options }]);
  assert.deepEqual(matching.saved, ['2', null]);

  const dropdown = await readField(question(2, 'dropdown', `<table class="selcomplex"><tr><th>(1)</th><td>${select(2, 2)}<br></td></tr></table>`));
  assert.equal(dropdown.kind, 'dropdown');
  assert.deepEqual(dropdown.rows, [{ no: 1, label: '(1)', options }]);
  assert.equal(dropdown.saved, null);

  const words = await readField(
    question(2, 'wordinput', '<table class="wordinput"><tr><td class="prefix">(1)</td><td class="inputField"><input type="text" name="QuestionAnswer[2][value][]" value=""></td></tr><tr><td class="prefix">(2)</td><td class="inputField"><input type="text" name="QuestionAnswer[2][value][]" value="word"></td></tr></table>')
  );
  assert.equal(words.kind, 'words');
  assert.deepEqual(words.rows.map(row => row.label), ['(1)', '(2)']);
  assert.deepEqual(words.saved, [null, 'word']);
});

test('text: 文字数の範囲と保存済みの文を読む。0 は制限なし', async () => {
  const body = (min: number, max: number, text: string) =>
    question(2, 'text', `<textarea class="inputcounter" name="QuestionAnswer[2][text]" data-min-length="${min}" data-max-length="${max}">${text}</textarea>`);
  const field = await readField(body(10, 200, '1 行目\n2 行目'));
  assert.deepEqual([field.kind, field.minLength, field.maxLength, field.saved], ['text', 10, 200, '1 行目\n2 行目']);
  const free = await readField(body(0, 0, ''));
  assert.deepEqual([free.minLength, free.maxLength, free.saved], [null, null, null]);
});

test('report の経路 A: ファイル欄と sendReport から、提出済みかを読む', async () => {
  const inner = (overwrite: boolean) => `<span id="fileQuestionAnswer_5_file"><input type="file" name="QuestionAnswer_5_file"></span><input type="button" value="レポート提出" onclick="sendReport('QuestionAnswer_5_file', ${overwrite})">`;
  const field = await readField(question(5, 'report', inner(false)));
  assert.equal(field.kind, 'report');
  assert.deepEqual(field.report, { route: 'form', acceptedTypes: [], maxBytes: 314572800, allowsMultiple: false, submitted: null });
  assert.equal((await readField(question(5, 'report', inner(true)))).report?.submitted, '');
  // fieldset も style も無い形でも、問題番号を読む。
  const bare = await readField(`<div>${inner(false)}</div>`);
  assert.deepEqual([bare.questionNo, bare.kind, bare.report?.route], [5, 'report', 'form']);
});

/** 実物の形。制限は属性でなく文にあり、送っている間だけ出る絵が隠れている。 */
const realReport = (tips: string) =>
  `<TABLE><TR><TD align=right><span id='fileQuestionAnswer_2_file'><input type="hidden" name="QuestionAnswer[2][value]" value='QuestionAnswer_2_file'><INPUT type="file" name = "QuestionAnswer_2_file"></span></TD></TR><TR><TD align=right>
<div id="loadingQuestionAnswer_2_file" style="display:none" ><br><img src="/webclass/images/loading.gif" alt="loading"/><br>Uploading...</div>
<div id="submitReportQuestionAnswer_2_file"><INPUT name='report_upload' type='button' value='レポート提出' onclick="sendReport('QuestionAnswer_2_file', false)">${tips}</TD></TR></TABLE>`;

test('report の経路 A: 形式と大きさの制限を、画面の文から読む', async () => {
  const limitsOf = async (tips: string) => {
    const field = await readField(question(2, 'report', realReport(tips)));
    assert.deepEqual([field.kind, field.note], ['report', undefined]);
    return [field.report!.acceptedTypes, field.report!.maxBytes];
  };
  const size = (text: string) => `<p class='tips'>最大アップロードファイルサイズ: <b>${text}</b></p></div>`;
  const types = (text: string) => `<p class='tips'>指定された型式のファイルのみ受け付けます -> <b>${text}</b></p>`;
  assert.deepEqual(await limitsOf(size('10 MB') + types('PDF')), [['PDF'], 10 * 1024 * 1024]);
  assert.deepEqual(await limitsOf(size('1.5 KB') + types('Word, PDF')), [['Word', 'PDF'], 1536]);
  assert.deepEqual(await limitsOf(size('300 MB')), [[], 314572800]);
  // 画面の上限のほうが小さければ、そちらを使う。
  assert.deepEqual(await limitsOf(size('1 GB')), [[], 314572800]);
  // 区切りの実物は無いので、広く受ける。
  for (const text of ['Word</b><b>PDF', 'Word<br>PDF', 'WordまたはPDF', 'Word|PDF', 'word と pdf 形式']) {
    assert.deepEqual((await limitsOf(types(text)))[0], ['Word', 'PDF'], text);
  }
  // 形式を読めなければ、制限なしとはみなさない。知らない語が 1 つでも残れば、読めた名前だけで許さない。
  for (const text of ['', 'Word (docx のみ)', 'Word 以外', 'PDF, ZIP']) {
    assert.deepEqual((await limitsOf(types(text)))[0], [`指定された型式のファイルのみ受け付けます -> ${text}`.trim()]);
  }
  assert.deepEqual((await limitsOf(types('PDF') + types('ZIP')))[0], ['指定された型式のファイルのみ受け付けます -> ZIP']);
});

test('report の経路 A: 送っている間だけ出る絵を、「省いた」と知らせない', async () => {
  const page = await read(pageHtml(question(2, 'report', realReport('</div>'))));
  assert.deepEqual(page.notices, []);
});

test('report の経路 B: .d-and-d-upload の属性から、種類、大きさ、提出済みを読む', async () => {
  const upload = (answer: string) =>
    `<div class="d-and-d-upload" id="u" data-qnum="4" data-size-limit="1000000" data-type-limit="Word, PDF" data-allow-multiple="1">${answer}<input type="file"></div>`;
  const expected = { route: 'upload', acceptedTypes: ['Word', 'PDF'], maxBytes: 1000000, allowsMultiple: true, submitted: null };
  for (const body of [question(4, 'report', upload('')), upload('')]) {
    const field = await readField(body);
    assert.deepEqual([field.questionNo, field.kind, field.note], [4, 'report', undefined]);
    assert.deepEqual(field.report, expected);
  }
  const sent = await readField(upload('<span class="answerData" data-file="a.pdf" data-date="2026-01-02" data-time="03:04"></span>'));
  assert.equal(sent.report?.submitted, 'a.pdf');
  const nameless = await readField(upload('<span class="answerData" data-file="" data-date="2026-01-02"></span>'));
  assert.equal(nameless.report?.submitted, '');
});

test('report の経路 B: 属性が空でも、answerData があれば提出済みとする。読めた欄を「読み取れない」と知らせない', async () => {
  const upload = (answer: string) => `<div class="d-and-d-upload" data-qnum="2" data-size-limit="1000" data-type-limit="">${answer}<input type="file"></div>`;
  const sent = await readField(question(2, 'report', upload('<div class="answerData" data-file="" data-date="" data-time=""></div>')));
  assert.equal(sent.report?.submitted, '');
  assert.deepEqual((await read(pageHtml(upload('')))).notices, []);
});

test('report の経路 A が 2 問: それぞれのボタンから提出済みかを読み、対応が分からなければ送らない', async () => {
  const file = (no: number) => `<input type="file" name="QuestionAnswer_${no}_file">`;
  const send = (no: number, overwrite: boolean) => `<input type="button" onclick="sendReport('QuestionAnswer_${no}_file', ${overwrite})">`;
  const readAll = async (body: string) => (await read(pageHtml(`<input type="hidden" name="answerAllForm">${body}`))).fields;
  const inside = await readAll(question(1, 'report', file(1) + send(1, false)) + question(2, 'report', file(2) + send(2, true)));
  assert.deepEqual(inside.map(field => [field.kind, field.report?.submitted]), [['report', null], ['report', '']]);
  const outside = await readAll(question(1, 'report', file(1)) + send(1, false) + question(2, 'report', file(2)) + send(2, true));
  assert.deepEqual(outside.map(field => [field.kind, field.report?.submitted]), [['report', null], ['report', '']]);
  // 問 2 のボタンが無いとき、問 1 のボタンを問 2 のものにしない。
  const lacking = await readAll(question(1, 'report', file(1) + send(1, false)) + question(2, 'report', file(2)));
  assert.deepEqual(lacking.map(field => field.kind), ['report', 'unsupported']);
  // 枠の外のファイル欄を、別の問のものにしない。
  const stray = await readAll(`${question(1, 'report', '<p>レポート</p>')}<div>${file(2)}${send(2, true)}</div>`);
  assert.deepEqual(stray.map(field => [field.questionNo, field.kind]), [[1, 'unsupported'], [2, 'report']]);
});

test('送れない形は unsupported にし、理由を付ける', async () => {
  const radio = option('radio', 2, 1, '1.', 'ア');
  const cases: [string, string, RegExp][] = [
    ['知らない style', question(2, 'numberinput', '<input type="text" name="QuestionAnswer[2][value]">'), /numberinput/],
    ['style が無い', '<fieldset id="QF_2"><input type="text" name="QuestionAnswer[2][value]"></fieldset>', /style/],
    ['mobile-select-box', question(2, 'dropdown', '<mobile-select-box name="QuestionAnswer[2][value][]" options="[]"></mobile-select-box>'), /mobile-select-box/],
    ['選択肢の自由記述', question(2, 'radio', `<table>${radio}</table><input type="text" name="QuestionAnswer[2][text]">`), /知らない入力欄/],
    ['選択肢が無い', question(2, 'radio', ''), /見つからない/],
    ['書き換えられない', question(2, 'radio', `<table>${radio.replace('<input ', '<input disabled ')}</table>`), /書き換えられない/],
    ['順位の数が違う', question(2, 'ordinal', `<table><tr><th>(1)</th><td>${select(2, 3)}</td><td>句</td></tr></table>`), /順位/],
    ['未解答が無い', question(2, 'dropdown', '<select name="QuestionAnswer[2][value][]"><option value="1">1</option><option value="2">2</option></select>'), /未回答/],
    ['経路の分からないレポート', question(2, 'report', '<p>レポート</p>'), /ファイルの欄/],
    ['提出のボタンが無い', question(2, 'report', '<input type="file" name="QuestionAnswer_2_file">'), /sendReport/],
    ['レポートの知らない欄', question(2, 'report', `<input type="file" name="QuestionAnswer_2_file"><textarea name="QuestionAnswer[2][text]"></textarea><input type="button" onclick="sendReport('QuestionAnswer_2_file', false)">`), /知らない入力欄/],
    ['非同期の欄の知らない欄', question(2, 'report', '<div class="d-and-d-upload" data-qnum="2" data-type-limit=""></div><textarea name="comment"></textarea>'), /知らない入力欄/],
    ['記述式に付くファイル欄', question(2, 'text', '<textarea name="QuestionAnswer[2][text]"></textarea><div class="d-and-d-upload" data-qnum="2" data-type-limit=""></div>'), /知らない入力欄/],
    ['fieldset ごと書き換えられない', question(2, 'radio', `<table>${radio}</table>`).replace('<fieldset', '<fieldset disabled'), /書き換えられない/],
    ['同じ値の選択肢', question(2, 'radio', `<table>${radio}${radio}</table>`), /重複/]
  ];
  for (const [what, body, reason] of cases) {
    const field = await readField(body);
    assert.equal(field.kind, 'unsupported', what);
    assert.match(field.note ?? '', reason, what);
  }
});

test('table の直下の form では、すべての解答欄を unsupported にする', async () => {
  const html = pageHtml(question(2, 'text', '<textarea name="QuestionAnswer[2][value]"></textarea>'))
    .replace('<form ', '<table><form ')
    .replace('<input type=hidden name="page"', '<tr><td><input type=hidden name="page"')
    .replace('</form>', '</td></tr></form></table>');
  const { fields } = await read(html);
  assert.deepEqual(fields.map(field => field.kind), ['unsupported']);
  assert.match(fields[0]!.note ?? '', /table の直下/);
});

test('全問 1 ページ: 設問ごとに読み、設問文の URL は返さない', async () => {
  const buttonUrl = '/webclass/dqstn_button.php?single_page=1&time_limit=0';
  const html = pageHtml(
    `<input type="hidden" name="answerAllForm">${[1, 2, 3]
      .map(no => `<dl class="question" id="id_question_${no}"><dt>設問 ${no}</dt><dd><strong>文</dd></dl><div class="section">${question(no, 'radio', `<table>${option('radio', no, 1, 'A.', `選択肢 ${no}`, no === 2)}</table>`, no)}<input name="saveanswer" type="button" onclick="submitCheckText(${no})"></div>`)
      .join('')}`,
    { hidden: { button_url: buttonUrl, page: '10' }, config: { branch_mode: undefined }, buttons: '<button id="GradeBtn" name="grade" type="button">終了</button>' }
  );
  const page = await read(html);
  assert.deepEqual([page.layout, page.page, page.totalPages, page.pages, page.questionUrl, page.canSuspend, page.canFinish], ['all', 10, null, [], null, false, true]);
  assert.deepEqual(page.fields.map(field => [field.questionNo, field.points, field.saved]), [[1, 1, null], [2, 2, '1'], [3, 3, null]]);
  assert.deepEqual(page.notices, []);
});

test('時間: 残り時間と締切を読み、制限があるのに読めなければ知らせる', async () => {
  const body = question(2, 'text', '<textarea name="QuestionAnswer[2][value]"></textarea>');
  const limited = await read(pageHtml(body, { hidden: { time_limit: '10' }, extra: '<input type="hidden" id="RemainSecondAtStart" value="590">', config: { deadlineRemainTime: 3600, contents_end_datetime: 1893456000 } }));
  assert.deepEqual([limited.remainingSeconds, limited.deadlineRemainingSeconds, limited.notices], [590, 3600, []]);
  const free = await read(pageHtml(body, { extra: '<input type="hidden" id="RemainSecondAtStart" value="-1">' }));
  assert.deepEqual([free.remainingSeconds, free.notices], [null, []]);
  const unknown = await read(pageHtml(body, { hidden: { time_limit: '10' } }));
  assert.equal(unknown.remainingSeconds, null);
  assert.match(unknown.notices.join(), /残り時間を読み取れなかった/);
});

test('分岐、終了できない印、知らせの文を読む', async () => {
  const page = await read(
    pageHtml(question(2, 'text', '<textarea name="QuestionAnswer[2][value]"></textarea>'), {
      config: { branch_mode: true },
      extra: '<div class="errorReport">入力に誤りがあります。</div><div class="infoReport"></div>',
      buttons: '<button name="grade" type="button">終了</button><input type="hidden" name="continuebutton" value="1">'
    })
  );
  assert.deepEqual([page.branching, page.canFinish, page.canSuspend], [true, false, false]);
  assert.deepEqual(page.notices, ['入力に誤りがあります。']);
});

test('設問の無いページと、解答欄を読めないページを区別する', async () => {
  const empty = await read(pageHtml('<p>説明だけのページ</p>'));
  assert.deepEqual(empty.fields, []);
  assert.match(empty.notices.join(), /解答欄は無い/);
  await assert.rejects(parseAnswerPage(pageHtml('<input type="text" name="Answer2">'), URL_OF_PAGE), { code: 'LAYOUT_CHANGED' });
  await assert.rejects(parseAnswerPage(pageHtml('', { hidden: { page: '' } }), URL_OF_PAGE), { code: 'LAYOUT_CHANGED' });
  assert.equal(await parseAnswerPage('<html><body>終わりました</body></html>', URL_OF_PAGE), undefined);
});

test('frameset から回答の画面の URL を取る', async () => {
  const url = 'https://example.test/webclass/qstn_frame.php';
  const frames = (answer: string) => `<html><frameset rows="50,*"><frame name="webclass_title" src="title_simple.php">${answer}</frameset></html>`;
  assert.equal(await findAnswerFrame(frames('<frame name="answer" src="dqstn_answer.php?a=1&amp;acs_=2">'), url), 'https://example.test/webclass/dqstn_answer.php?a=1&acs_=2');
  assert.equal(await findAnswerFrame(frames('<frame name="resultmenu" src="menu.php">'), url), undefined);
  assert.equal(await findAnswerFrame('<html><body></body></html>', url), undefined);
  await assert.rejects(findAnswerFrame(frames('<frame name="answer">'), url), { code: 'LAYOUT_CHANGED' });
});

test('移動の画面: あるボタンだけを使えるとし、番号の一覧を読む', async () => {
  const buttonUrl = (query: string) => `https://example.test/webclass/dqstn_button.php?set_contents_id=${ID}&${query}`;
  const outer = (buttons: string, query: string) =>
    `<form name="button_form">${buttons}</form><div id="TOC"><iframe id="TOCContent" src="dqstn_button.php?${query}&amp;myFrameName=toc"></iframe></div>`;
  const button = (name: string) => `<button name="${name}" type="button">x</button>`;

  const middle = await parseNavigation(outer(['pre', 'next', 'bookmark', 'grade'].map(button).join(''), 'page=2&amp;end_page=3'), buttonUrl('page=2&end_page=3'));
  assert.deepEqual(middle, { canNext: true, canPrevious: true, jumpTo: [1, 2, 3], canFinish: true, canSuspend: true });

  // 番号の一覧が文字だけの教材。
  const query = 'page=1&end_page=3&show_current_question=1';
  const fixed = await parseNavigation(outer(`[前のページ]${button('next')}`, query.replaceAll('&', '&amp;')), buttonUrl(query));
  assert.deepEqual(fixed, { canNext: true, canPrevious: false, jumpTo: [], canFinish: false, canSuspend: false });

  // 前へ戻るボタンが無ければ、番号でも戻らない。
  assert.deepEqual((await parseNavigation(outer(button('next'), 'page=2&amp;end_page=3'), buttonUrl('page=2&end_page=3'))).jumpTo, []);

  // 最後のページと、押せないボタン。
  const last = outer(`${button('pre')}<button name="grade" type="button" disabled>x</button>`, 'page=3&amp;end_page=3');
  assert.deepEqual(await parseNavigation(last, buttonUrl('page=3&end_page=3')), { canNext: false, canPrevious: true, jumpTo: [1, 2, 3], canFinish: false, canSuspend: false });

  const list = '<input type="button" name="page_num" value=" 1 " onclick="javascript:setpage(1)"><input type="button" name="page_num" value=" 2 " onclick="javascript:setpage(2)">';
  assert.deepEqual((await parseNavigation(list, buttonUrl('page=1&end_page=2'))).jumpTo, [1, 2]);

  const all = await parseNavigation('<div id="WsTitle"><h1>教材</h1></div>', buttonUrl('single_page=1'));
  assert.deepEqual(all, { canNext: false, canPrevious: false, jumpTo: [], canFinish: true, canSuspend: true });
  await assert.rejects(parseNavigation('<html><body>エラー</body></html>', buttonUrl('page=1&end_page=2')), { code: 'LAYOUT_CHANGED' });
});

test('parseAnswerPage: 選択肢と行の見出しの、画面に出ない文を渡さず、知らせる', async () => {
  const marks = [
    '<span style="display:none">SECRET</span>',
    '<span style="visibility:hidden">SECRET</span>',
    '<b hidden>SECRET</b>',
    '<span class="collapse">SECRET</span>',
    '<span style="opacity:0">SECRET</span>'
  ];
  for (const mark of marks) {
    const body =
      question(1, 'radio', `<table>${option('radio', 1, 1, `A.${mark}`, `架空の丸${mark}`)}${option('radio', 1, 2, 'B.', '架空の四角')}</table>`) +
      question(2, 'matching', `<table><tr><td>架空国${mark}</td><td>&gt;</td><td>${select(2, 2)}</td></tr></table>`);
    const page = await read(pageHtml(`<input type="hidden" name="answerAllForm">${body}`));
    assert.doesNotMatch(JSON.stringify(page.fields), /SECRET/, mark);
    assert.deepEqual(page.fields[0]!.choices.map(({ label }) => label), ['A. 架空の丸', 'B. 架空の四角']);
    assert.deepEqual([page.fields[1]!.rows[0]!.label, page.fields[1]!.kind], ['架空国', 'matching']);
    assert.match(page.notices.join(), /画面に出ない文/);
  }
});
