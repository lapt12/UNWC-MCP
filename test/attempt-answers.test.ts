import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findUnsaved, validateAnswers, writeAnswers } from '../src/attempt/answers.ts';
import { parseAnswerPage } from '../src/attempt/page.ts';
import type { AnswerField, AnswerInput, AnswerKind, AnswerPage, AnswerRow, AnswerValue, Choice } from '../src/attempt/types.ts';
import { UnwcError } from '../src/errors.ts';
import type { UnwcErrorCode } from '../src/errors.ts';
import { withDocument } from '../src/html/dom.ts';
import { collectForm } from '../src/html/form.ts';

const URL_OF_PAGE = 'https://example.test/webclass/dqstn_answer.php?set_contents_id=1';

const choices = (...values: string[]): Choice[] => values.map(value => ({ value, label: `選択肢 ${value}` }));
const rows = (count: number, options: Choice[] = []): AnswerRow[] =>
  Array.from({ length: count }, (_, i) => ({ no: i + 1, label: `(${i + 1})`, options }));

const field = (questionNo: number, kind: AnswerKind, style: string, rest: Partial<AnswerField> = {}): AnswerField => ({
  questionNo,
  style,
  kind,
  points: null,
  choices: [],
  rows: [],
  minLength: null,
  maxLength: null,
  saved: null,
  report: null,
  ...rest
});

const pageOf = (fields: AnswerField[]): AnswerPage => ({
  url: URL_OF_PAGE,
  layout: 'all',
  contentsId: '1',
  contentsName: null,
  page: 1,
  totalPages: 1,
  pages: [],
  canSuspend: true,
  canFinish: true,
  branching: false,
  remainingSeconds: null,
  deadlineRemainingSeconds: null,
  notices: [],
  questionUrl: null,
  buttonUrl: null,
  fields
});

const PAGE = pageOf([
  field(1, 'single', 'radio', { choices: choices('1', '2', '3') }),
  field(2, 'multiple', 'checkbox', { choices: choices('1', '2', '3') }),
  field(3, 'ordering', 'ordinal', { rows: rows(3) }),
  field(4, 'matching', 'matching', { rows: rows(2, choices('1', '2')) }),
  field(5, 'dropdown', 'dropdown', { rows: rows(3, choices('1', '2')) }),
  field(6, 'words', 'wordinput', { rows: rows(2) }),
  field(7, 'text', 'text', { minLength: 3, maxLength: 6 }),
  field(8, 'report', 'report'),
  field(9, 'unsupported', 'matrix')
]);

const select = (n: number, values: string[], selected?: string) =>
  `<tr><td><select name="QuestionAnswer[${n}][value][]"><option value="Not answered">--</option>` +
  `${values.map(value => `<option value="${value}"${value === selected ? ' selected' : ''}>${value}</option>`).join('')}</select></td></tr>`;
const fieldset = (n: number, style: string, body: string) =>
  `<fieldset id="QF_${n}"><input type="hidden" name="QuestionAnswer[${n}][style]" value="${style}"><table>${body}</table></fieldset>`;

/** 保存済みの回答が入った画面。 */
const HTML = `<body><select name="QuestionAnswer[3][value][]"><option>フォームの外</option></select>
<form name="answer_form" method="POST" enctype="multipart/form-data"><input type="hidden" name="sendCmd"><input type="hidden" name="page" value="1">
${fieldset(1, 'radio', ['1', '2', '3'].map(v => `<tr><td><input type="radio" name="QuestionAnswer[1][value]" value="${v}"${v === '1' ? ' checked' : ''} onclick="javascript:textClear('QuestionAnswer[1][text]')"></td></tr>`).join('') + '<tr><td><input type="text" name="QuestionAnswer[1][text]" value="前の記述"></td></tr>')}
${fieldset(2, 'checkbox', ['1', '2', '3'].map(v => `<tr><td><input type="checkbox" name="QuestionAnswer[2][value][]" value="${v}"${v === '3' ? '' : ' checked'}></td></tr>`).join(''))}
${fieldset(3, 'ordinal', ['1', '2', '3'].map(v => select(3, ['1', '2', '3'], v)).join(''))}
${fieldset(4, 'matching', select(4, ['1', '2'], '2') + select(4, ['1', '2'], '2'))}
${fieldset(5, 'dropdown', select(5, ['1', '2'], '1') + select(5, ['1', '2']) + select(5, ['1', '2']))}
${fieldset(6, 'wordinput', '<tr><td><input type="text" maxlength="5" name="QuestionAnswer[6][value][]" value="前"></td></tr><tr><td><input type="text" maxlength="5" name="QuestionAnswer[6][value][]" value="前"></td></tr>')}
${fieldset(7, 'text', '<tr><td><textarea class="inputcounter" name="QuestionAnswer[7][text]">前の文</textarea></td></tr>')}
</form></body>`;

