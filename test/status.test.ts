import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createContext } from '../src/context.ts';
import { COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { pageJump } from './fake-webclass/http.ts';
import { messageRoute } from './fake-webclass/routes/messages.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

test('webclass_get_status: 認証情報の出どころ、ログイン、未読の数を返し、値を出さない', async t => {
  const { fake, ctx } = await createWorld(t);
  fake.routes.splice(1, 0, messageRoute);
  const { client } = await connectClient(t, ctx);
  const result = await client.callTool({ name: 'webclass_get_status', arguments: {} });
  assert.deepEqual(dataOf(result), {
    credentials: { found: true, source: 'env' },
    logged_in: true,
    problem: null,
    unread_messages: 1,
    unread_announcements: 2,
    active_attempt: null,
    left_attempt_note: null
  });
  assert.ok(!textOfResult(result).includes(fake.state.username) && !textOfResult(result).includes(fake.state.password));
});

test('webclass_get_status: 認証情報が無い、または拒まれたら、理由を返す', async t => {
  const none = await createWorld(t, { UNWC_USERNAME: '', UNWC_PASSWORD: '' });
  const status = async (ctx: typeof none.ctx) => dataOf(await (await connectClient(t, ctx)).client.callTool({ name: 'webclass_get_status', arguments: {} }));
  const missing = await status(none.ctx);
  assert.deepEqual([missing['credentials'], missing['logged_in']], [{ found: false, source: null }, false]);
  assert.match(String(missing['problem']), /^\[NO_CREDENTIALS\].*setup/);
  assert.equal(none.fake.requests.length, 0);

  const wrong = await createWorld(t, { UNWC_PASSWORD: 'wrong' });
  const rejected = await status(wrong.ctx);
  assert.deepEqual([rejected['credentials'], rejected['logged_in']], [{ found: true, source: 'env' }, false]);
  assert.match(String(rejected['problem']), /^\[AUTH_FAILED\]/);
  assert.equal(rejected['unread_messages'], null);
  // 同じ認証情報では試し直さない。
  const sent = wrong.fake.requests.length;
  await status(wrong.ctx);
  assert.equal(wrong.fake.requests.length, sent);
});

test('webclass_get_status: 未読の数を読めなければ、理由を返し、ログイン中と言い切らない', async t => {
  const { fake, ctx } = await createWorld(t);
  fake.routes.splice(1, 0, messageRoute);
  const { client } = await connectClient(t, ctx);
  const status = async () => dataOf(await client.callTool({ name: 'webclass_get_status', arguments: {} }));
  await status();
  fake.state.faults.push({ method: 'POST', path: /information\.php/, effect: 500 });
  const partly = await status();
  assert.deepEqual([partly['logged_in'], partly['unread_messages'], partly['unread_announcements']], [true, 1, null]);
  assert.match(String(partly['problem']), /未読の数を読めなかった/);
  fake.state.faults.push({ method: 'POST', path: /api\/count/, effect: 'drop', times: 2 });
  const offline = await status();
  assert.deepEqual([offline['logged_in'], offline['unread_messages']], [null, null]);
  assert.match(String(offline['problem']), /未読の数を読めなかった/);

  fake.routes.unshift(({ path }) => (path.endsWith('/api/count') ? pageJump() : undefined));
  const lost = await status();
  assert.equal(lost['logged_in'], false);
  assert.match(String(lost['problem']), /ログインが保たれなかった/);
});

test('webclass_get_status: 受験中は WebClass へ何も送らない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  ctx.activeAttempt = { courseId: COURSE_ID, contentsId: fakeId('中間試験'), contentsName: '中間試験' };
  assert.deepEqual(dataOf(await client.callTool({ name: 'webclass_get_status', arguments: {} })), {
    credentials: { found: true, source: 'env' },
    logged_in: null,
    problem: null,
    unread_messages: null,
    unread_announcements: null,
    active_attempt: { course_id: COURSE_ID, contents_id: fakeId('中間試験'), name: '中間試験' },
    left_attempt_note: null
  });
  assert.equal(fake.requests.length, 0);
});

test('webclass_get_status: 起動し直す前に開いたままかもしれない受験を伝え、確かめた後は消える', async t => {
  const { ctx } = await createWorld(t);
  ctx.activeAttempt = { courseId: COURSE_ID, contentsId: fakeId('中間試験'), contentsName: '中間試験' };
  const { client } = await connectClient(t, createContext(ctx.config, ctx.credentials));
  const status = async () => dataOf(await client.callTool({ name: 'webclass_get_status', arguments: {} }));
  const left = await status();
  assert.equal(left['active_attempt'], null);
  assert.match(String(left['left_attempt_note']), /「中間試験」の受験.*開いたままのおそれ/);
  dataOf(await client.callTool({ name: 'webclass_suspend_attempt', arguments: { discard: true } }));
  assert.equal((await status())['left_attempt_note'], null);
});
