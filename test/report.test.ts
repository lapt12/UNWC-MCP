import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/client';

import { readLeftAttempt, saveOpenAttempt } from '../src/attempt/state.ts';
import type { Env } from '../src/config.ts';
import { createContext } from '../src/context.ts';
import { LEAK_PATTERN } from './fake-webclass/attempt/quizzes.ts';
import { ATTEMPT_COURSE_ID, COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { isOpening, isStart, redirect } from './fake-webclass/http.ts';
import type { FakeRoute, UploadedFile } from './fake-webclass/http.ts';
import { attemptRoute } from './fake-webclass/routes/attempt.ts';
import { ACCEPT, connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';
import type { ElicitAnswer } from './helpers.ts';

const PDF = '%PDF-1.7 架空のレポートの中身';

async function setUp(t: TestContext, { answer = ACCEPT, env = {} }: { answer?: ElicitAnswer | (() => Promise<ElicitAnswer>) | null; env?: Env } = {}) {
  const world = await createWorld(t, env);
  const { client, asked } = await connectClient(t, world.ctx, answer ?? undefined);
  t.after(() => clearTimeout(world.ctx.activeAttempt?.running?.keepAliveTimer));
  const { fake, ctx, directory } = world;
  const file = async (name: string, body = PDF) => {
    const path = join(directory, name);
    await writeFile(path, body);
    return path;
  };
  const submit = async (name: string, more: Record<string, unknown>, course = ATTEMPT_COURSE_ID): Promise<CallToolResult> => {
    const result = await client.callTool({ name: 'webclass_submit_report', arguments: { course_id: course, contents_id: fakeId(name), ...more } });
    const all = JSON.stringify(result);
    assert.doesNotMatch(all, LEAK_PATTERN);
    assert.doesNotMatch(all, /acs_/);
    return result;
  };
  /** 送った操作を順に並べたもの。 */
  const posts = () =>
    fake.requests
      .filter(({ method, path }) => method === 'POST' && /dqstn_answer|questions\/api/.test(path))
      .map(({ path, fields }) => (path.includes('api') ? 'upload' : String(fields.find(([key]) => key === 'sendCmd')?.[1])));
  /** 教材を開いた数。 */
  const opened = () => fake.requests.filter(isOpening).length;
  const log = async () => {
    const text = await readFile(join(directory, 'state', 'operations.jsonl'), 'utf8').catch(() => '');
    return text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as { operation: string; result: string });
  };
  return { fake, ctx, client, asked, file, submit, posts, opened, log };
}

/** 回答の画面の HTML を書き換えて返す。 */
const altered =
  (method: string, change: (html: string) => string): FakeRoute =>
  (request, state) => {
    if (request.method !== method || !request.path.includes('dqstn_answer')) return undefined;
    const reply = attemptRoute(request, state);
    return reply && { ...reply, body: change(String(reply.body)) };
  };

/** レポートの教材。期限や条件を変えて使う。 */
const contentOf = ({ state }: Awaited<ReturnType<typeof setUp>>['fake'], name: string) =>
  state.courses.flatMap(({ folders }) => folders.flatMap(({ contents }) => contents)).find(content => content.name === name)!;

const MINUTE = 60_000;
/** 今から何分か後の期限。 */
const dueIn = (minutes: number) => new Date(Date.now() + minutes * MINUTE + 9 * 60 * MINUTE).toISOString().slice(0, 16).replaceAll('-', '/').replace('T', ' ');

const received = (fake: Awaited<ReturnType<typeof setUp>>['fake']) =>
  fake.state.attempt.submissions.map(({ questionNo, file, text }) => [questionNo, file?.fileName ?? text]);

test('webclass_submit_report: 経路 A。確認の後に開き、送り、終了し、マイレポートで照合する', async t => {
  const { fake, ctx, asked, file, submit, posts, opened, log } = await setUp(t, {
    answer: async () => {
      assert.equal(opened(), 0);
      assert.deepEqual(posts(), []);
      return ACCEPT;
    }
  });
  // macOS の分解された濁点。
  const path = await file('架空のレポート.pdf'.normalize('NFD'));
  const data = dataOf<{ verified: boolean; submitted: { question_no: number; file_name: string; sha256: string }[] }>(
    await submit('第1回 レポート', { files: [{ path }] }, COURSE_ID)
  );
  assert.equal(data.verified, true);
  assert.deepEqual([data.submitted[0]!.question_no, data.submitted[0]!.file_name], [1, '架空のレポート.pdf']);
  assert.deepEqual(posts(), ['sendReport', 'grade']);
  assert.deepEqual(fake.state.attempt.rejected, []);
  const sent = fake.state.attempt.submissions[0]!.file as UploadedFile;
  assert.equal(sent.data.toString(), PDF);
  assert.equal(sent.contentType, 'application/pdf');
  assert.equal(fake.state.attempt.finished.length, 1);
  assert.equal(ctx.activeAttempt, null);

  assert.equal(asked.length, 1);
  for (const part of ['架空学概論(1X)', '第1回 レポート', '期限: 20', '架空のレポート.pdf', data.submitted[0]!.sha256.slice(0, 12), '取り消せない', '見つからない']) {
    assert.ok(asked[0]!.includes(part), part);
  }
  assert.deepEqual(
    (await log()).map(({ operation, result }) => [operation, result]),
    [
      ['webclass_submit_report/open', 'pending'],
      ['webclass_submit_report/open', 'done'],
      ['webclass_submit_report', 'pending'],
      ['webclass_submit_report', 'done'],
      ['webclass_submit_report/finish', 'pending'],
      ['webclass_submit_report/finish', 'done']
    ]
  );
});

test('webclass_submit_report: 経路 B。非同期の API へ 1 回だけ送ってから終了する', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  const data = dataOf<{ verified: boolean }>(await submit('非同期のレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.equal(data.verified, true);
  assert.deepEqual(posts(), ['upload', 'grade']);
  assert.deepEqual(received(fake), [[1, 'a.pdf']]);
  assert.deepEqual(fake.state.attempt.rejected, []);
});

test('webclass_submit_report: 1 ページの 2 つのファイルと記述式を送る', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  const data = dataOf<{ verified: boolean }>(
    await submit('複数の問のレポート', {
      files: [
        { path: await file('a.zip'), question_no: 1 },
        { path: await file('b.pdf'), question_no: 2 }
      ],
      texts: [{ question_no: 3, text: '架空の星は\n青い。' }]
    })
  );
  assert.equal(data.verified, true);
  assert.deepEqual(posts(), ['checkText', 'sendReport', 'upload', 'grade']);
  assert.deepEqual(new Map(received(fake) as [number, string][]), new Map([[1, 'a.zip'], [2, 'b.pdf'], [3, '架空の星は\n青い。']]));
  assert.deepEqual(fake.state.attempt.rejected, []);
});

test('webclass_submit_report: 2 ページに分かれたファイルと記述式を送る', async t => {
  const { fake, file, submit } = await setUp(t);
  const data = dataOf<{ verified: boolean }>(
    await submit('2 ページのレポート', { files: [{ path: await file('a.pdf'), question_no: 1 }], texts: [{ question_no: 2, text: '架空の文' }] })
  );
  assert.equal(data.verified, true);
  assert.deepEqual(new Map(received(fake) as [number, string][]), new Map([[1, 'a.pdf'], [2, '架空の文']]));
  assert.deepEqual(fake.state.attempt.rejected, []);
});

test('webclass_submit_report: 断られたら、教材を開かない', async t => {
  const { file, submit, opened, posts } = await setUp(t, { answer: { action: 'decline' } });
  const result = await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] });
  assert.match(textOfResult(result), /^\[CONFIRMATION_REQUIRED\]/);
  assert.deepEqual([opened(), posts().length], [0, 0]);
});

