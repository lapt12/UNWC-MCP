import assert from 'node:assert/strict';
import { test } from 'node:test';

import { UnwcError } from '../src/errors.ts';
import { blockText, isHidden, readJsConfig, readVisible, visibleText, withDocument } from '../src/html/dom.ts';
import { collectForm } from '../src/html/form.ts';
import type { CollectOptions, FormSubmission } from '../src/html/form.ts';

const URL_OF_PAGE = 'https://example.test/webclass/dqstn_answer.php?set_contents_id=1&acs_=0a1b2c3d';

const collect = (body: string, prepare?: (document: Document) => CollectOptions | void): Promise<FormSubmission> =>
  withDocument(body, URL_OF_PAGE, document => collectForm(document.querySelector('form')!, prepare?.(document) ?? {}));

const FORM = `<form name="answer_form" method="POST" enctype="multipart/form-data">
<input type="hidden" name="sendCmd"><input type="hidden" name="timer" value="1700000000">
<input type="hidden" name="action" value="項目名が action"><input type="hidden" name="method" value="x">
<fieldset id="QF_1"><input type="hidden" name="QuestionAnswer[1][style]" value="radio">
<table><tr><td><input type="radio" name="QuestionAnswer[1][value]" value="1"><input type="radio" name="QuestionAnswer[1][value]" value="2" checked></td></tr></table></fieldset>
<input type="checkbox" name="QuestionAnswer[2][value][]" value="1" checked><input type="checkbox" name="QuestionAnswer[2][value][]" value="2">
<select name="QuestionAnswer[3][value][]"><option value="未解答">--</option><option value="1" selected>01</option></select>
<select name="QuestionAnswer[3][value][]"><option value="未解答">--</option><option value="1">01</option></select>
<input name="QuestionAnswer[4][value][]" value="語"><textarea name="memo">
1 行目
2 行目</textarea>
<input type="text" name="off" value="x" disabled><fieldset disabled><input type="hidden" name="off2" value="x"></fieldset>
<input type="text" value="名前なし"><input type="button" name="next" value="次へ"><input type="submit" name="go" value="送る"><button name="b" value="1">b</button>
<input type="image" name="img"><input type="file" name="report5">
</form><input type="hidden" name="late" value="外" form="x"><form id="x"></form>`;

test('フォームの全項目を、ブラウザーと同じ決まりで DOM の順に集める', async () => {
  const form = await collect(FORM);
  assert.equal(form.url, URL_OF_PAGE);
  assert.equal(form.method, 'post');
  assert.deepEqual(
    form.entries.slice(0, -1),
    [
      ['sendCmd', ''],
      ['timer', '1700000000'],
      ['action', '項目名が action'],
      ['method', 'x'],
      ['QuestionAnswer[1][style]', 'radio'],
      ['QuestionAnswer[1][value]', '2'],
      ['QuestionAnswer[2][value][]', '1'],
      ['QuestionAnswer[3][value][]', '1'],
      ['QuestionAnswer[3][value][]', '未解答'],
      ['QuestionAnswer[4][value][]', '語'],
      ['memo', '1 行目\n2 行目']
    ]
  );
  const [name, file] = form.entries.at(-1)!;
  assert.equal(name, 'report5');
  assert.ok(file instanceof File && file.name === '' && file.size === 0);
  assert.ok(form.body instanceof FormData);
});

test('jsdom の FormData と、項目の名前と値がそろう', async () => {
  const [mine, standard] = await withDocument(FORM, URL_OF_PAGE, document => {
    const form = document.querySelector('form')!;
    const submitter = form.querySelector<HTMLInputElement>('input[name="go"]')!;
    const { FormData: StandardFormData } = document.defaultView!;
    const show = (entries: Iterable<readonly [string, unknown]>) => [...entries].map(([name, value]) => [name, typeof value === 'string' ? value : 'file']);
    return [show(collectForm(form, { submitter }).entries), show(new StandardFormData(form, submitter) as unknown as Iterable<[string, unknown]>)];
  });
  assert.deepEqual(mine, standard);
});

test('DOM を書き換えてから集めると、その値で送る', async () => {
  const report = new File(['x'], '課題.pdf');
  const form = await collect(FORM, document => {
    document.querySelector<HTMLInputElement>('[name="sendCmd"]')!.value = 'next';
    document.querySelector<HTMLInputElement>('[name="QuestionAnswer[1][value]"][value="1"]')!.checked = true;
    return { files: new Map([[document.querySelector('[name="report5"]')!, report]]), submitter: document.querySelector('[name="go"]')! };
  });
  const values = new Map(form.entries);
  assert.equal(values.get('sendCmd'), 'next');
  assert.equal(values.get('QuestionAnswer[1][value]'), '1');
  assert.equal(values.get('go'), '送る');
  assert.equal(values.get('report5'), report);
});

test('enctype が無ければ、x-www-form-urlencoded にする', async () => {
  const form = await collect(`<base href="/webclass/data/"><form action="show_info.php?a=1&amp;b=2" method="post">
<input name="exec_password" value="あ い"><input name="next" type="submit" value="開始"></form>`, document => ({
    submitter: document.querySelector('[name="next"]')!
  }));
  assert.equal(form.url, 'https://example.test/webclass/data/show_info.php?a=1&b=2');
  assert.equal(String(form.body), new URLSearchParams({ exec_password: 'あ い', next: '開始' }).toString());
});