type Entries = [string, unknown][];

/** 書き込んだ後にフォームが送る項目。jsdom の FormData とも比べる。 */
const entriesAfter = (answers: AnswerInput[], html = HTML, page = PAGE): Promise<Entries> =>
  withDocument(html, URL_OF_PAGE, document => {
    writeAnswers(document, page, answers);
    const form = document.querySelector<HTMLFormElement>('form[name="answer_form"]')!;
    const entries = collectForm(form).entries.map(([name, value]): [string, unknown] => [name, value]);
    assert.deepEqual(entries, [...new document.defaultView!.FormData(form)]);
    return entries;
  });
const valuesOf = (entries: Entries, n: number) =>
  entries.filter(([name]) => name.startsWith(`QuestionAnswer[${n}]`) && !name.endsWith('[style]')).map(([, value]) => value);

const input = (questionNo: number, value: AnswerValue): AnswerInput => ({ questionNo, value });
const hasCode = (code: UnwcErrorCode, text = /./) => (error: unknown) =>
  error instanceof UnwcError && error.code === code && text.test(error.message);

test('種類ごとの回答を書くと、フォームの項目が期待どおりになり、答えていない問題は変わらない', async () => {
  const before = await entriesAfter([]);
  const after = await entriesAfter([
    input(1, '3'),
    input(2, ['3', '1']),
    input(3, ['3', '1', '2']),
    input(4, [null, '1']),
    input(5, ['2', null, '1']),
    input(6, ['語', null]),
    input(7, '一\r\n二三')
  ]);
  assert.deepEqual(valuesOf(after, 1), ['3', ''], '前の選択が外れ、画面と同じく自由記述も空になる');
  assert.deepEqual(valuesOf(after, 2), ['1', '3']);
  assert.deepEqual(valuesOf(after, 3), ['2', '3', '1'], '行 3、行 1、行 2 の順なので、行 1 は 2 番目');
  assert.deepEqual(valuesOf(after, 4), ['Not answered', '1']);
  assert.deepEqual(valuesOf(after, 5), ['2', 'Not answered', '1']);
  assert.deepEqual(valuesOf(after, 6), ['語', '']);
  assert.deepEqual(valuesOf(after, 7), ['一\n二三']);
  assert.deepEqual(after.map(([name]) => name), before.map(([name]) => name));

  const only = await entriesAfter([input(4, ['1', '2'])]);
  const others = (entries: Entries) => entries.filter(([name]) => !name.startsWith('QuestionAnswer[4]'));
  assert.deepEqual(others(only), others(before));
});

test('空の配列で checkbox を全部外せる。同じ radio を選び直しても、自由記述は消えない', async () => {
  const entries = await entriesAfter([input(1, '1'), input(2, [])]);
  assert.deepEqual(valuesOf(entries, 1), ['1', '前の記述']);
  assert.deepEqual(valuesOf(entries, 2), []);
});

test('記述式の改行は、どう書いても CRLF を 1 つだけ送る', async () => {
  for (const value of ['a\nb', 'a\r\nb', 'a\rb']) {
    const sent = await withDocument(HTML, URL_OF_PAGE, document => {
      writeAnswers(document, PAGE, [input(7, value)]);
      return new Response(collectForm(document.querySelector('form')!).body).text();
    });
    assert.match(sent, /name="QuestionAnswer\[7\]\[text\]"\r\n\r\na\r\nb\r\n--/);
  }
});

