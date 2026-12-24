import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/client';

import { readLeftAttempt } from '../src/attempt/state.ts';
import { createContext } from '../src/context.ts';
import { messagePage } from './fake-webclass/attempt/pages.ts';
import { LEAK_PATTERN } from './fake-webclass/attempt/quizzes.ts';
import { ATTEMPT_COURSE_ID, COURSE_ID, fakeId } from './fake-webclass/data.ts';
import type { FakeContent } from './fake-webclass/data.ts';
import type { FakeReply, FakeRequest, FakeRoute } from './fake-webclass/http.ts';
import { acs, field, html, isOpening, isStart, jumpTo, pageJump, redirect } from './fake-webclass/http.ts';
import { attemptRoute } from './fake-webclass/routes/attempt.ts';
import { findFakeContent } from './fake-webclass/state.ts';
import { ACCEPT, connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';
import type { ElicitAnswer, World } from './helpers.ts';

interface Field {
  question_no: number;
  kind: string;
  saved: string | (string | null)[] | null;
}

interface Attempt {
  status: string;
  message: string;
  score?: string | null;
  notices?: string[];
  save?: { saved: number[]; unconfirmed: number[]; basis: string };
  screen?: {
    page: number;
    total_pages: number | null;
    pages: { page: number; answered: boolean | null }[];
    remaining_seconds: number | null;
    can: { next: boolean; previous: boolean; jump_to: number[]; suspend: boolean; finish: boolean };
    questions: { question_no: number | null; text: string; parts: { label: string }[]; media: { index: number; type: string; name: string }[]; answer_fields: Field[] }[];
    next_offset: number | null;
    total_questions: number;
  };
}

const ANSWER_PATH = /dqstn_answer/;

async function setUp(t: TestContext, env: Record<string, string> = {}, answer: ElicitAnswer | (() => ElicitAnswer) = ACCEPT) {
  const world: World = await createWorld(t, env);
  const { fake, ctx, directory } = world;
  const { client, asked } = await connectClient(t, ctx, answer);
  /** どの結果にも、正解、氏名、トークン、URL が出ていないことを、いつも確かめる。 */
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> => {
    const result = await client.callTool({ name, arguments: args });
    const all = JSON.stringify(result);
    assert.doesNotMatch(all, LEAK_PATTERN);
    assert.doesNotMatch(all, /acs_|https?:|99zz999/);
    return result;
  };
  const start = async (name: string, more: Record<string, unknown> = {}, courseId = ATTEMPT_COURSE_ID) =>
    call('webclass_start_attempt', { course_id: courseId, contents_id: fakeId(name), ...more });
  const sent = (): FakeRequest[] => fake.requests.filter(request => request.method === 'POST' && ANSWER_PATH.test(request.path));
  const commands = () => sent().map(request => field(request, 'sendCmd'));
  /** 教材を開いた数。説明画面で止まらない教材は、これだけで始まる。 */
  const opened = () => fake.requests.filter(isOpening).length;
  /** 説明画面の「開始」を送った数。 */
  const pressed = () => fake.requests.filter(isStart).length;
  const logins = () => fake.requests.filter(request => request.path.endsWith('/login.php')).length;
  const log = async (): Promise<string[]> => {
    const text = await readFile(join(directory, 'state', 'operations.jsonl'), 'utf8').catch(() => '');
    assert.doesNotMatch(text, LEAK_PATTERN);
    return text
      .split('\n')
      .filter(line => line !== '')
      .map(line => JSON.parse(line) as { operation: string; result: string })
      .map(({ operation, result }) => `${operation} ${result}`);
  };
  return { ...world, call, asked, start, sent, commands, opened, pressed, logins, log };
}

const attemptOf = (result: CallToolResult): Attempt => dataOf(result) as unknown as Attempt;
const fieldsOf = (attempt: Attempt): Field[] => attempt.screen!.questions.flatMap(question => question.answer_fields);

test('受験: 全種類の回答を、開始から採点まで 1 回ずつ送る', async t => {
  const { fake, call, asked, start, commands, opened, pressed, log } = await setUp(t);
  let attempt = attemptOf(await start('全種類の自習'));
  assert.equal(attempt.status, 'answering');
  assert.deepEqual([opened(), pressed()], [1, 0]);
  assert.match(asked[0]!, /全種類の自習[\s\S]*種類: 自習[\s\S]*利用回数を 1 回使い/);

  const values = ['2', ['1', '3'], ['2', '3', '1'], ['1', '2'], ['1', null], ['this', 'that'], '架空の星は青い。'];
  for (const [index, value] of values.entries()) {
    const [target] = fieldsOf(attempt);
    assert.equal(target!.question_no, index + 1);
    const isLast = index === values.length - 1;
    attempt = attemptOf(await call('webclass_save_answers', { answers: [{ question_no: index + 1, value }], move: isLast ? 'stay' : 'next' }));
    assert.deepEqual(attempt.save, { saved: [index + 1], unconfirmed: [], basis: isLast ? 'values' : 'page_list' });
    assert.equal(attempt.screen!.page, isLast ? 7 : index + 2);
  }
  assert.deepEqual(fieldsOf(attempt)[0]!.saved, '架空の星は青い。');
  assert.deepEqual(attempt.screen!.pages.map(page => page.answered), Array(7).fill(true));

  attempt = attemptOf(await call('webclass_save_answers', { move: 3 }));
  assert.deepEqual([attempt.screen!.page, fieldsOf(attempt)[0]!.saved], [3, ['2', '3', '1']]);

  attempt = attemptOf(await call('webclass_finish_attempt'));
  assert.equal(attempt.status, 'closed');
  assert.match(attempt.score!, /^\d+\/\d+$/);
  assert.match(asked.at(-1)!, /採点・終了する。取り消せない。\n未回答の問題は無い/);
  assert.deepEqual(fake.state.attempt.rejected, []);
  assert.equal(fake.state.attempt.finished.length, 1);
  assert.deepEqual(commands(), ['next', 'next', 'next', 'next', 'next', 'next', 'checkText', '3', 'grade']);
  assert.deepEqual((await log()).slice(0, 4), ['webclass_start_attempt pending', 'webclass_start_attempt done', 'webclass_save_answers pending', 'webclass_save_answers done']);
  // 終わった後は、ほかの道具が使える。
  assert.equal((await call('webclass_get_course', { course_id: COURSE_ID })).isError, undefined);
  assert.match(textOfResult(await call('webclass_get_attempt')), /^\[NO_ATTEMPT\]/);
});

test('webclass_start_attempt: 承諾の前と、断られたときは、教材を開かない', async t => {
  const { fake, ctx, start, opened, log } = await setUp(t, {}, () => {
    assert.equal(fake.requests.filter(request => /do_contents|qstn/.test(request.path)).length, 0);
    return { action: 'decline' };
  });
  assert.match(textOfResult(await start('全種類の自習')), /^\[CONFIRMATION_REQUIRED\]/);
  assert.equal(opened(), 0);
  assert.equal(fake.requests.filter(request => /do_contents|qstn/.test(request.path)).length, 0);
  assert.equal(ctx.activeAttempt, null);
  assert.deepEqual(await log(), []);
});

test('webclass_start_attempt: 開始してはいけない教材は、確認を取る前に断る', async t => {
  const { asked, start, opened, pressed, ctx } = await setUp(t);
  const cases: [string, RegExp, string?][] = [
    ['中間試験', /^\[NOT_AVAILABLE\] 種類が「試験」/],
    ['第1回 スライド', /^\[VALIDATION\] 種類が「資料」/],
    ['会議', /^\[NOT_AVAILABLE\] 種類が「不明」/],
    ['第0回 レポート', /^\[NOT_AVAILABLE\]/],
    ['第2回 レポート', /^\[NOT_AVAILABLE\]/],
    ['回数を使い切った自習', /^\[NOT_AVAILABLE\]/],
    ['架空のユニット', /^\[VALIDATION\]/, ATTEMPT_COURSE_ID],
    ['パスワードの自習', /^\[VALIDATION\].*パスワード/, ATTEMPT_COURSE_ID]
  ];
  for (const [name, expected, courseId = COURSE_ID] of cases) assert.match(textOfResult(await start(name, {}, courseId)), expected, name);
  assert.equal(asked.length, 0);
  assert.deepEqual([opened(), pressed()], [0, 0]);
  assert.equal(ctx.activeAttempt, null);
});

test('webclass_start_attempt: パスワードは 1 回だけ試す', async t => {
  const { ctx, start, opened, pressed, log } = await setUp(t);
  const wrong = await start('パスワードの自習', { password: 'wrong' });
  assert.match(textOfResult(wrong), /^\[NOT_AVAILABLE\] 始められなかった/);
  assert.deepEqual([opened(), pressed()], [1, 1]);
  assert.equal(ctx.activeAttempt, null);
  assert.deepEqual(await log(), ['webclass_start_attempt pending', 'webclass_start_attempt failed']);
  assert.equal(attemptOf(await start('パスワードの自習', { password: 'kakuu-pass' })).status, 'answering');
});

test('受験中は、ほかの教材を始めず、ほかの道具も断る', async t => {
  const { call, start, opened } = await setUp(t);
  await start('全種類の自習');
  assert.match(textOfResult(await start('しおりの無い自習')), /^\[ATTEMPT_ACTIVE\]/);
  assert.match(textOfResult(await call('webclass_list_courses')), /^\[ATTEMPT_ACTIVE\]/);
  assert.equal(opened(), 1);
});

test('続けて受験: 前の教材と別のセッションで開き、説明画面に別の教材が出たら始めない', async t => {
  const { fake, ctx, call, start, opened, pressed } = await setUp(t);
  dataOf(await start('1 回だけの自習'));
  await call('webclass_finish_attempt');
  // 前のセッションの説明画面には、前の教材が出る。
  fake.requests.find(isOpening)!.session.lastMaterialId = fakeId('1 回だけの自習');
  dataOf(await start('時間制限の自習'));
  await call('webclass_finish_attempt');
  assert.deepEqual(fake.state.attempt.finished.map(({ contentsId }) => contentsId), [fakeId('1 回だけの自習'), fakeId('時間制限の自習')]);
  assert.equal(new Set(fake.requests.filter(isOpening).map(({ session }) => session)).size, 2);
  assert.deepEqual([opened(), pressed()], [2, 2]);

  // 新しいセッションでも、別の教材が出る。
  fake.routes.unshift(request => {
    if (isOpening(request)) request.session.lastMaterialId = fakeId('1 回だけの自習');
    return undefined;
  });
  assert.match(textOfResult(await start('時間制限の自習')), /^\[UNSUPPORTED_PAGE\]/);
  assert.deepEqual([opened(), pressed()], [3, 2]);
  assert.equal(ctx.activeAttempt, null);
});

test('部品の自習: 中身を出さずに、読めない部品があることを知らせる', async t => {
  const { call, start } = await setUp(t);
  const first = attemptOf(await start('部品の自習'));
  const second = attemptOf(await call('webclass_save_answers', { move: 'next' }));
  for (const [attempt, text] of [[first, '聞いて選ぶ。'], [second, '並べて選ぶ。']] as const) {
    const [question] = attempt.screen!.questions;
    assert.equal(question!.text, text);
    assert.deepEqual(question!.parts.map(({ label }) => label), ['読めない部品']);
  }
});

test('保存: 届いた後に応答が切れたら、読み直すまで次を送らない', async t => {
  const { fake, call, start, sent, log } = await setUp(t);
  await start('全種類の自習');
  fake.state.attempt.cuts.push({ path: ANSWER_PATH, command: 'next' });
  const failed = textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }], move: 'next' }));
  assert.match(failed, /^\[OPERATION_UNCERTAIN\]/);
  assert.match(failed, /問題 1 の回答は、保存されたか分からない/);
  assert.match(failed, /ブラウザー/);
  assert.equal(sent().length, 1);

  for (const [name, args] of [['webclass_save_answers', { move: 'next' }], ['webclass_finish_attempt', {}], ['webclass_suspend_attempt', {}]] as const) {
    assert.match(textOfResult(await call(name, args)), /^\[OPERATION_UNCERTAIN\] 前の送信/);
  }
  assert.equal(sent().length, 1);

  const reread = attemptOf(await call('webclass_get_attempt'));
  assert.deepEqual([reread.screen!.page, reread.save], [2, { saved: [1], unconfirmed: [], basis: 'page_list' }]);
  assert.equal(attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 2, value: ['1'] }] })).save!.basis, 'values');
  assert.deepEqual((await log()).slice(2, 4), ['webclass_save_answers pending', 'webclass_save_answers uncertain']);
});