test('webclass_submit_report: 確認の後にファイルが変わったら送らない', async t => {
  const world = await setUp(t, {
    answer: async () => {
      // 大きさも名前も同じ。
      await world.file('a.pdf', PDF.replace('中身', '別物'));
      return ACCEPT;
    }
  });
  const result = await world.submit('フォームのレポート', { files: [{ path: await world.file('a.pdf') }] });
  assert.match(textOfResult(result), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(world.opened(), 0);
});

test('webclass_submit_report: 開いている間にファイルが変わったら送らない', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  const path = await file('a.pdf');
  let changing: Promise<unknown> | undefined;
  fake.routes.unshift(({ path: url }) => {
    if (url.includes('dqstn_button')) changing = file('a.pdf', `${PDF} 書き換え`);
    return undefined;
  });
  const result = await submit('フォームのレポート', { files: [{ path }] });
  await changing;
  assert.match(textOfResult(result), /^\[VALIDATION\] .*中身が変わった/);
  assert.deepEqual(posts(), []);
});

test('webclass_submit_report: トークンの方式でも、1 回目は開かない', async t => {
  const { file, submit, opened, posts } = await setUp(t, { answer: null });
  const args = { files: [{ path: await file('a.pdf') }] };
  const first = textOfResult(await submit('フォームのレポート', args));
  assert.match(first, /^\[CONFIRMATION_REQUIRED\]/);
  assert.equal(opened(), 0);
  const token = /confirmation_token="([^"]+)"/.exec(first)![1];
  assert.equal(dataOf(await submit('フォームのレポート', { ...args, confirmation_token: token }))['verified'], true);
  assert.deepEqual(posts(), ['sendReport', 'grade']);
});

test('webclass_submit_report: マイレポートに前の提出物があれば、最初の確認に上書きと書く', async t => {
  const { fake, asked, file, submit } = await setUp(t);
  dataOf(await submit('フォームのレポート', { files: [{ path: await file('前の版.pdf') }] }));
  const data = dataOf(await submit('フォームのレポート', { files: [{ path: await file('新しい版.pdf') }] }));
  assert.equal(data['verified'], true);
  assert.equal(asked.length, 2);
  assert.match(asked[1]!, /上書き: 前の提出物が.*\n- 問 1: 前の版\.pdf/);
  assert.deepEqual(received(fake), [[1, '新しい版.pdf']]);
});

for (const name of ['フォームのレポート', '非同期のレポート']) {
  test(`webclass_submit_report: 開いて初めて上書きと分かったら、送らずに確認を取り直す (${name})`, async t => {
    const { fake, ctx, asked, file, submit, posts, opened } = await setUp(t);
    dataOf(await submit(name, { files: [{ path: await file('前の版.pdf') }] }));
    // マイレポートに載っていない提出物。
    fake.state.submissions.submitted.length = 0;
    const [sent, times] = [posts().length, opened()];
    const args = { files: [{ path: await file('新しい版.pdf') }] };
    const stopped = textOfResult(await submit(name, args));
    assert.match(stopped, /^\[CONFIRMATION_REQUIRED\] .*何も送らずに止めた。\n- 問 1 .*上書き/);
    assert.equal(posts().length, sent);
    assert.equal(ctx.activeAttempt?.contentsId, fakeId(name));

    const data = dataOf(await submit(name, args));
    assert.equal(data['verified'], true);
    assert.match(asked.at(-1)!, /前に教材を開いて分かったこと:\n- 問 1 .*上書き/);
    // 開き直すと、利用回数がまた増える。
    assert.equal(opened(), times + 1);
    assert.deepEqual(received(fake), [[1, '新しい版.pdf']]);
    assert.equal(ctx.activeAttempt, null);
  });
}

test('webclass_submit_report: 空のまま終わる問があれば、送る前に確認を取り直す', async t => {
  const { asked, file, submit, posts } = await setUp(t);
  const args = { files: [{ path: await file('a.pdf'), question_no: 1 }] };
  const stopped = textOfResult(await submit('複数の問のレポート', args));
  assert.match(stopped, /- 問 2 が空のまま終了する。\n- 問 3 が空のまま終了する。/);
  assert.deepEqual(posts(), []);
  assert.equal(dataOf(await submit('複数の問のレポート', args))['verified'], true);
  assert.match(asked.at(-1)!, /- 問 2 が空のまま終了する/);
  // 次の提出に、前の承諾を持ち越さない。
  assert.match(textOfResult(await submit('複数の問のレポート', args)), /^\[CONFIRMATION_REQUIRED\]/);
  assert.doesNotMatch(asked.at(-1)!, /空のまま/);
});

test('webclass_submit_report: 教材を開かなくても分かる誤りは、確認の前に断る', async t => {
  const { asked, file, submit, opened } = await setUp(t);
  const pdf = await file('a.pdf');
  const report = 'フォームのレポート';
  const cases: [string, Record<string, unknown>, RegExp, string?][] = [
    [report, {}, /1 つ以上/],
    [report, { files: [{ path: 'a.pdf' }] }, /絶対パス/],
    [report, { files: [{ path: `${pdf}.none` }] }, /無いか/],
    [report, { files: [{ path: join(pdf, '..') }] }, /ファイルではない/],
    [report, { files: [{ path: await file('empty.pdf', '') }] }, /0 バイト/],
    [report, { files: [{ path: await file('link.docx', 'x'.repeat(999)) }] }, /中身の無い Office/],
    [report, { files: [{ path: await file('a\u202egpj.pdf') }] }, /制御文字/],
    [report, { files: [{ path: pdf }, { path: pdf }] }, /question_no/],
    [report, { files: [{ path: pdf, question_no: 1 }], texts: [{ question_no: 1, text: 'あ' }] }, /1 つの問/],
    [report, { texts: [{ question_no: 1, text: ' \n' }] }, /空の文章/],
    ['第1回 スライド', { files: [{ path: pdf }] }, /提出するものではない/, COURSE_ID],
    ['中間試験', { files: [{ path: pdf }] }, /NOT_AVAILABLE.*教材は開かない/, COURSE_ID],
    ['第0回 レポート', { files: [{ path: pdf }] }, /NOT_AVAILABLE.*期限を過ぎている/, COURSE_ID],
    ['第2回 レポート', { files: [{ path: pdf }] }, /NOT_AVAILABLE.*まだ始まっていない/, COURSE_ID]
  ];
  for (const [name, args, expected, course] of cases) {
    const result = await submit(name, args, course);
    assert.equal(result.isError, true);
    assert.match(textOfResult(result), expected);
  }
  assert.deepEqual([asked.length, opened()], [0, 0]);
});

test('webclass_submit_report: 開いて分かった形式と大きさの制限で断り、直せば開き直さずに続ける', async t => {
  const { ctx, file, submit, posts, opened } = await setUp(t);
  const call = (path: string) => submit('非同期のレポート', { files: [{ path }] });
  assert.match(textOfResult(await call(await file('a.txt'))), /^\[VALIDATION\] 問 1 が受け付ける形式は Word、PDF .*\nレポートは何も送っていない。教材は開いたまま/);
  assert.match(textOfResult(await call(await file('a.pdf', 'x'.repeat(2001)))), /上限 2000 バイトを超える/);
  assert.deepEqual([posts().length, opened()], [0, 1]);
  assert.notEqual(ctx.activeAttempt, null);
  assert.equal(dataOf(await call(await file('a.pdf')))['verified'], true);
  assert.equal(opened(), 1);
});