const INVALID: [string, AnswerInput[], RegExp][] = [
  ['無い問題番号', [input(99, '1')], /問題 99: このページに無い/],
  ['同じ問題番号の重複', [input(1, '1'), input(1, '2')], /2 つ以上/],
  ['single に無い値', [input(1, '4')], /使える値: 1、2、3/],
  ['single に空文字', [input(1, '')], /選択肢に無い/],
  ['single に配列', [input(1, ['1'])], /文字列で 1 つ/],
  ['multiple に文字列', [input(2, '1')], /配列/],
  ['multiple に無い値', [input(2, ['1', '4'])], /選択肢に無い/],
  ['multiple に null', [input(2, [null])], /選択肢に無い/],
  ['multiple の重複', [input(2, ['1', '1'])], /同じ選択肢/],
  ['ordering の行の数', [input(3, ['1', '2'])], /3 行あるが、回答は 2 個/],
  ['ordering の空の配列', [input(3, [])], /3 行あるが/],
  ['ordering の重複', [input(3, ['1', '2', '2'])], /同じ行番号/],
  ['ordering に無い行', [input(3, ['1', '2', '4'])], /行番号/],
  ['ordering に null', [input(3, ['1', '2', null])], /行番号/],
  ['matching の行の数', [input(4, ['1', '2', '1'])], /2 行あるが、回答は 3 個/],
  ['matching に無い値', [input(4, ['1', '3'])], /2 行目: 選択肢に無い/],
  ['dropdown に未解答の値そのもの', [input(5, ['Not answered', '1', '1'])], /1 行目: 選択肢に無い/],
  ['words の行の数', [input(6, ['a'])], /2 行あるが、回答は 1 個/],
  ['words に文字列', [input(6, 'a')], /配列/],
  ['words の改行', [input(6, ['a\nb', ''])], /改行/],
  ['text に配列', [input(7, ['abc'])], /文字列/],
  ['text が短い', [input(7, 'ab')], /2 文字しかない。3 文字以上/],
  ['text が長い', [input(7, '1234567')], /7 文字ある。6 文字以内/],
  ['text の絵文字は 2 文字', [input(7, '\u{1F600}\u{1F600}\u{1F600}a')], /7 文字ある/],
  ['report', [input(8, 'file')], /webclass_submit_report/],
  ['unsupported', [input(9, '1')], /対応していない解答欄 \(matrix\)/]
];

test('だめな回答は VALIDATION で断り、正しい回答が混ざっていても DOM を変えない', async () => {
  for (const [name, answers, message] of INVALID) {
    assert.throws(() => validateAnswers(PAGE, answers), hasCode('VALIDATION', message), name);
    await withDocument(HTML, URL_OF_PAGE, document => {
      const entries = () => [...new document.defaultView!.FormData(document.querySelector('form')!)];
      const before = entries();
      const valid = [input(4, ['1', '1']), input(6, ['x', 'y'])].filter(good => answers.every(bad => bad.questionNo !== good.questionNo));
      assert.throws(() => writeAnswers(document, PAGE, [...valid, ...answers]), hasCode('VALIDATION'), name);
      assert.deepEqual(entries(), before, name);
    });
  }
});

test('文字数の境目と、空欄と、CRLF を 1 文字とする数え方', () => {
  for (const value of ['123', '123456', '', '12\r\n\r\n5', '\u{1F600}\u{1F600}\u{1F600}']) validateAnswers(PAGE, [input(7, value)]);
  validateAnswers(PAGE, []);
  const free = pageOf([field(7, 'text', 'text')]);
  validateAnswers(free, [input(7, 'あ'.repeat(20_000))]);
});

test('問題が 2 つ以上あれば、まとめて伝え、回答の本文は文に入れない', () => {
  assert.throws(
    () => validateAnswers(PAGE, [input(1, 'ひみつ'), input(7, 'ひみつの長い回答')]),
    (error: UnwcError) => /問題 1: .*\n問題 7: /.test(error.message) && !`${error.message}${error.next}`.includes('ひみつ')
  );
});