test('保存: 届く前に切れたら、読み直して保存されていないと伝える', async t => {
  const { fake, call, start, sent } = await setUp(t);
  await start('全種類の自習');
  fake.state.faults.push({ method: 'POST', path: ANSWER_PATH, effect: 'drop' });
  assert.match(textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }] })), /^\[OPERATION_UNCERTAIN\]/);
  const reread = attemptOf(await call('webclass_get_attempt'));
  assert.deepEqual([reread.save, fieldsOf(reread)[0]!.saved], [{ saved: [], unconfirmed: [1], basis: 'values' }, null]);
  assert.equal(sent().length, 1);
});

test('保存: 戻った後の設問の画面を取れなくても、受験の状態を失わない', async t => {
  const { fake, ctx, call, start, sent } = await setUp(t);
  await start('全種類の自習');
  // GET は 2 回までやり直すので、3 回とも失敗させる。
  fake.state.faults.push({ method: 'GET', path: /dqstn_question/, effect: 500, times: 3 });
  assert.match(textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' })), /^\[OPERATION_UNCERTAIN\] 送信は届いた/);
  assert.ok(ctx.activeAttempt);
  const reread = attemptOf(await call('webclass_get_attempt'));
  assert.deepEqual([reread.screen!.page, reread.save!.saved], [2, [1]]);
  assert.equal(sent().length, 1);
});

test('保存: セッションが切れたら、送り直さず、ログインし直さず、続け方を伝える', async t => {
  const { fake, ctx, call, start, sent, logins } = await setUp(t);
  await start('全種類の自習');
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] });
  const before = logins();
  for (const session of fake.state.sessions.values()) session.loggedIn = false;
  const failed = textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }] }));
  assert.match(failed, /^\[SESSION_EXPIRED\][\s\S]*届いていない。[\s\S]*受け付けられていない[\s\S]*保存できたとみなした回答: ページ 1 の問題 1[\s\S]*discard: true/);
  assert.equal(sent().length, 2);
  for (const name of ['webclass_get_attempt', 'webclass_save_answers', 'webclass_finish_attempt', 'webclass_suspend_attempt', 'webclass_view_question_media']) {
    const text = textOfResult(await call(name, name === 'webclass_view_question_media' ? { question_no: 1 } : {}));
    assert.match(text, /^\[SESSION_EXPIRED\] .*ここからは続けられない[\s\S]*採点・終了はしていない[\s\S]*ブラウザー/, name);
  }
  assert.ok(ctx.activeAttempt);
  assert.equal(logins(), before);
  assert.match(attemptOf(await call('webclass_suspend_attempt', { discard: true })).message, /受験は終わっていない/);
  assert.equal(ctx.activeAttempt, null);
  assert.equal(sent().length, 2);
  // 手放した後は、ログインし直して使える。
  assert.equal(attemptOf(await start('しおりの無い自習')).status, 'answering');
});

test('webclass_start_attempt: 開始の後、設問を読む前にセッションが切れても、ログインし直さない', async t => {
  const { fake, call, start, opened, logins } = await setUp(t);
  let before = 0;
  fake.routes.unshift(request => {
    if (request.path.endsWith('dqstn_question.php') && request.session.loggedIn) {
      before = logins();
      request.session.loggedIn = false;
    }
    return request.path.endsWith('dqstn_question.php') ? { status: 302, headers: { location: '/webclass/login.php' } } : undefined;
  });
  assert.match(textOfResult(await start('全種類の自習')), /^\[OPERATION_UNCERTAIN\][\s\S]*セッションが切れ/);
  assert.match(textOfResult(await call('webclass_get_attempt')), /^\[SESSION_EXPIRED\]/);
  assert.deepEqual([opened(), logins()], [1, before]);
});

test('終わった後にセッションが切れても、次の受験はログインし直して始められる', async t => {
  const { fake, call, start } = await setUp(t);
  await start('しおりの無い自習');
  assert.equal(attemptOf(await call('webclass_finish_attempt')).status, 'closed');
  for (const session of fake.state.sessions.values()) session.loggedIn = false;
  assert.equal(attemptOf(await start('全種類の自習')).status, 'answering');
});

test('webclass_start_attempt: 開始の後の画面を読めなくても、もう一度開始せずに読み直せる', async t => {
  const { fake, call, start, opened, pressed } = await setUp(t);
  fake.state.faults.push({ method: 'GET', path: /dqstn_answer/, effect: 500, times: 3 });
  assert.match(textOfResult(await start('1 回だけの自習')), /^\[OPERATION_UNCERTAIN\][\s\S]*繰り返さない/);
  assert.match(textOfResult(await start('1 回だけの自習')), /^\[ATTEMPT_ACTIVE\]/);
  assert.equal(attemptOf(await call('webclass_get_attempt')).status, 'answering');
  assert.deepEqual([opened(), pressed()], [1, 1]);
  assert.equal(fake.state.attempt.runs.size, 1);
});

for (const [what, name, fault, count] of [
  ['開く GET', '全種類の自習', { method: 'GET', path: /do_contents/ }, [1, 0]],
  ['「開始」の POST', '時間制限の自習', { method: 'POST', path: /show_info/ }, [1, 1]]
] as const) {
  test(`webclass_start_attempt: ${what}の応答が切れたら、読み直せないと伝え、受験中として扱う`, async t => {
    const { fake, ctx, call, start, opened, pressed, log } = await setUp(t);
    fake.state.faults.push({ ...fault, effect: 'drop' });
    assert.match(textOfResult(await start(name)), /^\[OPERATION_UNCERTAIN\][\s\S]*繰り返さない/);
    assert.match(textOfResult(await call('webclass_get_attempt')), /^\[OPERATION_UNCERTAIN\][\s\S]*ブラウザー/);
    assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[OPERATION_UNCERTAIN\]/);
    assert.match(textOfResult(await start(name)), /^\[ATTEMPT_ACTIVE\]/);
    assert.deepEqual([opened(), pressed()], count);
    assert.equal(readLeftAttempt(ctx.config.stateDir)?.contentsName, name);
    assert.equal((await log()).at(-1), 'webclass_start_attempt uncertain');
  });
}

/** 開く GET の応答を変える。 */
const whenOpening =
  (reply: () => FakeReply | undefined): FakeRoute =>
  request =>
    isOpening(request) ? reply() : undefined;

for (const [what, reply] of [
  ['5xx が返ったら、もう 1 回開かず、受験中の印を残す', () => ({ status: 503, body: '' })],
  ['ログイン画面へ移されたら、もう 1 回開かず、受験中の印を残さない', pageJump],
  ['4xx で断られたら、もう 1 回開かず、受験中の印を残さない', () => ({ status: 403, body: '' })]
] as const) {
  test(`webclass_start_attempt: 開く GET が、${what}`, async t => {
    const { fake, ctx, start, opened, pressed, log } = await setUp(t);
    fake.routes.unshift(whenOpening(reply));
    const text = textOfResult(await start('全種類の自習'));
    assert.deepEqual([opened(), pressed()], [1, 0]);
    const isLeft = !what.includes('残さない');
    assert.match(text, isLeft ? /^\[OPERATION_UNCERTAIN\]/ : /^\[(?:SESSION_EXPIRED|HTTP_ERROR)\]/);
    assert.equal(ctx.activeAttempt !== null, isLeft);
    assert.equal(readLeftAttempt(ctx.config.stateDir) !== null, isLeft);
    assert.equal((await log()).at(-1), `webclass_start_attempt ${isLeft ? 'uncertain' : 'failed'}`);
    if (isLeft) return;
    // 始まっていないので、続けて始められる。
    fake.routes.shift();
    assert.equal(attemptOf(await start('全種類の自習')).status, 'answering');
  });
}