test('webclass_submit_report: 問の番号の誤りと、レポートの欄が無い教材では送らない', async t => {
  const { ctx, file, submit, posts } = await setUp(t);
  const path = await file('a.pdf');
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['複数の問のレポート', { files: [{ path }] }, /ファイルを出せる問が 2 個ある[^]*webclass_get_attempt で各問の文を読み、どの問に出すかを利用者に確かめて/],
    ['2 ページのレポート', { files: [{ path }] }, /2 ページあり[^]*ほかのページの問は道具では読めないので.*ブラウザーで確かめて/],
    ['複数の問のレポート', { files: [{ path, question_no: 9 }] }, /問 9 が、この教材に無い/],
    ['複数の問のレポート', { files: [{ path, question_no: 3 }] }, /ファイルを出す問でない/],
    ['しおりの無い自習', { files: [{ path, question_no: 1 }] }, /ファイルを出す問でない/]
  ];
  for (const [name, args, expected] of cases) {
    assert.match(textOfResult(await submit(name, args)), expected);
    clearTimeout(ctx.activeAttempt?.running?.keepAliveTimer);
    ctx.activeAttempt = null;
  }
  assert.deepEqual(posts(), []);
});

test('webclass_submit_report: 2 つ目のファイルで失敗したら、届いたものと分からないものを分けて伝える', async t => {
  const { fake, ctx, file, submit, posts, log } = await setUp(t);
  const args = {
    files: [
      { path: await file('a.zip'), question_no: 1 },
      { path: await file('b.pdf'), question_no: 2 }
    ],
    texts: [{ question_no: 3, text: '架空の文章' }]
  };
  fake.state.faults.push({ method: 'POST', path: /questions\/api/, effect: 'drop' });
  const text = textOfResult(await submit('複数の問のレポート', args));
  assert.match(text, /^\[OPERATION_UNCERTAIN\]/);
  assert.match(text, /問 1 a\.zip: 届いた。マイレポートに載っている/);
  assert.match(text, /問 2 b\.pdf: 届いたか分からない。マイレポートに載っていない/);
  assert.deepEqual(posts(), ['checkText', 'sendReport', 'upload']);
  assert.equal((await log()).at(-1)!.result, 'uncertain');
  // 画面が分からないまま、続きを送らない。
  assert.notEqual(ctx.activeAttempt?.running?.reload, null);
  assert.match(textOfResult(await submit('複数の問のレポート', args)), /^\[ATTEMPT_ACTIVE\].*何も送っていない/);
});

test('webclass_submit_report: サーバーがファイルを断ったら、断られたと伝えて終了しない', async t => {
  const { fake, file, submit, posts, log } = await setUp(t);
  fake.routes.unshift(({ path }) =>
    path.includes('questions/api')
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ERROR', message: '架空の理由' }) }
      : undefined
  );
  const text = textOfResult(await submit('非同期のレポート', { files: [{ path: await file('a.docx', 'x'.repeat(1500)) }] }));
  assert.match(text, /架空の理由/);
  assert.match(text, /問 1 a\.docx: 届いていない$/m);
  assert.deepEqual(posts(), ['upload']);
  assert.equal((await log()).at(-1)!.result, 'failed');
});

for (const [name, path, command, posted] of [
  ['フォームのレポート', /dqstn_answer/, 'sendReport', ['sendReport']],
  ['非同期のレポート', /questions\/api/, undefined, ['upload']]
] as const) {
  test(`webclass_submit_report: 届いた後に応答が切れたら、送り直さずにマイレポートの結果を添える (${name})`, async t => {
    const { fake, file, submit, posts, log } = await setUp(t);
    fake.state.attempt.cuts.push({ path, ...(command && { command }) });
    const text = textOfResult(await submit(name, { files: [{ path: await file('a.pdf') }] }));
    assert.match(text, /^\[OPERATION_UNCERTAIN\]/);
    assert.match(text, /問 1 a\.pdf: 届いたか分からない。マイレポートに載っている/);
    assert.deepEqual(posts(), posted);
    assert.equal((await log()).at(-1)!.result, 'uncertain');
  });
}

test('webclass_submit_report: ファイルの後の画面を読めなければ、届いていないとは言わない', async t => {
  const { fake, file, submit, posts, log } = await setUp(t);
  fake.routes.unshift(({ path }) => (path.includes('dqstn_button') && posts().length > 0 ? { status: 404, body: '' } : undefined));
  const text = textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /^\[OPERATION_UNCERTAIN\]/);
  assert.match(text, /届いたか分からない。マイレポートに載っている/);
  assert.equal((await log()).at(-1)!.result, 'uncertain');
});

test('webclass_submit_report: 終了の応答が切れたら、送り直さない', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  fake.state.attempt.cuts.push({ path: /dqstn_answer/, command: 'grade' });
  const text = textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /^\[OPERATION_UNCERTAIN\]/);
  assert.match(text, /問 1 a\.pdf: 届いた$/m);
  assert.deepEqual(posts(), ['sendReport', 'grade']);
});