test('画面の解答欄が、読んだときと違えば、何も書かずに止める', async () => {
  const cases: [string, string, string, AnswerInput, UnwcErrorCode][] = [
    ['欄が無い', 'QuestionAnswer[5]', 'QuestionAnswer[50]', input(5, ['1', null, null]), 'LAYOUT_CHANGED'],
    ['種類が違う', 'value="dropdown"', 'value="matching"', input(5, ['1', null, null]), 'LAYOUT_CHANGED'],
    ['フォームが無い', 'name="answer_form"', 'name="QuestionForm"', input(5, ['1', null, null]), 'LAYOUT_CHANGED'],
    ['行が増えた', select(5, ['1', '2'], '1'), select(5, ['1', '2'], '1').repeat(2), input(5, ['1', null, null]), 'LAYOUT_CHANGED'],
    ['選べない option', '<option value="2" selected>', '<option value="2" disabled>', input(4, [null, '2']), 'LAYOUT_CHANGED'],
    ['順位が足りない', '<option value="3" selected>', '<option value="9">', input(3, ['1', '2', '3']), 'LAYOUT_CHANGED'],
    ['radio でない', 'type="radio"', 'type="checkbox"', input(1, '2'), 'LAYOUT_CHANGED'],
    ['書き換えられない欄', '<textarea', '<textarea disabled', input(7, 'abc'), 'UNSUPPORTED_PAGE'],
    ['記述の欄が 2 つ', '<textarea', '<input type="text" name="QuestionAnswer[7][value]"><textarea', input(7, 'abc'), 'UNSUPPORTED_PAGE'],
    ['1 行の欄の文字数', 'maxlength="5"', 'maxlength="2"', input(6, ['abc', '']), 'VALIDATION'],
    ['記述式が 1 行の欄なのに改行', '<textarea class="inputcounter" name="QuestionAnswer[7][text]">前の文</textarea>', '<input type="text" name="QuestionAnswer[7][text]" value="前の文">', input(7, 'a\nbc'), 'VALIDATION'],
    ['fieldset ごと書き換えられない', '<fieldset id="QF_4"', '<fieldset disabled id="QF_4"', input(4, ['1', '1']), 'UNSUPPORTED_PAGE'],
    ['読み取り専用の欄', '<textarea', '<textarea readonly', input(7, 'abc'), 'UNSUPPORTED_PAGE'],
    ['選べない optgroup', '<option value="2" selected>2</option>', '<optgroup disabled><option value="2">2</option></optgroup>', input(4, [null, '2']), 'LAYOUT_CHANGED'],
    ['先頭が「未解答」でない', '<option value="Not answered">--</option>', '', input(4, ['1', '2']), 'LAYOUT_CHANGED'],
    ['単語の欄の形が違う', '<input type="text" maxlength', '<input type="number" maxlength', input(6, ['語', '']), 'LAYOUT_CHANGED'],
    ['選択肢が重複', 'value="3" onclick', 'value="2" onclick', input(1, '2'), 'LAYOUT_CHANGED']
  ];
  for (const [name, from, to, answer, code] of cases) {
    const html = HTML.replaceAll(from, to);
    assert.notEqual(html, HTML, name);
    await withDocument(html, URL_OF_PAGE, document => {
      const entries = () => [...new document.defaultView!.FormData(document.querySelector('form')!)];
      const before = entries();
      assert.throws(() => writeAnswers(document, PAGE, [input(2, ['3']), answer]), hasCode(code), name);
      assert.deepEqual(entries(), before, name);
    });
  }
});

test('「未解答」の option が無い select は、空けたまま送れないので止める', async () => {
  const page = pageOf([field(5, 'dropdown', 'dropdown', { rows: rows(1, choices('1', '2')) })]);
  const html = `<form name="answer_form">${fieldset(5, 'dropdown', '<tr><td><select name="QuestionAnswer[5][value][]"><option value="1">1</option><option value="2">2</option></select></td></tr>')}</form>`;
  await assert.rejects(entriesAfter([input(5, [null])], html, page), hasCode('UNSUPPORTED_PAGE', /空けておけない/));
});