for (const [what, change, expected] of [
  ['名前が違えば', ({ session }) => void (session.lastMaterialId = fakeId('1 回だけの自習')), /^\[UNSUPPORTED_PAGE\]/],
  ['条件が違えば', (_, content) => void (content.restrict = ['制限時間 [1 分]']), /^\[NOT_AVAILABLE\].*条件/],
  ['「開始」が無ければ', (_, content) => void (content.notStartable = true), /^\[NOT_AVAILABLE\] 始められなかった/]
] satisfies [string, (request: FakeRequest, content: FakeContent) => void, RegExp][]) {
  test(`webclass_start_attempt: 開いた説明画面の${what}、「開始」を送らず、受験中の印も残さない`, async t => {
    const { fake, ctx, start, opened, pressed, log } = await setUp(t);
    const content = findFakeContent(fake.state, fakeId('時間制限の自習'))!;
    fake.routes.unshift(request => {
      if (isOpening(request)) change(request, content);
      return undefined;
    });
    assert.match(textOfResult(await start('時間制限の自習')), expected);
    assert.deepEqual([opened(), pressed(), fake.state.attempt.runs.size], [1, 0, 0]);
    assert.deepEqual([ctx.activeAttempt, readLeftAttempt(ctx.config.stateDir)], [null, null]);
    assert.notEqual((await log()).at(-1), 'webclass_start_attempt done');
  });
}

test('webclass_start_attempt: 教材を開いて説明画面で止まった間に取り消されたら、「開始」を送らず、受験中の印も残さない', async t => {
  const { fake, ctx, opened, pressed } = await setUp(t);
  const { client } = await connectClient(t, ctx, ACCEPT);
  const cancel = new AbortController();
  fake.routes.unshift(request => {
    if (isOpening(request)) cancel.abort();
    return undefined;
  });
  const args = { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('時間制限の自習') };
  await assert.rejects(client.callTool({ name: 'webclass_start_attempt', arguments: args }, { signal: cancel.signal }));
  // 列の最後まで待つ。
  await ctx.exclusive(async () => undefined);
  assert.deepEqual([opened(), pressed(), fake.state.attempt.runs.size], [1, 0, 0]);
  assert.deepEqual([ctx.activeAttempt, readLeftAttempt(ctx.config.stateDir)], [null, null]);
});

test('webclass_save_answers: 誤った回答、無い操作、対応していない欄は、送る前に断る', async t => {
  const { call, start, sent } = await setUp(t);
  await start('前へ戻れない自習');
  assert.match(textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '9' }] })), /^\[VALIDATION\]/);
  assert.match(textOfResult(await call('webclass_save_answers')), /^\[VALIDATION\]/);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'previous' })), /^\[NOT_AVAILABLE\]/);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 3 })), /^\[NOT_AVAILABLE\]/);
  assert.match(textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] })), /^\[NOT_AVAILABLE\].*移らずに保存/);
  assert.match(textOfResult(await call('webclass_suspend_attempt')), /^\[NOT_AVAILABLE\]/);
  assert.equal(sent().length, 0);
  // 回答の有無が分からない教材では、移れたことだけが根拠になる。
  assert.equal(attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' })).save!.basis, 'moved');
});

for (const name of ['知らない種類の自習', '選択部品の自習', 'フォームのレポート']) {
  test(`webclass_save_answers: 送れない欄のある画面では何も送らない (${name})`, async t => {
    const { call, start, sent } = await setUp(t);
    const first = attemptOf(await start(name));
    assert.ok(['unsupported', 'report'].includes(fieldsOf(first)[0]!.kind));
    assert.match(textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] })), /^\[UNSUPPORTED_PAGE\]/);
    assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[UNSUPPORTED_PAGE\]/);
    assert.equal(sent().length, 0);
  });
}

test('webclass_save_answers: 戻ると回答が消える教材では、確認を取る', async t => {
  let answer: ElicitAnswer = ACCEPT;
  const { call, asked, start, commands } = await setUp(t, {}, () => answer);
  await start('回答で進む自習');
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' });
  answer = { action: 'decline' };
  // 戻ると消える回答を「保存した」と伝えない。
  const both = await call('webclass_save_answers', { answers: [{ question_no: 2, value: ['1'] }], move: 'previous' });
  assert.match(textOfResult(both), /^\[VALIDATION\].*消える/);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'previous' })), /^\[CONFIRMATION_REQUIRED\]/);
  assert.match(asked.at(-1)!, /回答が消える/);
  assert.deepEqual(commands(), ['next']);
  answer = ACCEPT;
  assert.equal(attemptOf(await call('webclass_save_answers', { move: 'previous' })).screen!.page, 1);
});

test('全問 1 ページ: 一部の回答を保存し、未回答を確認の文に入れて終了する', async t => {
  const { fake, call, asked, start, commands } = await setUp(t);
  const first = attemptOf(await start('全問1ページの自習'));
  assert.deepEqual(first.screen!.questions.map(question => [question.question_no, question.answer_fields.length]), [[1, 1], [2, 1], [3, 1], [4, 1]]);
  const saved = attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }, { question_no: 4, value: ['is', 'pen'] }] }));
  assert.deepEqual(saved.save, { saved: [1, 4], unconfirmed: [], basis: 'values' });
  const rest = attemptOf(await call('webclass_get_attempt', { offset: 2 }));
  assert.deepEqual([rest.screen!.questions.length, rest.screen!.total_questions], [2, 4]);
  assert.equal(attemptOf(await call('webclass_finish_attempt')).status, 'closed');
  assert.match(asked.at(-1)!, /未回答の問題: 2、3/);
  assert.deepEqual(commands(), ['checkText', 'grade']);
  assert.deepEqual(fake.state.attempt.rejected, []);
});

test('webclass_finish_attempt: 未回答のページを伝え、断られたら送らない', async t => {
  const { call, asked, start, sent } = await setUp(t, { UNWC_CONFIRM: 'token' });
  const first = textOfResult(await start('全種類の自習'));
  const token = /confirmation_token="([^"]+)"/.exec(first)![1];
  dataOf(await start('全種類の自習', { confirmation_token: token }));
  const asking = textOfResult(await call('webclass_finish_attempt'));
  assert.match(asking, /^\[CONFIRMATION_REQUIRED\][\s\S]*今のページ \(1\) の未回答の問題: 1\n未回答のページ: 2、3、4、5、6、7/);
  assert.equal(sent().length, 0);
  // 確認の後に回答が変わったら、確認を取り直す。
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] });
  const old = /confirmation_token="([^"]+)"/.exec(asking)![1];
  assert.match(textOfResult(await call('webclass_finish_attempt', { confirmation_token: old })), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(sent().length, 1);
  assert.equal(asked.length, 0);
});

test('webclass_finish_attempt: 確認の画面が、もう伝えたことしか示さなければ、1 回の承諾で終える', async t => {
  const { fake, ctx, call, asked, start, commands, log } = await setUp(t);
  await start('確認が挟まる自習');
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] });
  const closed = attemptOf(await call('webclass_finish_attempt'));
  assert.equal(closed.status, 'closed');
  assert.match(asked.at(-1)!, /未回答のページ: 2/);
  assert.equal(asked.length, 2);
  assert.deepEqual(commands(), ['1', 'grade', 'grade']);
  assert.deepEqual([fake.state.attempt.finished.length, fake.state.attempt.rejected, ctx.activeAttempt], [1, [], null]);
  assert.deepEqual((await log()).slice(-4), ['webclass_finish_attempt pending', 'webclass_finish_attempt failed', 'webclass_finish_attempt pending', 'webclass_finish_attempt done']);
});

test('webclass_finish_attempt: 確認の画面が新しいことを示したら、送らずに見せて、承諾を取り直す', async t => {
  let answer: ElicitAnswer = ACCEPT;
  const { fake, call, asked, start, commands } = await setUp(t, {}, () => answer);
  fake.state.attempt.quizzes.get(fakeId('確認が挟まる自習'))!.confirmNote = '終えると、答え直せません。★';
  await start('確認が挟まる自習');
  const stopped = attemptOf(await call('webclass_finish_attempt'));
  assert.equal(stopped.status, 'stopped');
  assert.match(stopped.message, /まだ終わっていない[\s\S]*webclass_finish_attempt をもう一度/);
  assert.deepEqual(stopped.notices, ['未回答の設問があります: 1, 2', '終えると、答え直せません。']);
  assert.deepEqual(commands(), ['grade']);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[OPERATION_UNCERTAIN\] 終了の前の確認の画面/);

  answer = { action: 'decline' };
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[CONFIRMATION_REQUIRED\]/);
  assert.match(asked.at(-1)!, /終了の前の確認の画面[\s\S]*- 未回答の設問があります: 1, 2\n- 終えると、答え直せません。/);
  assert.equal(fake.state.attempt.finished.length, 0);
  // 設問へ戻って、続けることもできる。
  assert.equal(attemptOf(await call('webclass_get_attempt')).status, 'answering');
  assert.equal(attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] })).save!.basis, 'values');

  answer = ACCEPT;
  assert.equal(attemptOf(await call('webclass_finish_attempt')).status, 'stopped');
  assert.equal(attemptOf(await call('webclass_finish_attempt')).status, 'closed');
  assert.deepEqual(commands(), ['grade', '1', 'grade', 'grade']);
  assert.deepEqual([fake.state.attempt.finished.length, fake.state.attempt.rejected], [1, []]);
});