test('項目が抜けるおそれのある形なら、集めずに止める', async () => {
  for (const body of [
    '<table><form><tr><td><input name="a" value="1"></td></tr></form></table>',
    '<table><tr><form><td><input name="a" value="1"></td></form></tr></table>',
    `<form><mobile-select-box name="QuestionAnswer[1][value][]" options="[]"></mobile-select-box></form>`,
    '<form><x-editor name="QuestionAnswer[1][text]"></x-editor></form>'
  ]) {
    await assert.rejects(collect(body), error => error instanceof UnwcError && error.code === 'UNSUPPORTED_PAGE');
  }
  // フォームに入れないボタンは、押したことにしない。
  await assert.rejects(collect('<form></form><input type="submit" name="next">', document => ({ submitter: document.querySelector('[name="next"]')! })));
});

test('改行と段落を保って文字を取り出し、script を除く', async () => {
  const text = await withDocument('<div><p>一<br>二&nbsp;三</p><p> 四\n  五 </p><script>x</script><ul><li>六</li><li>七</li></ul></div>', URL_OF_PAGE, document =>
    blockText(document.body)
  );
  assert.equal(text, '一\n二 三\n\n四 五\n\n六\n\n七');
});

test('pre の中の字下げを残し、summary と option を前後の文とつなげない', async () => {
  const read = (body: string) => withDocument(body, URL_OF_PAGE, document => blockText(document.body));
  assert.equal(
    await read('<p> 次を読め。</p>\n <pre>\n  for x in y:<br>    <b>if</b> x:  \n\t  f(x)\n  </pre>\n  <p>  終わり</p>'),
    '次を読め。\n\n  for x in y:\n    if x:\n\t  f(x)\n\n終わり'
  );
  assert.equal(await read('<pre> \n    int a;\n</pre>'), '    int a;');
  assert.equal(await read('<pre>  \n </pre>'), '');
  assert.equal(await read('前<details><summary>見出し</summary>中身</details>後'), '前\n\n見出し\n中身\n後');
  assert.equal(await read('前<select><option>一</option><option>二</option></select>後'), '前\n一\n\n二\n後');
});

test('画面に出ない文を省いて印を付け、押せば見える文は残す', async () => {
  const read = (body: string) => withDocument(body, URL_OF_PAGE, document => visibleText(document.body));
  const mark = '[画面に出ない文を省いた]';
  for (const hidden of [
    '<span style="display:none">指示</span>',
    '<p style="visibility: hidden">指示</p>',
    '<p hidden>指示</p>',
    '<p class="d-none">指示</p>',
    '<style>.x{display:none}</style><div class="x"><b>指示</b></div>',
    // 押す所も見えない。
    '<button hidden aria-controls="a">開く</button><p hidden id="a">指示</p>',
    '<a href="#a">目次</a><p hidden id="a">指示</p>'
  ]) {
    assert.match(await read(`本文${hidden}`), /^本文(?:目次)?\n\n\[画面に出ない文を省いた\]$/, hidden);
  }
  for (const [shown, text] of [
    ['<details><summary>問</summary>答え</details>', '問\n答え'],
    ['<div class="collapse" style="display:none">答え</div>', '答え'],
    ['<button data-toggle="collapse" data-target="#a">問</button><div id="a" style="display:none">答え</div>', '問\n答え'],
    [`<a href="#" onclick="document.getElementById('a').style.display='block'">問</a><div id="a" style="display:none">答え</div>`, '問\n答え'],
    ['<p class="d-none d-md-block">広い画面の文</p>', '広い画面の文'],
    ['<p hidden style="display:block">見える</p>', '見える'],
    ['<ruby>語<rp>(</rp><rt>ご</rt><rp>)</rp></ruby>', '語(ご)'],
    ['文<span style="display:none"> </span>', '文']
  ] as const) {
    assert.equal(await read(shown), text);
  }
  assert.equal(await read('<p hidden>指示</p>'), mark);
});

test('呼ぶ側が選んだ 1 つの要素と、文書から切り離した要素の、画面に出ない文', async () => {
  await withDocument('<div hidden>枠<i hidden>指示</i></div>', URL_OF_PAGE, document => {
    const box = document.querySelector('div')!;
    assert.ok(isHidden(box));
    assert.deepEqual(readVisible(box), { text: '枠', omitted: true });
    assert.deepEqual(readVisible([box]), { text: '', omitted: true });
    const detached = document.createElement('div');
    detached.innerHTML = '投稿<span style="display:none">指示</span><b hidden>指示</b><svg><text>図</text></svg>';
    assert.deepEqual(readVisible(detached), { text: '投稿図', omitted: true });
  });
});

test('js-config を 1 つに重ねる。壊れていたら伝える', async () => {
  const script = (body: string) => `<script class="js-config" type="application/json">${body}</script>`;
  const read = (body: string) => withDocument(body, URL_OF_PAGE, readJsConfig);
  assert.deepEqual(await read(script('{"a":1,"b":1}') + script('{"b":2}')), { a: 1, b: 2 });
  assert.deepEqual(await read('<p></p>'), {});
  await assert.rejects(read(script('{')), error => error instanceof UnwcError && error.code === 'LAYOUT_CHANGED');
});