test('行を 1 つも読めていない解答欄は、空の配列でも通さない', async () => {
  const page = pageOf([field(5, 'dropdown', 'dropdown')]);
  const html = `<form name="answer_form">${fieldset(5, 'dropdown', '')}</form>`;
  await assert.rejects(entriesAfter([input(5, [])], html, page), hasCode('LAYOUT_CHANGED', /行/));
});

test('対応していない解答欄は、読んだときに分かった理由を伝える', () => {
  const page = pageOf([field(1, 'unsupported', 'radio', { choices: choices('1'), note: '知らない入力欄が付いている' })]);
  assert.throws(() => validateAnswers(page, [input(1, '1')]), hasCode('VALIDATION', /知らない入力欄が付いている/));
});

const savedAs = (questionNo: number, saved: AnswerValue | null): AnswerPage =>
  pageOf(PAGE.fields.map(original => (original.questionNo === questionNo ? { ...original, saved } : original)));

test('保存の確かめ: 空白、改行、checkbox の順番、空と「保存なし」の違いは、保存されたとみなす', () => {
  const same: [number, AnswerValue, AnswerValue | null][] = [
    [1, '2', '2'],
    [2, ['3', '1'], ['1', '3']],
    [2, [], null],
    [3, ['3', '1', '2'], ['3', '1', '2']],
    [4, ['1', null], ['1', null]],
    [4, [null, null], null],
    [6, [' a  b', null], ['a b', '']],
    [6, ['', null], null],
    [7, '一\r\n二 \n', '一\n二'],
    [7, '', null]
  ];
  for (const [n, sent, saved] of same) assert.deepEqual(findUnsaved(savedAs(n, saved), [input(n, sent)]), [], `問題 ${n}`);
});

test('保存の確かめ: 違う回答、保存なし、画面に無い問題を返す', () => {
  const different: [number, AnswerValue, AnswerValue | null][] = [
    [1, '2', '1'],
    [1, '2', null],
    [2, ['1'], ['1', '2']],
    [2, [], ['1']],
    [3, ['1', '2', '3'], ['1', '3', '2']],
    [3, ['1', '2', '3'], null],
    [4, ['1', null], [null, '1']],
    [6, ['ab', ''], ['a b', '']],
    [6, ['a', 'b'], ['a', '']],
    [7, 'abc', 'ab'],
    [99, '1', null]
  ];
  for (const [n, sent, saved] of different) assert.deepEqual(findUnsaved(savedAs(n, saved), [input(n, sent)]), [n], `問題 ${n}`);
  assert.deepEqual(findUnsaved(savedAs(1, '2'), [input(1, '2'), input(7, 'abc')]), [7]);
});

test('記述式と選択肢に付く隠し項目は、読むときも書くときも数えず、受け取った値のまま送る', async () => {
  const html = `<body><form name="answer_form" method="POST" enctype="multipart/form-data"><input type="hidden" name="page" value="1">
<input type="hidden" name="button_url" value="b.php?set_contents_id=1&amp;single_page=1">
${fieldset(1, 'text', '<tr><td><input type="hidden" name="QuestionAnswer[1][length]" value="3"><textarea name="QuestionAnswer[1][text]"></textarea></td></tr>')}
${fieldset(2, 'radio', '<tr><td><input type="hidden" name="QuestionAnswer[2][value]" value=""><input id="2_1" type="radio" name="QuestionAnswer[2][value]" value="1"></td><td><label for="2_1">語</label></td></tr>')}
</form></body>`;
  const page = (await parseAnswerPage(html, URL_OF_PAGE))!;
  assert.deepEqual(page.fields.map(({ kind }) => kind), ['text', 'single']);
  const entries = await entriesAfter([input(1, '架空'), input(2, '1')], html, page);
  assert.deepEqual([valuesOf(entries, 1), valuesOf(entries, 2)], [['3', '架空'], ['', '1']]);
});