test('webclass_submit_report: 終了の前に確認の画面が挟まっても、新しいことが無ければ終える', async t => {
  const { fake, ctx, asked, file, submit, posts } = await setUp(t);
  const data = dataOf(await submit('確認が挟まるレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.equal(data['verified'], true);
  assert.deepEqual(posts(), ['sendReport', 'grade', 'grade']);
  assert.deepEqual([fake.state.attempt.finished.length, asked.length, ctx.activeAttempt], [1, 1, null]);
});

test('webclass_submit_report: 文と一緒に終了を送り、確認の画面が挟まっても終える', async t => {
  const { fake, submit, posts } = await setUp(t);
  const quiz = fake.state.attempt.quizzes.get(fakeId('2 ページのレポート'))!;
  quiz.questions.shift();
  Object.assign(quiz, { confirms: true, noReturn: true });
  fake.routes.unshift(altered('GET', html => html.replaceAll('name="saveanswer"', 'name="kakuu"')));
  const data = dataOf(await submit('2 ページのレポート', { texts: [{ question_no: 1, text: '架空の文' }] }));
  assert.equal(data['verified'], true);
  assert.deepEqual(posts(), ['grade', 'grade']);
});

test('webclass_submit_report: 確認の画面が新しいことを示したら止まり、webclass_finish_attempt で承諾を取り直して終える', async t => {
  const { fake, ctx, client, asked, file, submit, posts, log } = await setUp(t);
  fake.state.attempt.quizzes.get(fakeId('確認が挟まるレポート'))!.confirmNote = '架空の注意';
  const args = { files: [{ path: await file('a.pdf') }] };
  const text = textOfResult(await submit('確認が挟まるレポート', args));
  assert.match(text, /教材を終了できていない: .*架空の注意/);
  assert.match(text, /問 1 a\.pdf: 届いた$/m);
  assert.match(text, /webclass_submit_report は呼び直さない.*webclass_finish_attempt/);
  assert.deepEqual(posts(), ['sendReport', 'grade']);
  assert.equal(ctx.activeAttempt?.contentsId, fakeId('確認が挟まるレポート'));
  assert.deepEqual([(await log()).at(-1)!.operation, (await log()).at(-1)!.result], ['webclass_submit_report/finish', 'failed']);
  assert.match(textOfResult(await submit('確認が挟まるレポート', args)), /^\[ATTEMPT_ACTIVE\].*何も送っていない/);
  const finished = dataOf(await client.callTool({ name: 'webclass_finish_attempt', arguments: {} }));
  assert.equal(finished['status'], 'closed');
  assert.match(asked.at(-1)!, /- 架空の注意/);
  assert.equal(fake.state.attempt.finished.length, 1);
});

test('webclass_submit_report: 確認の画面のボタンを読めなければ、終了できていないと伝える', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  fake.routes.unshift(altered('POST', html => (html.includes('QstnEndConfirm') ? html.replaceAll('gradeAndClose()', 'kakuu()') : html)));
  const text = textOfResult(await submit('確認が挟まるレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /教材を終了できていない/);
  assert.match(text, /webclass_submit_report も webclass_finish_attempt も呼び直さず、利用者にブラウザーで終了してもらう/);
  assert.deepEqual(posts(), ['sendReport', 'grade']);
  assert.equal(fake.state.attempt.finished.length, 0);
});

test('webclass_submit_report: 途中でセッションが切れたら、ログインし直さず、続けられないと伝える', async t => {
  const { fake, ctx, client, file, submit, posts } = await setUp(t);
  const logins = () => fake.requests.filter(({ path }) => path.endsWith('/login.php')).length;
  let before = 0;
  fake.routes.unshift(({ path, session }) => {
    if (!path.includes('questions/api')) return undefined;
    before = logins();
    session.loggedIn = false;
    return { status: 302, headers: { location: '/webclass/login.php' } };
  });
  const args = { files: [{ path: await file('a.pdf') }] };
  const text = textOfResult(await submit('非同期のレポート', args));
  assert.match(text, /^\[SESSION_EXPIRED\]/);
  assert.match(text, /問 1 a\.pdf: 届いていない$/m);
  assert.match(text, /ここからは続けられない.*discard: true/);
  assert.match(textOfResult(await submit('非同期のレポート', args)), /^\[SESSION_EXPIRED\][\s\S]*何も送っていない/);
  assert.deepEqual([posts(), logins()], [['upload'], before]);
  await client.callTool({ name: 'webclass_suspend_attempt', arguments: { discard: true } });
  fake.routes.shift();
  assert.equal(ctx.activeAttempt, null);
  assert.equal(dataOf(await submit('非同期のレポート', args))['verified'], true);
});

test('webclass_submit_report: リンク教材では、画面の ID でファイルを送る', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  fake.state.attempt.links.set(fakeId('非同期のレポート'), { id: fakeId('もと'), name: '非同期のレポート' });
  dataOf(await submit('非同期のレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.deepEqual(posts(), ['upload', 'grade']);
  assert.deepEqual(received(fake), [[1, 'a.pdf']]);
});

test('webclass_submit_report: ほかの教材を受験中なら断る', async t => {
  const { ctx, asked, file, submit, opened } = await setUp(t);
  ctx.activeAttempt = { courseId: ATTEMPT_COURSE_ID, contentsId: fakeId('架空'), contentsName: '架空' };
  assert.match(textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] })), /^\[ATTEMPT_ACTIVE\]/);
  assert.deepEqual([asked.length, opened()], [0, 0]);
});

test('webclass_submit_report: 上書きが断られたら、前の提出済みの印を成功と取り違えない', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  dataOf(await submit('フォームのレポート', { files: [{ path: await file('前の版.pdf') }] }));
  const report = fake.state.attempt.quizzes.get(fakeId('フォームのレポート'))!.questions[0]!.report!;
  fake.routes.unshift(({ method, path }) => {
    if (method === 'POST' && path.includes('dqstn_answer')) report.types = ['Word'];
    return undefined;
  });
  // 同じ名前でも、マイレポートに前からある行を、今の提出と取り違えない。
  const text = textOfResult(await submit('フォームのレポート', { files: [{ path: await file('前の版.pdf', `${PDF} 直した`) }] }));
  assert.match(text, /^\[OPERATION_UNCERTAIN\].*提出できないファイルの種類です/s);
  assert.match(text, /届いたか分からない。マイレポートに載っていない/);
  assert.deepEqual(posts(), ['sendReport', 'grade', 'sendReport']);
});

test('webclass_submit_report: 送ったときに時間切れだったら、提出できたと言わない', async t => {
  const { fake, ctx, file, submit, posts } = await setUp(t);
  contentOf(fake, 'フォームのレポート').restrict = ['制限時間 [5 分]'];
  fake.routes.unshift(({ method, path }) => {
    if (method === 'POST' && path.includes('dqstn_answer')) fake.state.attempt.clockOffsetMs = 10 * 60_000;
    return undefined;
  });
  const text = textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /^\[OPERATION_UNCERTAIN\]/);
  assert.match(text, /届いたか分からない。マイレポートに載っていない/);
  assert.deepEqual([posts(), ctx.activeAttempt], [['sendReport'], null]);
});

test('webclass_submit_report: 開始の応答が切れたら、受験中として残し、もう一度開かない', async t => {
  const { fake, ctx, file, submit, opened } = await setUp(t);
  fake.state.faults.push({ method: 'GET', path: /do_contents/, effect: 'drop' });
  const args = { files: [{ path: await file('a.pdf') }] };
  const text = textOfResult(await submit('フォームのレポート', args));
  assert.match(text, /^\[OPERATION_UNCERTAIN\]/);
  assert.match(text, /レポートは何も送っていない。教材は開いているおそれがある.*discard: true/);
  assert.equal(ctx.activeAttempt?.contentsId, fakeId('フォームのレポート'));
  assert.match(textOfResult(await submit('フォームのレポート', args)), /^\[ATTEMPT_ACTIVE\]/);
  assert.equal(opened(), 1);
});

test('webclass_submit_report: 途中まで届いた後に続けるとき、届いた問を空とも、上書きなしとも言わない', async t => {
  const { fake, asked, file, submit, posts } = await setUp(t);
  const report = fake.state.attempt.quizzes.get(fakeId('複数の問のレポート'))!;
  report.questions = [report.questions[1]!, structuredClone(report.questions[1]!)];
  const refuse: FakeRoute = ({ path, fields }) =>
    path.includes('questions/api') && fields.some(([name, value]) => name === 'question_no' && value === '2')
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ERROR', message: '架空の理由' }) }
      : undefined;
  fake.routes.unshift(refuse);
  const [first, second] = [{ path: await file('a.pdf'), question_no: 1 }, { path: await file('b.pdf'), question_no: 2 }];
  assert.match(textOfResult(await submit('複数の問のレポート', { files: [first, second] })), /問 1 a\.pdf: 届いた$[^]*問 2 b\.pdf: 届いていない$/m);

  // 全部を送り直すなら、上書きになると確認に書く。
  assert.match(textOfResult(await submit('複数の問のレポート', { files: [first, second] })), /架空の理由/);
  assert.match(asked.at(-1)!, /置き換わる\n- 問 1: a\.pdf/);

  fake.routes.splice(fake.routes.indexOf(refuse), 1);
  assert.equal(dataOf(await submit('複数の問のレポート', { files: [second] }))['verified'], true);
  assert.doesNotMatch(asked.at(-1)!, /空のまま/);
  assert.deepEqual(posts(), ['upload', 'upload', 'upload', 'upload', 'upload', 'grade']);
  assert.deepEqual(received(fake), [[1, 'a.pdf'], [2, 'b.pdf']]);
});