/** 受験の応答の HTML を書き換えて返す。 */
const altered =
  (command: string, change: (html: string) => string): FakeRoute =>
  (request, state) => {
    if (!ANSWER_PATH.test(request.path) || field(request, 'sendCmd') !== command) return undefined;
    const reply = attemptRoute(request, state)!;
    return { ...reply, body: change(String(reply.body)) };
  };

test('webclass_finish_attempt: 確認の画面のフォームやボタンを読めなければ、終わっていないと伝えて止まる', async t => {
  const changes: ((html: string) => string)[] = [
    html => html.replace(/<button id="GradeBtn"[\s\S]*?<\/button>/, ''),
    html => html.replace('gradeAndClose()', 'kakuu()'),
    html => html.replace('</table>', '</table><input type="checkbox" name="agree" value="1">'),
    html => html.replace('name="sendCmd"', 'name="command"'),
    html => html.replace('id="ContinueQstnBtn"', 'id="ContinueQstnBtn" name="continuebutton"')
  ];
  for (const change of changes) {
    const { fake, ctx, call, start, commands, log } = await setUp(t);
    fake.routes.unshift(altered('grade', change));
    await start('確認が挟まる自習');
    const stopped = attemptOf(await call('webclass_finish_attempt'));
    assert.equal(stopped.status, 'stopped');
    assert.match(stopped.message, /まだ終わっていない[\s\S]*ブラウザー/);
    assert.ok(ctx.activeAttempt);
    assert.equal(fake.state.attempt.finished.length, 0);
    assert.deepEqual(commands(), ['grade']);
    assert.equal((await log()).at(-1), 'webclass_finish_attempt failed');
    assert.equal(attemptOf(await call('webclass_get_attempt')).status, 'answering');
  }
});

test('webclass_finish_attempt: 確認の画面から送った結果が分からなければ、もう一度送らない', async t => {
  const { fake, call, start, commands } = await setUp(t);
  fake.state.attempt.quizzes.get(fakeId('確認が挟まる自習'))!.confirmNote = '架空の注意';
  await start('確認が挟まる自習');
  await call('webclass_finish_attempt');
  fake.state.attempt.cuts.push({ path: ANSWER_PATH, command: 'grade' });
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\]/);
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\] 前の送信/);
  assert.deepEqual(commands(), ['grade', 'grade']);
});

test('終了や保存の後に、知らせだけを出して授業のページへ移されても、知らせを伝える', async t => {
  const jump = (text: string) => () => `<html><body><script>
// alert('コメント');
function later() { alert('関数の中'); }
alert(${JSON.stringify(text)});
window.top.location.href="/webclass/course.php/${ATTEMPT_COURSE_ID}/";
</script></body></html>`;
  const { fake, ctx, call, start } = await setUp(t);
  fake.routes.unshift(altered('grade', jump('登録は完了しました')));
  await start('しおりの無い自習');
  const closed = attemptOf(await call('webclass_finish_attempt'));
  assert.deepEqual([closed.status, closed.notices], ['closed', []]);
  assert.match(closed.message, /画面の題: 登録は完了しました/);
  assert.equal(ctx.activeAttempt, null);

  await start('全種類の自習');
  fake.routes.unshift(altered('next', jump('この操作は受け付けられません')));
  const refused = attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' }));
  assert.deepEqual([refused.status, refused.notices, refused.save!.unconfirmed], ['stopped', ['この操作は受け付けられません'], [1]]);
  assert.ok(ctx.activeAttempt);
});

test('webclass_finish_attempt: 全部答えるまで押せない「終了」は送らない', async t => {
  const { call, start, sent } = await setUp(t);
  assert.equal(attemptOf(await start('全部答えるまで終われない自習')).screen!.can.finish, false);
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[NOT_AVAILABLE\]/);
  assert.equal(sent().length, 0);
});

test('webclass_finish_attempt: 応答が切れても、もう一度送らない', async t => {
  const { fake, call, start, commands } = await setUp(t);
  await start('全種類の自習');
  fake.state.attempt.cuts.push({ path: ANSWER_PATH, command: 'grade' });
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\]/);
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\] 前の送信/);
  // 終わった後に開くと、受験が切れた画面になる。終わったとは決めつけず、ブラウザーで確かめてもらう。
  assert.equal(attemptOf(await call('webclass_get_attempt')).status, 'stopped');
  assert.deepEqual(commands(), ['grade']);
  assert.equal(fake.state.attempt.finished.length, 1);
});

test('webclass_suspend_attempt: しおりで中断し、もう一度開くと続きから始まる', async t => {
  const { call, start, commands } = await setUp(t);
  await start('全種類の自習');
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '3' }], move: 'next' });
  const suspended = attemptOf(await call('webclass_suspend_attempt'));
  assert.equal(suspended.status, 'closed');
  assert.match(suspended.message, /まだ採点・終了はしていない/);
  assert.deepEqual(commands(), ['next', 'bookmark']);
  const again = attemptOf(await start('全種類の自習'));
  assert.deepEqual([again.screen!.page, again.screen!.pages[0]!.answered], [2, true]);
});

test('時間制限: 残りを減らして伝え、時間切れで閉じたことが分かる', async t => {
  const { fake, ctx, call, asked, start } = await setUp(t);
  const first = attemptOf(await start('時間制限の自習'));
  assert.match(asked[0]!, /制限時間: 5 分/);
  assert.ok(first.screen!.remaining_seconds! > 290 && first.screen!.remaining_seconds! <= 300);
  ctx.activeAttempt!.running!.screenAt -= 60_000;
  assert.ok(attemptOf(await call('webclass_get_attempt')).screen!.remaining_seconds! <= 240);
  fake.state.attempt.clockOffsetMs = 6 * 60_000;
  const closed = attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] }));
  assert.deepEqual([closed.status, closed.save!.unconfirmed], ['closed', [1]]);
  assert.match(closed.message, /保存を確かめられなかった.*時間切れ/);
  assert.equal(ctx.activeAttempt, null);
});

test('webclass_view_question_media: 画像は結果に入れ、音声と大きな画像は保存する', async t => {
  const { fake, call, start } = await setUp(t);
  const first = attemptOf(await start('音声と画像の自習'));
  assert.equal(first.screen!.questions[0]!.media[0]!.type, 'audio');
  const audio = dataOf(await call('webclass_view_question_media', { question_no: 1 }));
  assert.equal(await readFile(audio['saved_path'] as string, 'utf8'), 'ID3 kakuu audio');

  await call('webclass_save_answers', { move: 'next' });
  const image = await call('webclass_view_question_media', { question_no: 2 });
  assert.equal(dataOf(image)['saved_path'], null);
  assert.deepEqual(image.content.filter(block => block.type === 'image').map(block => block.mimeType), ['image/png']);
  assert.match(textOfResult(await call('webclass_view_question_media', { question_no: 2, index: 9 })), /^\[VALIDATION\]/);
  assert.match(textOfResult(await call('webclass_view_question_media', { question_no: 7 })), /^\[VALIDATION\]/);

  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(4 * 1024 * 1024)]);
  fake.routes.unshift(request => (request.path.endsWith('show_image.php') ? { headers: { 'content-type': 'image/png' }, body: png } : undefined));
  const large = await call('webclass_view_question_media', { question_no: 2 });
  assert.equal(large.content.filter(block => block.type === 'image').length, 0);
  assert.equal((await readFile(dataOf(large)['saved_path'] as string)).length, png.length);
});

test('webclass_view_question_media: 解答欄の無いページの画像は、ページ番号で取る', async t => {
  const { fake, call, start } = await setUp(t);
  await start('音声と画像の自習');
  fake.routes.unshift(altered('next', html => html.replace(/<table class="qstnoptions"[\s\S]*?<\/fieldset>[\s\S]*?<\/table>/, '')));
  const second = attemptOf(await call('webclass_save_answers', { move: 'next' }));
  assert.deepEqual([second.screen!.page, fieldsOf(second), second.screen!.questions[0]!.media.map(({ type }) => type)], [2, [], ['image']]);
  assert.match(textOfResult(await call('webclass_view_question_media', { question_no: 1 })), /^\[VALIDATION\][\s\S]*screen\.page/);
  assert.equal(dataOf(await call('webclass_view_question_media', { question_no: 2 }))['content_type'], 'image/png');
});

test('webclass_view_question_media: 添付を取れなければ、できない取り直しを案内せず、ブラウザーで保存してもらう', async t => {
  const { fake, call, start } = await setUp(t);
  fake.state.attempt.quizzes.get(fakeId('添付のあるレポート'))!.questions[0]!.handouts = ['無い.pdf', '手順.html'];
  fake.state.files.byName.set('手順.html', { contentType: 'text/html', data: Buffer.from('<html><body>架空の手順</body></html>') });
  await start('添付のあるレポート');
  for (const [index, code] of [[1, 'LAYOUT_CHANGED'], [2, 'UNSUPPORTED_PAGE']] as const) {
    const text = textOfResult(await call('webclass_view_question_media', { question_no: 1, index }));
    assert.match(text, new RegExp(`^\\[${code}\\][\\s\\S]*ブラウザーで教材を開いて保存する。開くと利用回数が増える`));
    assert.doesNotMatch(text, /URL を返した道具/);
  }
  // セッションが切れたときは、受験を続けられないことを伝える。
  for (const session of fake.state.sessions.values()) session.loggedIn = false;
  fake.routes.unshift(request => (request.path.endsWith('file_down.php') ? { status: 302, headers: { location: '/webclass/login.php' } } : undefined));
  assert.match(textOfResult(await call('webclass_view_question_media', { question_no: 1 })), /^\[SESSION_EXPIRED\] .*続けられない/);
});

