import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/client';

import { LEAK_PATTERN } from './fake-webclass/attempt/quizzes.ts';
import { ATTEMPT_COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { isOpening, isStart } from './fake-webclass/http.ts';
import { attemptRoute } from './fake-webclass/routes/attempt.ts';
import { ACCEPT, connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

/** レポートの設問と添付を webclass_start_attempt で読み、開いたまま webclass_submit_report で出す流れ。 */
const REPORT = '添付のあるレポート';

interface Started {
  message: string;
  screen: {
    questions: { question_no: number | null; media: { index: number; type: string; name: string }[] }[];
    answer_fields: { question_no: number; kind: string }[];
    can: Record<string, unknown>;
  };
}

async function setUp(t: TestContext) {
  const { ctx, fake, directory } = await createWorld(t);
  const { client, asked } = await connectClient(t, ctx, ACCEPT);
  t.after(() => clearTimeout(ctx.activeAttempt?.running?.keepAliveTimer));
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> => {
    const result = await client.callTool({ name, arguments: args });
    assert.doesNotMatch(JSON.stringify(result), LEAK_PATTERN);
    assert.doesNotMatch(JSON.stringify(result), /acs_/);
    return result;
  };
  const target = { course_id: ATTEMPT_COURSE_ID, contents_id: fakeId(REPORT) };
  const file = async (name: string, body = '%PDF-1.7 架空の答案') => {
    const path = join(directory, name);
    await writeFile(path, body);
    return path;
  };
  const start = () => call('webclass_start_attempt', target);
  const submit = async (name: string, more = {}) => call('webclass_submit_report', { ...target, files: [{ path: await file(name) }], ...more });
  /** 教材を開いた数、「開始」の数、回答の送信の数。 */
  const counts = () => [
    fake.requests.filter(isOpening).length,
    fake.requests.filter(isStart).length,
    fake.requests.filter(({ method, path }) => method === 'POST' && path.includes('dqstn_answer')).length
  ];
  return { ctx, fake, asked, call, start, submit, counts };
}

test('レポートの設問と添付を読み、開いたまま提出する', async t => {
  const { ctx, fake, asked, call, start, submit, counts } = await setUp(t);
  const started = await start();
  const { screen } = dataOf<Started>(started);
  assert.match(textOfResult(started), /ファイルを提出する問がある。提出するなら、このまま webclass_submit_report を呼ぶ/);
  assert.deepEqual(screen.questions[0]!.media, [
    { index: 1, type: 'pdf', name: '解答用紙.pdf' },
    { index: 2, type: 'file', name: '書き方.docx' }
  ]);

  const saved = dataOf<{ saved_path: string; name: string }>(await call('webclass_view_question_media', { question_no: 1 }));
  assert.equal(saved.name, '解答用紙.pdf');
  assert.equal((await readFile(saved.saved_path)).toString(), '%PDF-1.7 架空の解答用紙');

  // 空のまま送る操作は断り、続け方を伝える。
  const move = await call('webclass_save_answers', { move: 'next' });
  assert.equal(move.isError, true);
  assert.match(textOfResult(move), /このまま webclass_submit_report を呼ぶ/);
  assert.deepEqual(counts(), [1, 1, 0]);

  const data = dataOf<{ verified: boolean; finish_confirmed: boolean }>(await submit('答案.pdf'));
  assert.deepEqual([data.verified, data.finish_confirmed], [true, true]);
  assert.match(asked.at(-1)!, /教材は開いてある/);
  // 開き直さない。送ったのは、ファイルと終了だけ。
  assert.deepEqual(counts(), [1, 1, 2]);
  assert.deepEqual(fake.state.attempt.submissions.map(({ file }) => file?.fileName), ['答案.pdf']);
  assert.equal(ctx.activeAttempt, null);
});

test('画面の文にしか無い形式の制限で断り、直せば開き直さずに出せる', async t => {
  const { fake, start, submit, counts } = await setUp(t);
  dataOf(await start());
  const refused = await submit('答案.txt');
  assert.equal(refused.isError, true);
  assert.match(textOfResult(refused), /受け付ける形式は PDF なので、答案\.txt は提出できない/);
  assert.deepEqual(counts(), [1, 1, 0]);
  assert.equal(dataOf<{ verified: boolean }>(await submit('答案.pdf')).verified, true);
  assert.deepEqual([counts(), fake.state.attempt.submissions.length], [[1, 1, 2], 1]);
});

test('読むだけで終えるときは、何も送らずに印を外し、後で開き直して出せる', async t => {
  const { ctx, fake, call, start, submit, counts } = await setUp(t);
  dataOf(await start());
  // しおりの無い教材なので、中断はできない。
  assert.equal((await call('webclass_suspend_attempt')).isError, true);
  dataOf(await call('webclass_suspend_attempt', { discard: true }));
  assert.equal(ctx.activeAttempt, null);
  assert.deepEqual([counts(), fake.state.attempt.finished.length], [[1, 1, 0], 0]);

  assert.equal(dataOf<{ verified: boolean }>(await submit('答案.pdf')).verified, true);
  assert.deepEqual([counts(), fake.state.attempt.submissions.length], [[2, 2, 2], 1]);
});

test('形式の制限を読み取れなければ、形式を変えさせず、ブラウザーでの提出を案内する', async t => {
  const { fake, start, submit, counts } = await setUp(t);
  fake.routes.unshift((request, state) => {
    if (request.method !== 'GET' || !request.path.includes('dqstn_answer')) return undefined;
    const reply = attemptRoute(request, state);
    return reply && { ...reply, body: String(reply.body).replace(/(のみ受け付けます -> )<b>PDF<\/b>/, '$1<b>PDF</b> (架空の条件)') };
  });
  dataOf(await start());
  const text = textOfResult(await submit('答案.pdf'));
  assert.match(text, /^\[VALIDATION\] 問 1 の形式の制限を読み取れない.*画面の文は「.*のみ受け付けます -> PDF \(架空の条件\)」[^]*ブラウザーで確かめて提出する/);
  assert.doesNotMatch(text, /形式を変えた/);
  assert.deepEqual(counts(), [1, 1, 0]);
});