test('webclass_submit_report: 回答済みか分からない問があれば、送る前に伝える', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  fake.state.attempt.quizzes.get(fakeId('2 ページのレポート'))!.noReturn = true;
  const text = textOfResult(await submit('2 ページのレポート', { files: [{ path: await file('a.pdf'), question_no: 1 }] }));
  assert.match(text, /^\[CONFIRMATION_REQUIRED\][^]*- 問 2 が空かどうか分からないまま終了する/);
  assert.deepEqual(posts(), []);
});

test('webclass_submit_report: ファイルを付けられない画面では、送っていないと伝える', async t => {
  const { fake, file, submit, posts } = await setUp(t);
  fake.routes.unshift(altered('GET', html => html.replace('enctype="multipart/form-data"', '')));
  const text = textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /^\[UNSUPPORTED_PAGE\]/);
  assert.match(text, /問 1 a\.pdf: 届いていない$/m);
  assert.deepEqual(posts(), []);
});

test('webclass_submit_report: 保存した文が戻った画面に無ければ、空で上書きしないよう止める', async t => {
  const { fake, submit, posts } = await setUp(t);
  fake.state.attempt.quizzes.get(fakeId('2 ページのレポート'))!.questions.shift();
  fake.routes.unshift(altered('POST', html => html.replace(/(<textarea[^>]*>)[^<]*/, '$1')));
  const text = textOfResult(await submit('2 ページのレポート', { texts: [{ question_no: 1, text: '架空の文' }] }));
  assert.match(text, /^\[OPERATION_UNCERTAIN\]/);
  assert.match(text, /届いたか分からない。マイレポートに載っている/);
  assert.equal(posts().length, 1);
  assert.deepEqual(received(fake), [[1, '架空の文']]);
});

test('webclass_submit_report: 教材が開いていたときの承諾で、閉じた後に開き直さない', async t => {
  const { ctx, client, file, submit, opened } = await setUp(t, { answer: null });
  const name = '非同期のレポート';
  const tokenOf = (result: CallToolResult) => /confirmation_token="([^"]+)"/.exec(textOfResult(result))![1];
  const bad = { files: [{ path: await file('a.txt') }] };
  await submit(name, { ...bad, confirmation_token: tokenOf(await submit(name, bad)) });
  assert.notEqual(ctx.activeAttempt, null);
  const args = { files: [{ path: await file('a.pdf') }] };
  const asked = await submit(name, args);
  assert.match(textOfResult(asked), /教材は開いてある/);
  await client.callTool({ name: 'webclass_suspend_attempt', arguments: {} });
  assert.equal(ctx.activeAttempt, null);
  const times = opened();
  assert.match(textOfResult(await submit(name, { ...args, confirmation_token: tokenOf(asked) })), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(opened(), times);
});

test('webclass_submit_report: 指定と別の教材が開いたら、受験中として残さず、別の教材を終了させない', async t => {
  const { fake, ctx, client, file, submit, posts, log } = await setUp(t);
  fake.state.attempt.links.set(fakeId('フォームのレポート'), { id: fakeId('非同期のレポート'), name: '非同期のレポート' });
  const text = textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /^\[OPERATION_UNCERTAIN\] .*別の教材「非同期のレポート」の画面が出たので、止めた/);
  assert.match(text, /レポートは何も送っていない/);
  assert.doesNotMatch(text, /webclass_submit_report を呼び直す/);
  assert.equal(ctx.activeAttempt, null);
  assert.match(textOfResult(await client.callTool({ name: 'webclass_finish_attempt', arguments: {} })), /^\[NO_ATTEMPT\]/);
  assert.deepEqual([posts(), fake.state.attempt.finished.length], [[], 0]);
  assert.equal((await log()).at(-1)!.result, 'uncertain');
});

test('webclass_submit_report: ファイルを送った後に別の教材の画面が出たら、終了を送らない', async t => {
  const { fake, ctx, file, submit, posts } = await setUp(t);
  const other = fakeId('非同期のレポート');
  fake.routes.unshift(altered('POST', html => html.replace(/("contents_id":")\w+/g, `$1${other}`).replaceAll(/contents_name=[^&"]*/g, 'contents_name=kakuu')));
  const text = textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /^\[OPERATION_UNCERTAIN\] .*別の教材/);
  assert.match(text, /問 1 a\.pdf: 届いたか分からない。マイレポートに載っている/);
  assert.deepEqual([posts(), ctx.activeAttempt], [['sendReport'], null]);
});

test('webclass_submit_report: 開いたままの教材を続けるとき、授業の ID が違えば送らない', async t => {
  const { asked, file, submit, posts } = await setUp(t);
  await submit('非同期のレポート', { files: [{ path: await file('a.txt') }] });
  const args = { files: [{ path: await file('a.pdf') }] };
  const times = asked.length;
  assert.match(textOfResult(await submit('非同期のレポート', args, COURSE_ID)), new RegExp(`^\\[VALIDATION\\][^]*course_id を ${ATTEMPT_COURSE_ID} にして`));
  assert.deepEqual([asked.length, posts()], [times, []]);
  assert.equal(dataOf(await submit('非同期のレポート', args))['verified'], true);
});

for (const [when, path, expected] of [
  ['教材を開いた後', /do_contents/, []],
  ['ファイルを送った後', /questions\/api/, ['upload']]
] as const) {
  test(`webclass_submit_report: ${when}に取り消されたら、その先を送らない`, async t => {
    const { fake, ctx, client, file, posts } = await setUp(t);
    const cancel = new AbortController();
    fake.routes.unshift(request => {
      if (path.test(request.path)) cancel.abort();
      return undefined;
    });
    const args = { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('非同期のレポート'), files: [{ path: await file('a.pdf') }] };
    await assert.rejects(client.callTool({ name: 'webclass_submit_report', arguments: args }, { signal: cancel.signal }));
    // 列の最後まで待つ。
    await ctx.exclusive(async () => undefined);
    assert.deepEqual(posts(), expected);
    // 開いた教材は、忘れずに残す。
    assert.equal(ctx.activeAttempt?.contentsId, fakeId('非同期のレポート'));
  });
}

test('webclass_submit_report: 教材を開く直前に取り消されたら、開かない', async t => {
  const { fake, ctx, client, file, opened, log } = await setUp(t);
  const cancel = new AbortController();
  fake.routes.unshift(({ method, path }) => {
    if (method === 'GET' && path.endsWith('show_info.php')) cancel.abort();
    return undefined;
  });
  const args = { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('非同期のレポート'), files: [{ path: await file('a.pdf') }] };
  await assert.rejects(client.callTool({ name: 'webclass_submit_report', arguments: args }, { signal: cancel.signal }));
  await ctx.exclusive(async () => undefined);
  assert.deepEqual([opened(), ctx.activeAttempt, readLeftAttempt(ctx.config.stateDir)], [0, null, null]);
  assert.equal((await log()).at(-1)!.result, 'failed');
});

test('webclass_submit_report: 教材を開いて説明画面で止まった間に取り消されたら、「開始」を送らず、受験中の印も残さない', async t => {
  const { fake, ctx, client, file, opened, posts } = await setUp(t);
  const cancel = new AbortController();
  fake.routes.unshift(request => {
    if (isOpening(request)) cancel.abort();
    return undefined;
  });
  const args = { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('添付のあるレポート'), files: [{ path: await file('a.pdf') }] };
  await assert.rejects(client.callTool({ name: 'webclass_submit_report', arguments: args }, { signal: cancel.signal }));
  await ctx.exclusive(async () => undefined);
  assert.deepEqual([opened(), fake.requests.filter(isStart).length, posts(), fake.state.attempt.runs.size], [1, 0, [], 0]);
  assert.deepEqual([ctx.activeAttempt, readLeftAttempt(ctx.config.stateDir)], [null, null]);
});