for (const [what, restrict, absolute, execCount, isLast] of [
  ['1 回限り', ['実行回数 [1 回まで]'], [], 0, true],
  ['利用回数から、残りが 1 回', ['実行回数 [3 回まで]'], [], 2, true],
  ['説明画面の残りが 1 回 (利用回数より優先)', ['実行回数 [3 回まで]'], ['あと 1 回実施できます。'], 0, true],
  ['説明画面の残りが 2 回 (利用回数より優先)', ['実行回数 [3 回まで]'], ['あと 2 回実施できます。'], 2, false],
  ['残りが 2 回', ['実行回数 [3 回まで]'], [], 1, false],
  ['制限なし', [], [], 5, false]
] satisfies [string, string[], string[], number, boolean][]) {
  test(`webclass_start_attempt: レポートの最後の 1 回なら、承諾の前に伝え、後で開き直すように案内しない (${what})`, async t => {
    const { fake, asked, start } = await setUp(t);
    Object.assign(findFakeContent(fake.state, fakeId('添付のあるレポート'))!, { restrict, absolute, execCount });
    const { message } = attemptOf(await start('添付のあるレポート'));
    assert.equal(/読むだけでも最後の 1 回を使う。提出するファイルを用意してから始める/.test(asked[0]!), isLast);
    assert.match(message, isLast ? /最後の 1 回を使った.*開き直せない.*利用者に尋ねる/ : /discard: true を渡し、後で webclass_submit_report で開き直す/);
    assert.equal(/discard/.test(message), !isLast);
  });
}

test('webclass_start_attempt: 最後の 1 回のレポートなら、1 ページ目にファイルの欄が無くても、開始の後を読み直したときも、開き直せないと伝える', async t => {
  const isLast = /最後の 1 回を使った.*開き直せない/;
  for (const name of ['2 ページのレポート', '添付のあるレポート']) {
    const { fake, call, start } = await setUp(t);
    Object.assign(findFakeContent(fake.state, fakeId(name))!, { restrict: ['実行回数 [1 回まで]'], execCount: 0 });
    if (name === '2 ページのレポート') {
      fake.state.attempt.quizzes.get(fakeId(name))!.questions.reverse();
      const started = attemptOf(await start(name));
      assert.deepEqual(fieldsOf(started).map(({ kind }) => kind), ['text']);
      assert.match(started.message, isLast);
      // 送った後は、提出が済んだかもしれないので、提出を勧めない。
      assert.doesNotMatch(attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '架空の文' }] })).message, isLast);
    } else {
      fake.state.faults.push({ method: 'GET', path: /dqstn_answer/, effect: 500, times: 3 });
      assert.match(textOfResult(await start(name)), /^\[OPERATION_UNCERTAIN\]/);
      assert.match(attemptOf(await call('webclass_get_attempt')).message, isLast);
    }
  }
});

test('webclass_start_attempt: 設問の文が無いレポートでも、添付があれば、渡せない内容があると言わない', async t => {
  for (const handouts of [['解答用紙.pdf'], undefined]) {
    const { fake, start } = await setUp(t);
    Object.assign(fake.state.attempt.quizzes.get(fakeId('添付のあるレポート'))!.questions[0]!, { text: '', handouts });
    const result = await start('添付のあるレポート');
    assert.equal(attemptOf(result).screen!.questions[0]!.media.length, handouts?.length ?? 0);
    assert.equal(/文も画像も音声も見つからない設問/.test(textOfResult(result)), !handouts);
  }
});

test('webclass_finish_attempt: 終了の後に説明画面が出たら、終わっていないと決めつけず、送り直さない', async t => {
  const name = '時間制限の自習';
  for (const screen of ['show_frame.php', 'show_info.php']) {
    const { fake, ctx, call, start, commands, log } = await setUp(t);
    await start(name);
    fake.routes.unshift((request, state) => {
      if (request.method !== 'POST' || field(request, 'sendCmd') !== 'grade') return undefined;
      attemptRoute(request, state);
      return jumpTo(`${screen}?set_contents_id=${fakeId(name)}&acs_=${acs()}`);
    });
    const text = textOfResult(await call('webclass_finish_attempt'));
    assert.match(text, /^\[OPERATION_UNCERTAIN\][\s\S]*教材の説明画面が出た/);
    assert.doesNotMatch(text, /まだ終わっていない/);
    assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\].*送っていない/);
    assert.deepEqual([fake.state.attempt.finished.length, commands(), (await log()).at(-1)], [1, ['grade'], 'webclass_finish_attempt uncertain']);
    assert.ok(ctx.activeAttempt);
  }
});

test('webclass_start_attempt: 最後の 1 回でも、レポートでなければ、提出の案内を足さない', async t => {
  const { asked, start } = await setUp(t);
  assert.doesNotMatch(attemptOf(await start('1 回だけの自習')).message, /最後の 1 回/);
  assert.doesNotMatch(asked[0]!, /最後の 1 回/);
});

test('長い設問でも、結果の上限を超えて保存の結果を失わない', async t => {
  const { fake, call, start } = await setUp(t);
  const quiz = fake.state.attempt.quizzes.get(fakeId('全種類の自習'))!;
  quiz.questions[1]!.text = '架空の長い設問。'.repeat(10_000);
  await start('全種類の自習');
  const next = attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' }));
  assert.deepEqual(next.save!.saved, [1]);
  assert.match(next.screen!.questions[0]!.text, /長いので省いた/);
});

test('60 秒ごとにセッションを保ち、60 分使わなければ止め、呼ぶとまた始める', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { fake, ctx, call, start } = await setUp(t);
  await start('全種類の自習');
  const updates = () => fake.requests.filter(request => request.path.endsWith('lm.php/api/update'));
  const minute = async () => {
    t.mock.timers.tick(60_000);
    await ctx.exclusive(async () => undefined);
  };
  for (let i = 0; i < 70; i++) await minute();
  assert.equal(updates().length, 59);
  assert.equal(field(updates()[0]!, 'contents_id'), fakeId('全種類の自習'));
  await call('webclass_get_attempt');
  await minute();
  assert.equal(updates().length, 60);

  // 受験が切れたと分かったら止め、次の送信も止める。
  fake.state.attempt.active.clear();
  await minute();
  await minute();
  assert.equal(updates().length, 61);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[OPERATION_UNCERTAIN\]/);
});

test('webclass_start_attempt: 確認したものと別の教材の設問が開いたら、読み直しても続けさせない', async t => {
  const { fake, ctx, call, start, sent } = await setUp(t);
  fake.routes.unshift((request, state) => {
    if (!ANSWER_PATH.test(request.path)) return undefined;
    const reply = attemptRoute(request, state)!;
    return { ...reply, body: String(reply.body).replace(/("contents_id"\s*:\s*")[0-9a-f]{32}/g, (_, key: string) => key + fakeId('別の教材')).replace(/contents_name=[^&]*/g, 'contents_name=kakuu') };
  });
  assert.match(textOfResult(await start('全種類の自習')), /^\[OPERATION_UNCERTAIN\].*別の教材/);
  assert.ok(ctx.activeAttempt);
  assert.match(textOfResult(await call('webclass_get_attempt')), /^\[OPERATION_UNCERTAIN\]/);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[OPERATION_UNCERTAIN\]/);
  assert.equal(sent().length, 0);
});

test('移動だけを送って誤りの画面が返ったら、「移った」と伝えない', async t => {
  const { fake, call, start } = await setUp(t);
  await start('全種類の自習');
  fake.state.attempt.active.clear();
  const stopped = attemptOf(await call('webclass_save_answers', { move: 'next' }));
  assert.equal(stopped.status, 'stopped');
  assert.doesNotMatch(stopped.message, /ページを移った/);
});

test('webclass_suspend_attempt: 時間切れで終わった画面を、中断できたと伝えない', async t => {
  const { fake, call, start } = await setUp(t);
  await start('時間制限の自習');
  fake.state.attempt.clockOffsetMs = 6 * 60_000;
  const closed = attemptOf(await call('webclass_suspend_attempt'));
  assert.equal(closed.status, 'closed');
  assert.doesNotMatch(closed.message, /採点・終了はしていない/);
  assert.match(closed.message, /ブラウザーで確かめる.*制限時間を過ぎた/);
});

test('保存: 時間切れで閉じたときの記録は、済んだことにしない', async t => {
  const { fake, call, start, log } = await setUp(t);
  await start('時間制限の自習');
  fake.state.attempt.clockOffsetMs = 6 * 60_000;
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] });
  assert.equal((await log()).at(-1), 'webclass_save_answers uncertain');
});

test('保存: 断られたら、受け付けられていないと伝え、同じ画面から続けられる', async t => {
  const { fake, call, start, sent } = await setUp(t);
  await start('全種類の自習');
  fake.state.faults.push({ method: 'POST', path: ANSWER_PATH, effect: 403 });
  const args = { answers: [{ question_no: 1, value: '1' }] };
  assert.match(textOfResult(await call('webclass_save_answers', args)), /^\[HTTP_ERROR\][\s\S]*問題 1 の回答は、受け付けられていない/);
  assert.equal(sent().length, 1);
  assert.deepEqual(attemptOf(await call('webclass_save_answers', args)).save!.saved, [1]);
});

test('webclass_view_question_media: セッションが切れていたら、ログインし直さず、その後も古い画面を送らない', async t => {
  const { fake, call, start, sent, logins } = await setUp(t);
  await start('音声と画像の自習');
  const before = logins();
  for (const session of fake.state.sessions.values()) session.loggedIn = false;
  fake.routes.unshift(request => (request.path.includes('direct_download_inspector') && !request.session.loggedIn ? { status: 302, headers: { location: '/webclass/login.php' } } : undefined));
  assert.match(textOfResult(await call('webclass_view_question_media', { question_no: 1 })), /^\[SESSION_EXPIRED\] .*続けられない/);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[SESSION_EXPIRED\]/);
  assert.deepEqual([sent().length, logins()], [0, before]);
});

/** 受験の授業に教材を足す。 */
function addContent({ fake }: Pick<World, 'fake'>, id: string, name: string): void {
  const course = fake.state.courses.find(candidate => candidate.id === ATTEMPT_COURSE_ID)!;
  course.folders[0]!.contents.push({ id, name, kind: '自習' });
}

test('リンク教材: 開くと一覧と違う ID の画面に着いても、同じ教材として受験できる', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const world = await setUp(t);
  const { fake, ctx, call, start, commands } = world;
  const name = '架空の小テスト (link)';
  addContent(world, fakeId(name), name);
  assert.equal(attemptOf(await start(name)).status, 'answering');
  // セッションを保つ通信は、画面の ID で送る。
  t.mock.timers.tick(60_000);
  await ctx.exclusive(async () => undefined);
  const update = fake.requests.find(request => request.path.endsWith('lm.php/api/update'))!;
  assert.equal(field(update, 'contents_id'), fakeId(`${name}の元`));

  fake.state.attempt.cuts.push({ path: ANSWER_PATH, command: '1' });
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] });
  assert.deepEqual(attemptOf(await call('webclass_get_attempt')).save!.saved, [1]);
  assert.equal(attemptOf(await call('webclass_finish_attempt')).status, 'closed');
  assert.deepEqual(commands(), ['1', 'grade']);
  assert.deepEqual(fake.state.attempt.rejected, []);
});

test('webclass_start_attempt: 開いた画面の ID が違い、名前も違うか、同じ名前の別の教材なら、続けさせない', async t => {
  for (const [name, shown, listed] of [
    ['全種類の自習', '別の名前', false],
    ['架空の小テスト (link)', '別の小テスト', false],
    ['全種類の自習', '全種類の自習', true]
  ] as const) {
    const world = await setUp(t);
    const { fake, call, start, sent } = world;
    if (name.endsWith('(link)')) addContent(world, fakeId(name), name);
    if (listed) addContent(world, fakeId('双子'), shown);
    fake.state.attempt.links.set(fakeId(name), { id: fakeId('双子'), name: shown });
    assert.match(textOfResult(await start(name)), /^\[OPERATION_UNCERTAIN\].*別の教材/);
    assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[OPERATION_UNCERTAIN\]/);
    assert.equal(sent().length, 0);
  }
});

test('操作の記録を書けなければ、送らない', async t => {
  const { directory, ctx, start, opened } = await setUp(t);
  await writeFile(join(directory, 'state'), '');
  const failed = textOfResult(await start('全種類の自習'));
  assert.match(failed, /^\[NOT_AVAILABLE\] 操作の記録を書けないので、送っていない/);
  assert.equal(opened(), 0);
  assert.equal(ctx.activeAttempt, null);
});

test('webclass_finish_attempt: 一部の行だけの回答と、分からないページを、確認の文に入れる', async t => {
  const { call, asked, start, commands } = await setUp(t);
  await start('全種類の自習');
  await call('webclass_save_answers', { move: 5 });
  await call('webclass_save_answers', { answers: [{ question_no: 5, value: ['1', null] }] });
  assert.equal(attemptOf(await call('webclass_finish_attempt')).status, 'closed');
  assert.match(asked.at(-1)!, /一部の行が未回答の問題: 5/);
  assert.equal(commands().at(-1), 'grade');
  await start('前へ戻れない自習');
  await call('webclass_finish_attempt');
  assert.match(asked.at(-1)!, /回答したか分からないページ: 2、3/);
});

test('終了の後に、何も示さず授業のページへ移されたら、終わったとは伝えない', async t => {
  const { fake, call, start, log } = await setUp(t);
  fake.routes.unshift(altered('grade', () => `<html><script>location.href="/webclass/course.php/${ATTEMPT_COURSE_ID}/";</script></html>`));
  await start('しおりの無い自習');
  const closed = attemptOf(await call('webclass_finish_attempt'));
  assert.match(closed.message, /終わったかは確かめられていない/);
  assert.equal((await log()).at(-1), 'webclass_finish_attempt uncertain');
});

/** 採点か中断の応答を、クエリーを変えた do_contents.php への移動にする。 */
const toOpening = (query: string): FakeRoute => altered('grade', () => jumpPage(query));
const jumpPage = (query: string): string => String(jumpTo(`do_contents.php?${query}`).body);
const openings = (requests: FakeRequest[]): FakeRequest[] => requests.filter(({ path }) => path.endsWith('/do_contents.php'));

test('採点の後に do_contents.php へ移される教材でも、そこを 1 回だけ開いて終える', async t => {
  const { fake, ctx, call, start, commands, log } = await setUp(t);
  await start('移されて終わる自習');
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }], move: 'next' });
  await call('webclass_save_answers', { answers: [{ question_no: 2, value: ['this', 'that'] }], move: 1 });
  const before = openings(fake.requests).length;
  const closed = attemptOf(await call('webclass_finish_attempt'));
  assert.equal(closed.status, 'closed');
  assert.match(closed.score!, /^\d+\/\d+$/);
  const [left, ...more] = openings(fake.requests).slice(before);
  assert.deepEqual([left!.query.has('reset_status'), left!.query.has('start_from_show_info'), more.length], [false, false, 0]);
  assert.equal(fake.state.attempt.finished.length, 1);
  assert.deepEqual(commands(), ['next', '1', 'grade']);
  assert.equal(ctx.activeAttempt, null);
  assert.equal((await log()).at(-1), 'webclass_finish_attempt done');
});

test('中断の後に do_contents.php へ移される教材でも、しおりをつけて閉じる', async t => {
  const { fake, call, start } = await setUp(t);
  await start('移されて終わる自習');
  const closed = attemptOf(await call('webclass_suspend_attempt'));
  assert.equal(closed.status, 'closed');
  assert.match(closed.message, /しおりをつけて中断した/);
  assert.equal(fake.state.attempt.runs.get(fakeId('移されて終わる自習'))!.status, 'suspended');
});

for (const [what, query, shown] of [
  ['開き直す印がある', (id: string) => `reset_status=1&set_contents_id=${id}&acs_=${acs()}`, 'reset_status=1、set_contents_id'],
  [
    '始める印がある',
    (id: string) => `set_contents_id=${id}&language=JAPANESE&rnd=ab12c&content_mode=i&start_from_show_info=true&content_mode=q&utitle=himitsu&acs_=${acs()}`,
    'set_contents_id、language=JAPANESE、rnd、content_mode=i、start_from_show_info=true、content_mode=q、utitle'
  ]
] as const) {
  test(`採点の後に移された do_contents.php に${what}なら、開かずに、クエリーの名前を伝える`, async t => {
    const { fake, ctx, call, start, sent, log } = await setUp(t);
    const id = fakeId('移されて終わる自習');
    await start('移されて終わる自習');
    await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }], move: 'next' });
    const before = openings(fake.requests).length;
    fake.routes.unshift(toOpening(query(id)));
    const failed = textOfResult(await call('webclass_finish_attempt'));
    assert.match(failed, /^\[OPERATION_UNCERTAIN\]/);
    assert.ok(failed.includes(`クエリーの項目: ${shown})`), failed);
    assert.doesNotMatch(failed, new RegExp(`${id}|ab12c|himitsu`));
    // 一覧から開き直すと、保存した回答が出ないことがある。
    assert.match(failed, /webclass_get_attempt で画面を読み直す[^]*新しい受験になり[^]*先に、送った回答をまとめて利用者に渡/);
    assert.equal(openings(fake.requests).length, before);
    assert.equal((await log()).at(-1), 'webclass_finish_attempt uncertain');

    // 設問の画面が出ても、採点は送った時点で済んでいる。もう一度送らせない。
    fake.routes.shift();
    const graded = attemptOf(await call('webclass_get_attempt'));
    assert.equal(graded.status, 'closed');
    assert.match(graded.message, /採点・終了は済んでいた.*回答の履歴/);
    assert.match(graded.score!, /^\d+$/);
    assert.deepEqual([sent().length, fake.state.attempt.finished.length], [2, 1]);
    assert.equal(ctx.activeAttempt, null);
  });
}

test('採点が届かず設問の画面が出たら、前の記録と取り違えず、済んでいないと伝える', async t => {
  const { fake, call, start } = await setUp(t);
  const id = fakeId('移されて終わる自習');
  fake.state.detail.results.set(id, [{ time: new Date(Date.now() - 60_000 + 9 * 3_600_000).toISOString().slice(0, 19).replace('T', ' '), grade: '-', score: '1' }]);
  await start('移されて終わる自習');
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }], move: 'next' });
  fake.state.faults.push({ method: 'POST', path: ANSWER_PATH, effect: 'drop' });
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\]/);
  const shown = attemptOf(await call('webclass_get_attempt'));
  assert.equal(shown.status, 'answering');
  assert.match(shown.message, /記録が無いので.*済んでいないとみられる.*承諾を取り直す/);
  // 履歴を読むのは別のセッションなので、受験はそのまま続けられる。
  assert.equal(attemptOf(await call('webclass_finish_attempt')).status, 'closed');
  assert.equal(fake.state.attempt.finished.length, 1);
});

test('採点の後に設問の画面が出て、回答の履歴も読めなければ、済んだか分からないと伝え、送り直しを勧めない', async t => {
  const { fake, call, start } = await setUp(t);
  await start('移されて終わる自習');
  fake.routes.unshift(toOpening('reset_status=1'));
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\]/);
  fake.routes.unshift(({ path }) => (path.endsWith('/results') ? { status: 403 } : undefined));
  const shown = attemptOf(await call('webclass_get_attempt'));
  assert.equal(shown.status, 'answering');
  assert.match(shown.message, /済んだかは分からないので、送り直さず/);
});

test('採点の後に移された do_contents.php が別の教材のものなら、開かない', async t => {
  const { fake, call, start } = await setUp(t);
  await start('移されて終わる自習');
  const before = openings(fake.requests).length;
  fake.routes.unshift(toOpening(`set_contents_id=${fakeId('1 回だけの自習')}`));
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\].*別の教材へ移された/);
  assert.equal(openings(fake.requests).length, before);
});

test('採点でない送信の後は、do_contents.php へ移されても開かない', async t => {
  const { fake, call, start } = await setUp(t);
  await start('移されて終わる自習');
  const before = openings(fake.requests).length;
  fake.routes.unshift(altered('next', () => jumpPage(`set_contents_id=${fakeId('移されて終わる自習')}`)));
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'next' })), /^\[OPERATION_UNCERTAIN\].*クエリーの項目: set_contents_id/);
  assert.equal(openings(fake.requests).length, before);
});