test('webclass_submit_report: 説明画面で止まるレポートを、「開始」を 1 回だけ送って開き、提出する', async t => {
  const { fake, file, submit, posts, opened } = await setUp(t);
  const data = dataOf(await submit('添付のあるレポート', { files: [{ path: await file('a.pdf') }] }));
  assert.equal(data['verified'], true);
  assert.deepEqual([opened(), fake.requests.filter(isStart).length, posts()], [1, 1, ['sendReport', 'grade']]);
  // 画面の JavaScript が書き換えないフォームの項目は、そのまま届く。
  const sent = fake.requests.find(({ fields }) => fields.some(([name, value]) => name === 'sendCmd' && value === 'sendReport'))!;
  assert.deepEqual(
    sent.fields.filter(([name]) => name.startsWith('QuestionAnswer')).map(([name, value]) => [name, typeof value === 'string' ? value : value.fileName]),
    [['QuestionAnswer[1][style]', 'report'], ['QuestionAnswer[1][value]', 'QuestionAnswer_1_file'], ['QuestionAnswer_1_file', 'a.pdf']]
  );
  assert.deepEqual(fake.state.attempt.rejected, []);
});

for (const name of ['フォームのレポート', '確認が挟まるレポート']) {
  test(`webclass_submit_report: 終了の後に、何も示さず授業のページへ移されたら、終わったとは伝えない (${name})`, async t => {
    const { fake, ctx, file, submit, posts, log } = await setUp(t);
    const times = name === 'フォームのレポート' ? 1 : 2;
    fake.routes.unshift((request, state) => {
      if (request.method !== 'POST' || posts().filter(command => command === 'grade').length < times) return undefined;
      attemptRoute(request, state);
      return { headers: { 'content-type': 'text/html' }, body: `<html><script>location.href="/webclass/course.php/${ATTEMPT_COURSE_ID}/";</script></html>` };
    });
    const data = dataOf<{ verified: boolean; finish_confirmed: boolean; notices: string[] }>(await submit(name, { files: [{ path: await file('a.pdf') }] }));
    assert.deepEqual([data.verified, data.finish_confirmed], [true, false]);
    assert.match(data.notices[0]!, /終わったかは確かめられていない/);
    const { operation, result } = (await log()).at(-1)!;
    assert.deepEqual([operation, result], ['webclass_submit_report/finish', 'uncertain']);
    assert.deepEqual(posts(), ['sendReport', ...Array<string>(times).fill('grade')]);
    assert.equal(ctx.activeAttempt, null);
  });
}

for (const [what, name, isArrived] of [
  ['文', '2 ページのレポート', false],
  ['文', '2 ページのレポート', true],
  ['ファイル', 'フォームのレポート', false],
  ['移動', '2 ページのレポート', false]
] as const) {
  test(`webclass_submit_report: ${what}を送った後に、授業のページへ移されただけなら、受験中の印を残す${isArrived ? ' (届いていたとき)' : ''}`, async t => {
    const { fake, ctx, client, file, submit, posts, opened } = await setUp(t);
    if (what === '文') fake.state.attempt.quizzes.get(fakeId(name))!.questions.shift();
    const command = { 文: 'checkText', ファイル: 'sendReport', 移動: '2' }[what];
    fake.routes.unshift((request, state) => {
      if (request.method !== 'POST' || posts().at(-1) !== command) return undefined;
      if (isArrived) attemptRoute(request, state);
      return redirect(`/webclass/course.php/${ATTEMPT_COURSE_ID}/`);
    });
    const files = [{ path: await file('a.pdf'), question_no: 1 }];
    const args = { 文: { texts: [{ question_no: 1, text: '架空の文' }] }, ファイル: { files }, 移動: { files, texts: [{ question_no: 2, text: '架空の文' }] } }[what];
    const text = textOfResult(await submit(name, args));
    assert.match(text, /提出が途中で止まった[^]*授業のページへ移された[^]*discard: true/);
    assert.match(text, isArrived ? /webclass_submit_report も webclass_finish_attempt も呼び直さず/ : /教材は開いているおそれがあるので、受験中として扱う/);
    assert.equal(ctx.activeAttempt?.contentsId, fakeId(name));
    assert.equal(readLeftAttempt(ctx.config.stateDir)?.contentsName, name);
    const sent = posts();
    assert.match(textOfResult(await submit(name, args)), /^\[ATTEMPT_ACTIVE\]/);
    assert.match(textOfResult(await client.callTool({ name: 'webclass_get_attempt', arguments: {} })), /^\[OPERATION_UNCERTAIN\][^]*ブラウザー/);
    assert.deepEqual([opened(), posts()], [1, sent]);
  });
}

for (const [what, name, isSent] of [['教材を開いた', 'フォームのレポート', isOpening], ['「開始」を送った', '添付のあるレポート', isStart]] as const) {
  test(`webclass_submit_report: ${what}ら授業のページへ移されただけなら、受験中の印を残し、もう一度開かせない`, async t => {
    const { fake, ctx, client, file, submit, posts, opened, log } = await setUp(t);
    fake.routes.unshift(request => (isSent(request) ? redirect(`/webclass/course.php/${ATTEMPT_COURSE_ID}/`) : undefined));
    const args = { files: [{ path: await file('a.pdf') }] };
    assert.match(textOfResult(await submit(name, args)), /^\[OPERATION_UNCERTAIN\][^]*何も送っていない[^]*discard: true/);
    assert.equal((await log()).at(-1)!.result, 'uncertain');
    assert.equal(ctx.activeAttempt?.contentsName, name);
    assert.match(textOfResult(await submit(name, args)), /^\[ATTEMPT_ACTIVE\]/);
    assert.deepEqual([opened(), posts()], [1, []]);
    fake.routes.shift();
    await client.callTool({ name: 'webclass_suspend_attempt', arguments: { discard: true } });
    assert.equal(dataOf(await submit(name, args))['verified'], true);
  });
}

test('webclass_submit_report: 終了の応答が切れ、読み直したら授業のページへ移されたら、受験中の印を外す', async t => {
  const { fake, ctx, client, file, submit } = await setUp(t);
  fake.state.attempt.cuts.push({ path: /dqstn_answer/, command: 'grade' });
  assert.match(textOfResult(await submit('フォームのレポート', { files: [{ path: await file('a.pdf') }] })), /^\[OPERATION_UNCERTAIN\]/);
  fake.routes.unshift(({ path }) => (path.includes('dqstn_answer') ? redirect(`/webclass/course.php/${ATTEMPT_COURSE_ID}/`) : undefined));
  assert.equal(dataOf(await client.callTool({ name: 'webclass_get_attempt', arguments: {} }))['status'], 'closed');
  assert.equal(ctx.activeAttempt, null);
});

test('webclass_submit_report: 確認の画面の先だけが断られ、読み直したら授業のページへ移されたら、終了を送った後として印を外す', async t => {
  const { fake, ctx, client, file, submit, posts } = await setUp(t);
  fake.routes.unshift(({ method }) => (method === 'POST' && posts().filter(command => command === 'grade').length === 2 ? { status: 403, body: '' } : undefined));
  assert.match(textOfResult(await submit('確認が挟まるレポート', { files: [{ path: await file('a.pdf') }] })), /^\[HTTP_ERROR\]/);
  assert.notEqual(ctx.activeAttempt, null);
  fake.routes.unshift(({ path }) => (path.includes('dqstn_answer') ? redirect(`/webclass/course.php/${ATTEMPT_COURSE_ID}/`) : undefined));
  assert.equal(dataOf(await client.callTool({ name: 'webclass_get_attempt', arguments: {} }))['status'], 'closed');
  assert.equal(ctx.activeAttempt, null);
});