test('採点の後の do_contents.php で応答が切れたら、やり直さず、教材を開けなかったとは伝えない', async t => {
  const { fake, call, start } = await setUp(t);
  await start('移されて終わる自習');
  const before = openings(fake.requests).length;
  fake.state.faults.push({ method: 'GET', path: /do_contents/, effect: 'drop' });
  const failed = textOfResult(await call('webclass_finish_attempt'));
  assert.match(failed, /^\[OPERATION_UNCERTAIN\] 送信の結果が分からない: 送った後の画面を開けなかった/);
  assert.doesNotMatch(failed, /教材を開けたか/);
  assert.equal(openings(fake.requests).length, before + 1);
});

test('採点の後に、回答の無い設問の画面が出たら、新しい受験が始まったおそれを伝える', async t => {
  const { fake, call, start, log } = await setUp(t);
  const id = fakeId('移されて終わる自習');
  await start('移されて終わる自習');
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }], move: 'next' });
  fake.routes.unshift(({ method, path, query }, state) => {
    if (method !== 'GET' || !path.endsWith('/do_contents.php') || query.has('reset_status')) return undefined;
    state.attempt.runs.get(id)!.answers.clear();
    return jumpTo(`qstn_frame.php?set_contents_id=${id}&acs_=${acs()}`);
  });
  const shown = attemptOf(await call('webclass_finish_attempt'));
  assert.equal(shown.status, 'answering');
  assert.match(shown.message, /新しい受験が始まったおそれ.*何も送らずに、利用者に伝える/);
  assert.equal((await log()).at(-1), 'webclass_finish_attempt uncertain');
});

/** 採点も中断もせずに、授業のページへ移す。 */
const toCourse =
  (method: string): FakeRoute =>
  request => (request.method === method && ANSWER_PATH.test(request.path) ? redirect(`/webclass/course.php/${ATTEMPT_COURSE_ID}/`) : undefined);

for (const [when, answers] of [
  ['回答を保存した後', [{ question_no: 1, value: '2' }]],
  ['ページを移った後', []],
  ['画面を読み直した後', [{ question_no: 1, value: '2' }]]
] as const) {
  test(`${when}に、授業のページへ移されただけなら、受験中の印を残す`, async t => {
    const { fake, ctx, call, start, opened } = await setUp(t);
    await start('全種類の自習');
    const isReread = when.startsWith('画面');
    if (isReread) fake.state.faults.push({ method: 'POST', path: ANSWER_PATH, effect: 'drop' });
    else fake.routes.unshift(toCourse('POST'));
    let result = await call('webclass_save_answers', { answers, move: 'next' });
    if (isReread) {
      assert.match(textOfResult(result), /^\[OPERATION_UNCERTAIN\]/);
      fake.routes.unshift(toCourse('GET'));
      result = await call('webclass_get_attempt');
    }
    const stopped = attemptOf(result);
    assert.equal(stopped.status, 'stopped');
    assert.match(stopped.message, /受験は開いたままのおそれ.*受験中として扱う.*discard: true/);
    assert.doesNotMatch(stopped.message, /閉じ/);
    assert.deepEqual(stopped.save?.unconfirmed, answers.length > 0 ? [1] : undefined);
    assert.equal(readLeftAttempt(ctx.config.stateDir)?.contentsName, '全種類の自習');

    fake.routes.shift();
    assert.match(textOfResult(await start('全種類の自習')), /^\[ATTEMPT_ACTIVE\]/);
    for (const name of ['webclass_get_attempt', 'webclass_finish_attempt']) assert.match(textOfResult(await call(name)), /^\[OPERATION_UNCERTAIN\]/, name);
    assert.equal(opened(), 1);
    await call('webclass_suspend_attempt', { discard: true });
    assert.deepEqual([ctx.activeAttempt, readLeftAttempt(ctx.config.stateDir)], [null, null]);
  });
}

for (const [what, name, isSent] of [['教材を開いた', '全種類の自習', isOpening], ['「開始」を送った', '時間制限の自習', isStart]] as const) {
  test(`${what}ら授業のページへ移されただけなら、受験中の印を残し、もう一度始めさせない`, async t => {
    const { fake, ctx, call, start, opened, log } = await setUp(t);
    fake.routes.unshift(request => (isSent(request) ? redirect(`/webclass/course.php/${ATTEMPT_COURSE_ID}/`) : undefined));
    assert.match(textOfResult(await start(name)), /^\[OPERATION_UNCERTAIN\].*授業のページへ移された[^]*discard: true/);
    assert.equal((await log()).at(-1), 'webclass_start_attempt uncertain');
    assert.equal(readLeftAttempt(ctx.config.stateDir)?.contentsName, name);
    assert.match(textOfResult(await start(name)), /^\[ATTEMPT_ACTIVE\]/);
    assert.match(textOfResult(await call('webclass_get_attempt')), /^\[OPERATION_UNCERTAIN\]/);
    assert.equal(opened(), 1);
    fake.routes.shift();
    await call('webclass_suspend_attempt', { discard: true });
    assert.equal(attemptOf(await start(name)).status, 'answering');
  });
}

test('回答の保存で確認の画面が出て、読み直したら授業のページへ移されたら、前の確認の画面から終了を送らない', async t => {
  const { fake, ctx, call, start, commands } = await setUp(t);
  await start('確認が挟まる自習');
  fake.routes.unshift((request, state) => {
    if (request.method !== 'POST' || !ANSWER_PATH.test(request.path)) return undefined;
    return attemptRoute({ ...request, fields: request.fields.map(([name, value]) => [name, name === 'sendCmd' ? 'grade' : value]) }, state);
  });
  assert.match(attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }], move: 'next' })).message, /確認の画面/);
  fake.routes[0] = toCourse('GET');
  assert.equal(attemptOf(await call('webclass_get_attempt')).status, 'stopped');
  assert.match(textOfResult(await call('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\]/);
  assert.deepEqual(commands(), ['next']);
  await call('webclass_suspend_attempt', { discard: true });
  assert.equal((await call('webclass_get_course', { course_id: COURSE_ID })).isError, undefined);
  assert.equal(ctx.activeAttempt, null);
});

for (const [name, command] of [['webclass_finish_attempt', 'grade'], ['webclass_suspend_attempt', 'bookmark']] as const) {
  test(`${name}: 応答が切れ、読み直したら授業のページへ移されたら、閉じたとして扱い、ブラウザーで確かめてもらう`, async t => {
    const { fake, ctx, call, start } = await setUp(t);
    await start('全種類の自習');
    fake.state.attempt.cuts.push({ path: ANSWER_PATH, command });
    assert.match(textOfResult(await call(name)), /^\[OPERATION_UNCERTAIN\]/);
    fake.routes.unshift(toCourse('GET'));
    const closed = attemptOf(await call('webclass_get_attempt'));
    assert.equal(closed.status, 'closed');
    assert.match(closed.message, /閉じていた.*ブラウザーで確かめる/);
    assert.equal(ctx.activeAttempt, null);
  });
}

test('送信の後に別の教材の設問が開いたら、続けて送らない', async t => {
  const { fake, call, start, sent, log } = await setUp(t);
  await start('全種類の自習');
  const other = (html: string) =>
    html.replace(/("contents_id"\s*:\s*")[0-9a-f]{32}/g, (_, key: string) => key + fakeId('別の教材')).replace(/contents_name=[^&]*/g, 'contents_name=kakuu');
  fake.routes.unshift(altered('next', other));
  const failed = textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' }));
  assert.match(failed, /^\[OPERATION_UNCERTAIN\].*別の教材[\s\S]*保存されたか分からない[\s\S]*ブラウザー/);
  for (const name of ['webclass_save_answers', 'webclass_finish_attempt', 'webclass_get_attempt']) {
    assert.match(textOfResult(await call(name, name === 'webclass_save_answers' ? { move: 'next' } : {})), /^\[OPERATION_UNCERTAIN\]/, name);
  }
  assert.equal(sent().length, 1);
  assert.equal((await log()).at(-1), 'webclass_save_answers uncertain');
});

test('webclass_finish_attempt: 確認の後にほかのページの回答を変えたら、承諾を取り直す', async t => {
  const { call, start, commands } = await setUp(t, { UNWC_CONFIRM: 'token' });
  const tokenOf = (result: CallToolResult) => /confirmation_token="([^"]+)"/.exec(textOfResult(result))![1];
  await start('しおりの無い自習', { confirmation_token: tokenOf(await start('しおりの無い自習')) });
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '2' }], move: 'next' });
  const token = tokenOf(await call('webclass_finish_attempt'));
  await call('webclass_save_answers', { move: 'previous' });
  await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' });
  assert.match(textOfResult(await call('webclass_finish_attempt', { confirmation_token: token })), /^\[CONFIRMATION_INVALID\]/);
  assert.ok(!commands().includes('grade'));
});

test('再起動の後の最初の受験の道具で、開いたままかもしれない受験を伝える', async t => {
  const { ctx, call, start } = await setUp(t);
  await start('全種類の自習');
  const restart = async () => {
    const next = createContext(ctx.config, ctx.credentials);
    const { client, asked } = await connectClient(t, next, ACCEPT);
    t.after(() => clearTimeout(next.activeAttempt?.running?.keepAliveTimer));
    return { next, asked, use: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) };
  };
  const again = await restart();
  assert.match(textOfResult(await again.use('webclass_get_attempt')), /^\[NO_ATTEMPT\].*「全種類の自習」の受験.*開いたままのおそれ/);
  assert.equal(again.next.activeAttempt, null);
  const started = await again.use('webclass_start_attempt', { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('しおりの無い自習') });
  assert.match(again.asked[0]!, /「全種類の自習」の受験.*開いたままのおそれ/);
  assert.match(attemptOf(started).message, /「全種類の自習」の受験/);

  // 確かめた後は、discard で知らせを消せる。
  const third = await restart();
  assert.equal(attemptOf(await third.use('webclass_suspend_attempt', { discard: true })).status, 'closed');
  assert.doesNotMatch(textOfResult(await third.use('webclass_get_attempt')), /おそれ/);
  assert.equal((await restart()).next.leftAttempt, null);
  // 終えた受験は残らない。
  await call('webclass_finish_attempt');
  assert.equal((await restart()).next.leftAttempt, null);
});