test('webclass_submit_report: 続きを送った後は、前に出した webclass_finish_attempt の承諾で終了しない', async t => {
  const { fake, client, file, submit, posts } = await setUp(t, { answer: null });
  const name = '非同期のレポート';
  const tokenOf = (result: CallToolResult) => /confirmation_token="([^"]+)"/.exec(textOfResult(result))![1];
  const finish = (args: Record<string, unknown> = {}) => client.callTool({ name: 'webclass_finish_attempt', arguments: args });
  const approve = async (args: Record<string, unknown>) => submit(name, { ...args, confirmation_token: tokenOf(await submit(name, args)) });
  assert.match(textOfResult(await approve({ files: [{ path: await file('a.txt') }] })), /^\[VALIDATION\]/);
  const token = tokenOf(await finish());

  // 断られたので、画面は承諾を取ったときと同じに見える。
  fake.routes.unshift(({ path }) =>
    path.includes('questions/api') ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ERROR', message: '架空の理由' }) } : undefined
  );
  assert.match(textOfResult(await approve({ files: [{ path: await file('a.pdf') }] })), /架空の理由/);
  assert.match(textOfResult(await finish({ confirmation_token: token })), /^\[CONFIRMATION_INVALID\]/);
  assert.deepEqual(posts(), ['upload']);
});

test('webclass_submit_report: 提出の途中でプロセスが終わっても、開いたままの教材が分かる', async t => {
  const { fake, ctx, file, submit, posts } = await setUp(t);
  const left: (string | undefined)[] = [];
  let crashed: ReturnType<typeof createContext> | undefined;
  fake.routes.unshift(request => {
    if (!isOpening(request) && !(request.method === 'POST' && request.path.includes('dqstn_answer'))) return undefined;
    left.push(readLeftAttempt(ctx.config.stateDir)?.contentsName);
    // この時点で落ちて、起動し直した形。
    crashed = createContext(ctx.config, ctx.credentials);
    return undefined;
  });
  const name = 'フォームのレポート';
  const pdf = { path: await file('a.pdf') };
  assert.equal(dataOf(await submit(name, { files: [pdf] }))['verified'], true);
  assert.deepEqual([left, posts()], [[name, name, name], ['sendReport', 'grade']]);
  assert.equal(readLeftAttempt(ctx.config.stateDir), null);

  // 本当に落ちていれば、印は消えずに残っている。
  saveOpenAttempt(ctx.config.stateDir, crashed!.leftAttempt);
  const next = await connectClient(t, crashed!, ACCEPT);
  const use = async (tool: string, args: Record<string, unknown> = {}) => dataOf(await next.client.callTool({ name: tool, arguments: args }));
  assert.match(String((await use('webclass_get_status'))['left_attempt_note']), /「フォームのレポート」の受験.*開いたままのおそれ/);
  const other = { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('非同期のレポート'), files: [pdf] };
  await use('webclass_submit_report', other);
  assert.match(next.asked.at(-1)!, /「フォームのレポート」の受験.*開いたままのおそれ/);
  // ほかの教材を提出しても、まだ確かめていないので残す。
  assert.notEqual((await use('webclass_get_status'))['left_attempt_note'], null);
  assert.equal(readLeftAttempt(ctx.config.stateDir)?.contentsName, name);
  // 同じ名前で同じ秒に出し直すと、マイレポートの行で見分けられないので、名前を変える。
  await use('webclass_submit_report', { ...other, contents_id: fakeId(name), files: [{ path: await file('b.pdf') }] });
  assert.equal((await use('webclass_get_status'))['left_attempt_note'], null);
  assert.equal(readLeftAttempt(ctx.config.stateDir), null);
});

test('webclass_submit_report: 教材を開いた後は、止まったときも、覚えた授業ページの古い利用回数を返さない', async t => {
  const { client, file, submit } = await setUp(t);
  const name = '非同期のレポート';
  assert.match(textOfResult(await submit(name, { files: [{ path: await file('a.txt') }] })), /^\[VALIDATION\]/);
  await client.callTool({ name: 'webclass_suspend_attempt', arguments: { discard: true } });
  const { contents } = dataOf<{ contents: { contents_id: string; exec_count: number }[] }>(
    await client.callTool({ name: 'webclass_get_course', arguments: { course_id: ATTEMPT_COURSE_ID } })
  );
  assert.equal(contents.find(({ contents_id }) => contents_id === fakeId(name))!.exec_count, 1);
});

test('webclass_submit_report: パスワードの要る教材は、確認の前に伝える。調べられなければ、開く前に断る', async t => {
  const { fake, ctx, asked, submit, opened, posts } = await setUp(t);
  const summaries = () => fake.requests.filter(({ path }) => path.includes('score_summary_table')).length;
  const args = { texts: [{ question_no: 1, text: '架空の文' }] };
  assert.match(textOfResult(await submit('パスワードの自習', args)), /^\[VALIDATION\] .*パスワードが要る。教材は開いていない/);
  assert.deepEqual([asked.length, opened(), summaries()], [0, 0, 1]);

  // GET は 2 回までやり直す。確認の後にもう一度調べる分も失敗させる。
  fake.state.faults.push({ method: 'GET', path: /score_summary_table/, effect: 500, times: 6 });
  assert.match(textOfResult(await submit('パスワードの自習', args)), /^\[VALIDATION\] .*パスワードが要る[^]*何も送っていない/);
  assert.deepEqual([asked.length, opened(), ctx.activeAttempt], [1, 0, null]);

  const before = summaries();
  assert.match(textOfResult(await submit('パスワードの自習', { ...args, password: 'kakuu-pass' })), /文章で答える問でない/);
  assert.deepEqual([summaries(), posts()], [before, []]);
});

for (const [limit, expected] of [
  ['締切', /期限を過ぎている \(20/],
  ['制限時間', /制限時間が切れている/]
] as const) {
  for (const opener of ['webclass_start_attempt', 'webclass_submit_report']) {
    test(`webclass_submit_report: 開いたままの教材で${limit}を過ぎたら、確認の前に断る (${opener} で開く)`, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { fake, ctx, client, asked, file, submit, posts } = await setUp(t);
      const name = '添付のあるレポート';
      Object.assign(contentOf(fake, name), limit === '締切' ? { end: dueIn(5) } : { restrict: ['制限時間 [5 分]'] });
      if (opener === 'webclass_submit_report') await submit(name, { files: [{ path: await file('a.txt') }] });
      else dataOf(await client.callTool({ name: opener, arguments: { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId(name) } }));
      const times = asked.length;

      t.mock.timers.setTime(Date.now() + 10 * MINUTE);
      const text = textOfResult(await submit(name, { files: [{ path: await file('a.pdf') }] }));
      assert.match(text, /^\[NOT_AVAILABLE\] .*何も送っていない[^]*ブラウザーで状態を確かめる.*discard: true/);
      assert.match(text, expected);
      assert.doesNotMatch(text, /呼び直す/);
      assert.deepEqual([asked.length, posts(), ctx.activeAttempt?.contentsName], [times, [], name]);
      dataOf(await client.callTool({ name: 'webclass_suspend_attempt', arguments: { discard: true } }));
    });
  }
}

test('webclass_submit_report: 開いたままの教材で、確認の返事を待つ間に締切を過ぎたら送らない', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const name = 'フォームのレポート';
  let wait = 0;
  const { fake, asked, file, submit, posts } = await setUp(t, {
    answer: async () => {
      t.mock.timers.setTime(Date.now() + wait);
      return ACCEPT;
    }
  });
  contentOf(fake, name).end = dueIn(5);
  await submit(name, { files: [{ path: await file('a.txt') }] });
  wait = 8 * MINUTE;
  assert.match(textOfResult(await submit(name, { files: [{ path: await file('a.pdf') }] })), /^\[NOT_AVAILABLE\] .*期限を過ぎている/);
  assert.deepEqual([asked.length, posts()], [2, []]);
});

test('webclass_submit_report: 開いた画面の残り時間がもう無ければ、最初の送信の前に断る', async t => {
  const { fake, ctx, file, submit, posts } = await setUp(t);
  const name = 'フォームのレポート';
  contentOf(fake, name).restrict = ['制限時間 [5 分]'];
  fake.routes.unshift(altered('GET', html => html.replace(/(id="RemainSecondAtStart" value=")\d+/, '$10')));
  assert.match(textOfResult(await submit(name, { files: [{ path: await file('a.pdf') }] })), /^\[NOT_AVAILABLE\] .*制限時間が切れている.*何も送っていない/);
  assert.deepEqual([posts(), ctx.activeAttempt?.contentsName], [[], name]);
});

test('webclass_submit_report: 一覧と画面で締切が食い違うときは、断らずに確認の文へ書く', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { fake, ctx, asked, file, submit, posts } = await setUp(t);
  const name = 'フォームのレポート';
  const content = contentOf(fake, name);
  content.end = dueIn(5);
  await submit(name, { files: [{ path: await file('a.txt') }] });
  // 開いた後に延長された。
  content.end = dueIn(60);
  t.mock.timers.setTime(Date.now() + 10 * MINUTE);
  assert.equal(dataOf(await submit(name, { files: [{ path: await file('a.pdf') }] }))['verified'], true);
  assert.match(asked.at(-1)!, /締切の食い違い: 開いた画面の締切は過ぎているが、教材一覧の期限は過ぎていない/);

  // 一覧の期限だけが過ぎている形。
  const times = posts().length;
  content.end = dueIn(60);
  await submit(name, { files: [{ path: await file('b.txt') }] });
  content.end = dueIn(-5);
  await submit(name, { files: [{ path: await file('b.pdf') }] });
  assert.match(asked.at(-1)!, /締切の食い違い: 教材一覧の期限は過ぎているが、開いた画面の締切は過ぎていない/);
  assert.deepEqual([posts().length, ctx.activeAttempt], [times + 1, null]);
});

test('webclass_submit_report: 前に分かったことのうち、今の引数で答えた問を「空のまま」と書かない', async t => {
  const { asked, client, file, submit } = await setUp(t);
  const name = '2 ページのレポート';
  const files = [{ path: await file('a.pdf'), question_no: 1 }];
  assert.match(textOfResult(await submit(name, { files })), /- 問 2 が空のまま終了する/);
  await client.callTool({ name: 'webclass_suspend_attempt', arguments: { discard: true } });
  assert.equal(dataOf(await submit(name, { files, texts: [{ question_no: 2, text: '架空の文' }] }))['verified'], true);
  assert.match(asked.at(-1)!, /- 問 2: 文章/);
  assert.doesNotMatch(asked.at(-1)!, /空のまま/);
});

test('webclass_submit_report: 前に分かったことのうち、その後に webclass_save_answers で保存した問を「空のまま」と書かない', async t => {
  const { fake, asked, client, file, submit } = await setUp(t);
  const name = '2 ページのレポート';
  fake.state.attempt.quizzes.get(fakeId(name))!.questions.reverse();
  const args = { files: [{ path: await file('a.pdf'), question_no: 2 }] };
  assert.match(textOfResult(await submit(name, args)), /- 問 1 が空のまま終了する/);
  dataOf(await client.callTool({ name: 'webclass_save_answers', arguments: { answers: [{ question_no: 1, value: '架空の文' }] } }));
  assert.equal(dataOf(await submit(name, args))['verified'], true);
  assert.doesNotMatch(asked.at(-1)!, /空のまま/);
});

test('webclass_submit_report: 今のページの欄が空なのに、一覧の印が回答済みでも、「空のまま」を伝えて、承諾で提出できる', async t => {
  const { fake, ctx, asked, file, posts, submit } = await setUp(t);
  const name = '2 ページのレポート';
  fake.state.attempt.quizzes.get(fakeId(name))!.questions.reverse();
  const args = { files: [{ path: await file('a.pdf'), question_no: 2 }] };
  assert.match(textOfResult(await submit(name, args)), /- 問 1 が空のまま終了する/);
  assert.equal(posts().length, 0);
  ctx.activeAttempt!.running!.screen!.answer.pages[0]!.answered = true;
  assert.equal(dataOf(await submit(name, args))['verified'], true);
  assert.match(asked.at(-1)!, /- 問 1 が空のまま終了する/);
});

test('webclass_submit_report: 前に分かった上書きは、今回出さない問なら確認の文に書かない', async t => {
  const { fake, asked, file, submit } = await setUp(t);
  const name = '複数の問のレポート';
  const [first, second] = [{ path: await file('a.pdf'), question_no: 1 }, { path: await file('b.pdf'), question_no: 2 }];
  dataOf(await submit(name, { files: [first, second], texts: [{ question_no: 3, text: '架空の文章' }] }));
  // マイレポートに載っていない提出物。
  fake.state.submissions.submitted.length = 0;
  assert.match(textOfResult(await submit(name, { files: [first] })), /- 問 1 には提出済み/);
  assert.match(textOfResult(await submit(name, { files: [second] })), /^\[CONFIRMATION_REQUIRED\][^]*- 問 2 には提出済み/);
  assert.doesNotMatch(asked.at(-1)!, /問 1/);
  assert.equal(dataOf(await submit(name, { files: [second] }))['verified'], true);
});

test('webclass_submit_report: 続けるときは読み直し、開いて増えた利用回数を確認の文に書く', async t => {
  const { fake, asked, file, submit, opened } = await setUp(t);
  const name = 'フォームのレポート';
  contentOf(fake, name).restrict = ['実行回数 [1 回まで]'];
  await submit(name, { files: [{ path: await file('a.txt') }] });
  assert.match(asked.at(-1)!, /これまでの利用 0 回、残り 1 回/);
  assert.equal(dataOf(await submit(name, { files: [{ path: await file('a.pdf') }] }))['verified'], true);
  assert.match(asked.at(-1)!, /これまでの利用 1 回、残り 0 回/);
  assert.equal(opened(), 1);
});

test('webclass_submit_report: 続けるときに、読み取りのセッションが切れてログインし直しても、開いた教材は切れない', async t => {
  const { fake, ctx, file, submit, opened, posts } = await setUp(t);
  const name = '非同期のレポート';
  await submit(name, { files: [{ path: await file('a.txt') }] });
  const logins = () => fake.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/login.php')).length;
  const before = logins();
  let isCut = false;
  fake.routes.unshift(({ path, session }) => {
    if (isCut || !path.includes('/course.php/')) return undefined;
    isCut = true;
    session.loggedIn = false;
    return redirect('/webclass/login.php');
  });
  assert.equal(dataOf(await submit(name, { files: [{ path: await file('a.pdf') }] }))['verified'], true);
  assert.deepEqual([logins(), opened(), posts(), ctx.activeAttempt], [before + 1, 1, ['upload', 'grade'], null]);
});