test('webclass_start_attempt: 設問を読み終わる前にプロセスが終わっても、始めた受験が分かる', async t => {
  for (const [name, times] of [['全種類の自習', 2], ['時間制限の自習', 4]] as const) {
    const { fake, ctx, start } = await setUp(t);
    const left: (string | undefined)[] = [];
    fake.routes.unshift(request => {
      if (isStart(request) || /do_contents|dqstn_question/.test(request.path)) left.push(readLeftAttempt(ctx.config.stateDir)?.contentsName);
      return undefined;
    });
    await start(name);
    assert.deepEqual(left, Array(times).fill(name));
  }
});

/** 「全種類の自習」を始めたままプロセスが終わり、起動し直した形。 */
async function setUpLeft(t: TestContext) {
  const world = await createWorld(t);
  const { stateDir } = world.ctx.config;
  world.ctx.activeAttempt = { courseId: ATTEMPT_COURSE_ID, contentsId: fakeId('全種類の自習'), contentsName: '全種類の自習' };
  const before = readLeftAttempt(stateDir)!;
  // 書き戻すときに、時刻を書き換えないことも確かめる。
  before.startedAt = '2026-04-01T09:00:00+09:00';
  await writeFile(join(stateDir, 'attempt.json'), JSON.stringify(before));
  const ctx = createContext(world.ctx.config, world.ctx.credentials);
  t.after(() => clearTimeout(ctx.activeAttempt?.running?.keepAliveTimer));
  const { client } = await connectClient(t, ctx, ACCEPT);
  const use = (name: string, args: Record<string, unknown> = {}, options = {}) => client.callTool({ name, arguments: args }, options);
  const start = (name: string, more: Record<string, unknown> = {}, options = {}) =>
    use('webclass_start_attempt', { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId(name), ...more }, options);
  return { fake: world.fake, ctx, before, use, start, saved: () => readLeftAttempt(stateDir) };
}

test('前のプロセスの受験を確かめるまでは、始められなくても、ほかの教材を終えても、次の起動で伝えられる', async t => {
  const { fake, ctx, before, use, start, saved } = await setUpLeft(t);
  assert.match(textOfResult(await start('パスワードの自習', { password: 'wrong' })), /^\[NOT_AVAILABLE\] 始められなかった/);
  assert.deepEqual([ctx.activeAttempt, saved()], [null, before]);

  // 教材を開く前に止まった形。
  const cancel = new AbortController();
  const abort: FakeRoute = ({ method, path }) => {
    if (method === 'GET' && path.endsWith('show_info.php')) cancel.abort();
    return undefined;
  };
  fake.routes.unshift(abort);
  const opened = () => fake.requests.filter(isOpening).length;
  const times = opened();
  await assert.rejects(start('しおりの無い自習', {}, { signal: cancel.signal }));
  await ctx.exclusive(async () => undefined);
  assert.deepEqual([opened(), ctx.activeAttempt, saved()], [times, null, before]);
  fake.routes.splice(fake.routes.indexOf(abort), 1);

  assert.match(attemptOf(await start('しおりの無い自習')).message, /「全種類の自習」の受験/);
  assert.equal(attemptOf(await use('webclass_finish_attempt')).status, 'closed');
  assert.deepEqual(saved(), before);
  assert.match(textOfResult(await use('webclass_get_attempt')), /^\[NO_ATTEMPT\].*「全種類の自習」の受験/);

  dataOf(await use('webclass_suspend_attempt', { discard: true }));
  assert.deepEqual([ctx.leftAttempt, saved()], [null, null]);
});

test('前のプロセスの受験と同じ教材を開き直すか、確かめて印を外したら、知らせを残さない', async t => {
  const reopened = await setUpLeft(t);
  await reopened.start('全種類の自習');
  assert.equal(attemptOf(await reopened.use('webclass_finish_attempt')).status, 'closed');
  assert.deepEqual([reopened.ctx.leftAttempt, reopened.saved()], [null, null]);

  const checked = await setUpLeft(t);
  checked.fake.state.faults.push({ method: 'GET', path: /do_contents/, effect: 'drop' });
  assert.match(textOfResult(await checked.start('全種類の自習')), /^\[OPERATION_UNCERTAIN\]/);
  await checked.use('webclass_suspend_attempt', { discard: true });
  assert.deepEqual([checked.ctx.leftAttempt, checked.saved()], [null, null]);

  // 開き直した後、設問を読む前に終わっていた形。
  const ended = await setUpLeft(t);
  ended.fake.state.faults.push({ path: /dqstn_button/, effect: 'drop', times: 3 });
  assert.match(textOfResult(await ended.start('全種類の自習')), /^\[OPERATION_UNCERTAIN\]/);
  ended.fake.routes.unshift(({ path }) => (ANSWER_PATH.test(path) ? html(messagePage('succeeded', '登録は完了しました')) : undefined));
  assert.equal(attemptOf(await ended.use('webclass_get_attempt')).status, 'closed');
  assert.deepEqual([ended.ctx.leftAttempt, ended.saved()], [null, null]);
});

test('別の教材の印を外しただけなら、前のプロセスの受験の知らせが残っていることを伝える', async t => {
  const { ctx, before, use, start, saved } = await setUpLeft(t);
  await start('しおりの無い自習');
  assert.match(attemptOf(await use('webclass_suspend_attempt', { discard: true })).message, /印を外した.*「全種類の自習」の受験/);
  assert.deepEqual([ctx.activeAttempt, saved()], [null, before]);
});

test('前のプロセスの受験を、同じフォルダーを使う別のプロセスで確かめたら、知らせがよみがえらない', async t => {
  const { ctx, use, start, saved } = await setUpLeft(t);
  const { client } = await connectClient(t, createContext(ctx.config, ctx.credentials), ACCEPT);
  dataOf(await client.callTool({ name: 'webclass_suspend_attempt', arguments: { discard: true } }));
  await start('しおりの無い自習');
  assert.equal(attemptOf(await use('webclass_finish_attempt')).status, 'closed');
  assert.deepEqual([ctx.leftAttempt, saved()], [null, null]);
});

test('前のプロセスの受験が、別の教材の受験中に別のプロセスで終わったら、知らせがよみがえらない', async t => {
  const { ctx, use, start, saved } = await setUpLeft(t);
  await start('しおりの無い自習');
  // 前のプロセスがまだ動いていて、自分の受験を終えた形。
  await rm(join(ctx.config.stateDir, 'attempt.json'));
  assert.equal(attemptOf(await use('webclass_finish_attempt')).status, 'closed');
  assert.deepEqual([ctx.leftAttempt, saved()], [null, null]);
});

test('教材を開いた後は、開けなかったときも、覚えた授業ページの古い利用回数を返さない', async t => {
  const { fake, call, start } = await setUp(t);
  assert.equal(attemptOf(await start('1 回だけの自習')).status, 'answering');
  await call('webclass_suspend_attempt');
  const info = dataOf(await call('webclass_get_content_info', { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('1 回だけの自習') }));
  assert.equal(info['exec_count'], 1);

  // 開始は断られたが、回数は使われた形。
  const content = fake.state.courses.flatMap(({ folders }) => folders.flatMap(({ contents }) => contents)).find(({ name }) => name === 'パスワードの自習')!;
  fake.routes.unshift(request => {
    if (request.method === 'POST' && request.path.endsWith('show_info.php')) content.execCount = 1;
    return undefined;
  });
  assert.match(textOfResult(await start('パスワードの自習', { password: 'wrong' })), /^\[NOT_AVAILABLE\][\s\S]*refresh: true/);
  const after = dataOf(await call('webclass_get_content_info', { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId('パスワードの自習') }));
  assert.equal(after['exec_count'], 1);
});

test('webclass_get_attempt: レポートを提出済みかを、名前が無くても伝える', async t => {
  const { ctx, call, start } = await setUp(t);
  const reportOf = (attempt: Attempt) => (fieldsOf(attempt)[0] as unknown as { report: { is_submitted: boolean; submitted: string | null } }).report;
  const { is_submitted, submitted } = reportOf(attemptOf(await start('フォームのレポート')));
  assert.deepEqual([is_submitted, submitted], [false, null]);
  ctx.activeAttempt!.running!.screen!.answer.fields[0]!.report!.submitted = '';
  assert.equal(reportOf(attemptOf(await call('webclass_get_attempt'))).is_submitted, true);
});

test('webclass_save_answers: 値や移動先の形が違えば、渡し方を伝える', async t => {
  const { call } = await setUp(t);
  assert.match(textOfResult(await call('webclass_save_answers', { answers: [{ question_no: 1, value: [3, 1] }] })), /数も文字列にする/);
  assert.match(textOfResult(await call('webclass_save_answers', { move: 'up' })), /stay、next、previous/);
});

test('道具の説明: 受験中の印を外してよい場合と、添付の画像も保存することを伝える', async t => {
  const { ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const { tools } = await client.listTools();
  const descriptionOf = (name: string) => tools.find(tool => tool.name === name)!.description!;
  assert.match(descriptionOf('webclass_suspend_attempt'), /回数に残りがあり、今は提出しないとき/);
  assert.match(descriptionOf('webclass_view_question_media'), /添付のファイル \(画像でも\) と、大きすぎる画像は、PC にファイルとして保存/);
});

test('webclass_view_question_media: PC にファイルを作るので、読むだけの道具と名乗らない', async t => {
  const { ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const { tools } = await client.listTools();
  assert.equal(tools.find(({ name }) => name === 'webclass_view_question_media')!.annotations!.readOnlyHint, false);
});
