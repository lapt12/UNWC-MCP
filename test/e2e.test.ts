import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { createServer } from '../src/server.ts';
import { LEAK_PATTERN } from './fake-webclass/attempt/quizzes.ts';
import { ATTEMPT_COURSE_ID, COURSE_ID, fakeId, OTHER_COURSE_ID } from './fake-webclass/data.ts';
import type { FakeRequest } from './fake-webclass/http.ts';
import { field } from './fake-webclass/http.ts';
import { findFakeContent } from './fake-webclass/state.ts';
import { ACCEPT, createWorld, dataOf, textOfResult } from './helpers.ts';
import type { ElicitAnswer, World } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const PDF = '%PDF-1.7 架空のレポートの中身';

type Args = Record<string, unknown>;

interface Route {
  /** memory のほかは、node src/cli.ts を stdio でつなぐ。modern は 2026-07-28 の版でつなぐ。 */
  via: 'memory' | 'legacy' | 'modern';
  confirm: 'elicitation' | 'token';
}

interface Journey extends World {
  t: TestContext;
  /** 確認の画面での答え。初めは承諾。 */
  reply: { answer: ElicitAnswer | (() => ElicitAnswer) };
  /** 見せた確認の文。 */
  asked: string[];
  /** 道具を 1 回呼び、送った要求と結果をいつも検査する。 */
  call(name: string, args?: Args): Promise<CallToolResult>;
  /** 確認のある道具を、利用者が承諾する流れで呼ぶ。トークンの方式では 2 回呼ぶ。 */
  approve(name: string, args?: Args): Promise<CallToolResult>;
  /** 道具を呼び、誤りの文を返す。成功したら落ちる。 */
  refused(name: string, args?: Args): Promise<string>;
  file(name: string, body?: string): Promise<string>;
  /** 承諾の要る要求のうち、届いたもの。 */
  writes(): FakeRequest[];
}

/** このファイルのどこかで成功した道具。最後の試験で、全部そろったかを確かめる。 */
const succeeded = new Set<string>();

const tokenOf = (result: CallToolResult): string => {
  const token = /confirmation_token="([^"]+)"/.exec(textOfResult(result))?.[1];
  assert.ok(token, `トークンが無い: ${textOfResult(result)}`);
  return token;
};

/** 資料と掲示板を開く道具。利用回数が増えるだけなので、確認は無い。 */
const OPENS_MATERIAL = ['webclass_read_material', 'webclass_list_board_threads', 'webclass_read_board_thread'];
/** webclass_start_attempt の承諾の続きとして送る道具。 */
const CONTINUES_ATTEMPT = ['webclass_save_answers', 'webclass_suspend_attempt'];

/** 利用者の承諾が要る要求か。 */
function isWrite({ method, path, query }: FakeRequest, tool: string, state: World['fake']['state']): boolean {
  if (/\/(?:do_contents|show_info)\.php$/.test(path)) {
    const kind = findFakeContent(state, query.get('set_contents_id'))?.kind;
    if (OPENS_MATERIAL.includes(tool) && (kind === '資料' || kind === '掲示板')) return false;
    return method === 'POST' || path.endsWith('/do_contents.php');
  }
  if (path.endsWith('/exec')) return true;
  return method === 'POST' && !/\/(?:login\.php|mbl\.php\/messages\/api\/count|information\.php\/api\/count)$/.test(path);
}

/** 同じ書き込みかを比べる値。開くたびに変わるトークンは除く。 */
const signature = ({ method, path, query, fields }: FakeRequest): string =>
  JSON.stringify([
    method,
    path,
    [...query].filter(([name]) => name !== 'acs_' && name !== 'rnd'),
    fields.map(([name, value]) => [name, typeof value === 'string' ? value : [value.fileName, value.data.toString('base64')]])
  ]);

function assertNoLeak(text: string, { state }: World['fake'], where: string): void {
  assert.doesNotMatch(text, LEAK_PATTERN, where);
  assert.doesNotMatch(text, /acs_|WBT_Session|TS0123abcd/i, where);
  const secrets = [...state.sessions.keys(), state.password, state.username, '架空 学生', '架空　学生'];
  for (const secret of secrets) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${where} に出てはいけない値がある: ${secret}`);
}

/** 差出人は、メッセージの一覧で返すと決めた項目。受け取りの知らせは、自分が差出人になる。 */
function withoutSenders(name: string, result: CallToolResult): unknown {
  if (name !== 'webclass_list_messages' || result.isError) return result;
  const data = result.structuredContent as { messages: Args[] };
  return { ...data, messages: data.messages.map(message => ({ ...message, from: null, from_id: null })) };
}

async function open(t: TestContext, { via, confirm }: Route): Promise<{ journey: Journey; verify: () => Promise<void> }> {
  const world = await createWorld(t);
  const { fake, ctx, directory, env } = world;
  const reply: Journey['reply'] = { answer: ACCEPT };
  const asked: string[] = [];
  let approvedAt: number | undefined;
  let approvals = 0;
  const approved = () => {
    approvedAt = fake.requests.length;
    approvals++;
  };
  const client = new Client(
    { name: 'test', version: '0' },
    { ...(confirm === 'elicitation' && { capabilities: { elicitation: { form: {} } } }), ...(via === 'modern' && { versionNegotiation: { mode: 'auto' } }) }
  );
  if (confirm === 'elicitation') {
    client.setRequestHandler('elicitation/create', async request => {
      asked.push(request.params.message);
      assertNoLeak(request.params.message, fake, '確認の文');
      const answer = typeof reply.answer === 'function' ? reply.answer() : reply.answer;
      if (answer.action === 'accept' && answer.content?.['confirm'] === true) approved();
      return answer;
    });
  }
  let stderr = '';
  if (via === 'memory') {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(ctx).connect(serverSide);
    await client.connect(clientSide);
  } else {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI], env, stderr: 'pipe' });
    transport.stderr?.on('data', chunk => (stderr += String(chunk)));
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), via);
  }
  t.after(() => client.close());

  let checked = 0;
  const writes: FakeRequest[] = [];
  const seen = new Set<string>();
  const call = async (name: string, args: Args = {}): Promise<CallToolResult> => {
    assert.equal(fake.requests.length, checked, '道具を呼んでいない間に要求が届いた');
    approvedAt = undefined;
    if (args['confirmation_token'] !== undefined) approved();
    const result = await client.callTool({ name, arguments: args });
    const text = textOfResult(result);
    if (text.startsWith('[CONFIRMATION_INVALID]')) approvedAt = undefined;
    assertNoLeak(JSON.stringify(withoutSenders(name, result)), fake, `${name} の結果`);
    if (!result.isError) {
      assert.deepEqual(JSON.parse(text), result.structuredContent);
      succeeded.add(name);
    }

    const from = checked;
    checked = fake.requests.length;
    for (const [index, request] of fake.requests.slice(from).entries()) {
      if (!isWrite(request, name, fake.state)) continue;
      const what = `${name}: ${request.method} ${request.path}`;
      const allowed: boolean = CONTINUES_ATTEMPT.includes(name) ? approvals > 0 : approvedAt !== undefined && from + index >= approvedAt;
      assert.ok(allowed, `承諾の前に届いた: ${what}`);
      // 利用者が改めて承諾したやり直しは、別の書き込みとみなす。
      const key = `${approvals} ${signature(request)}`;
      assert.ok(!seen.has(key), `同じ書き込みが 2 回届いた: ${what}`);
      seen.add(key);
      writes.push(request);
    }
    return result;
  };

  const verify = async () => {
    assert.equal(fake.requests.length, checked, '道具を呼んでいない間に要求が届いた');
    assert.deepEqual(fake.requests.filter(({ path }) => /logout/.test(path)).map(({ path }) => path), []);
    assert.deepEqual(fake.state.attempt.rejected, []);
    assertNoLeak(await readFile(join(directory, 'state', 'operations.jsonl'), 'utf8').catch(() => ''), fake, '操作の記録');
    assertNoLeak(stderr, fake, '標準エラー');
  };
  const journey: Journey = {
    ...world,
    t,
    reply,
    asked,
    call,
    approve: async (name, args = {}) => {
      const first = await call(name, args);
      if (confirm === 'elicitation') return first;
      assert.match(textOfResult(first), /^\[CONFIRMATION_REQUIRED\] まだ実行していない/);
      asked.push(textOfResult(first));
      return call(name, { ...args, confirmation_token: tokenOf(first) });
    },
    refused: async (name, args = {}) => {
      const result = await call(name, args);
      assert.equal(result.isError, true, `${name} が成功した`);
      return textOfResult(result);
    },
    file: async (name, body = PDF) => {
      const path = join(directory, name);
      await writeFile(path, body);
      return path;
    },
    writes: () => writes
  };
  return { journey, verify };
}

const MEMORY: Route = { via: 'memory', confirm: 'elicitation' };
const MEMORY_TOKEN: Route = { via: 'memory', confirm: 'token' };

function journey(name: string, route: Route, run: (journey: Journey) => Promise<void>): void {
  test(`${name} (${route.via}、${route.confirm})`, async t => {
    const { journey, verify } = await open(t, route);
    await run(journey);
    await verify();
  });
}

interface AssignmentList {
  assignments: { course_id: string; contents_id: string; name: string; status: string }[];
  done_count: number;
  problems: unknown[];
}

interface SubmissionList {
  submissions: { contents_id: string; files: { name: string; ref: string }[]; text: string | null }[];
}

interface Attempt {
  status: string;
  message: string;
  score?: string | null;
  save?: { saved: number[]; unconfirmed: number[] };
  screen?: {
    page: number;
    total_pages: number | null;
    pages: { answered: boolean | null }[];
    can: { next: boolean };
    questions: { media: { type: string }[]; answer_fields: { question_no: number; kind: string; saved: unknown }[] }[];
  };
}

const attemptOf = (result: CallToolResult): Attempt => dataOf<Attempt & Args>(result);
const contentsOf = (name: string, course = ATTEMPT_COURSE_ID) => ({ course_id: course, contents_id: fakeId(name) });
/** 回答とファイルの送信を、届いた順に並べたもの。 */
const sentCommands = (writes: FakeRequest[]) =>
  writes
    .filter(({ path }) => /dqstn_answer|questions\/api/.test(path))
    .map(request => (request.path.includes('questions/api') ? 'upload' : field(request, 'sendCmd')));

// --- レポート ---

const REPORTS = [
  { way: '経路 A', name: '第1回 レポート', course: COURSE_ID, commands: ['sendReport', 'grade'] },
  { way: '経路 B', name: '非同期のレポート', course: ATTEMPT_COURSE_ID, commands: ['upload', 'grade'] }
];
const REPORT_ROUTES: Route[][] = [
  [{ via: 'legacy', confirm: 'elicitation' }, MEMORY_TOKEN],
  [MEMORY, { via: 'modern', confirm: 'token' }]
];

for (const [index, { way, name, course, commands }] of REPORTS.entries()) {
  for (const route of REPORT_ROUTES[index]!) {
    journey(`レポート: 探して、条件を読み、提出し、提出済みになったことを確かめる (${way})`, route, async ({ fake, call, approve, asked, file, writes }) => {
      const find = (list: AssignmentList) => list.assignments.find(assignment => assignment.name === name);
      const before = dataOf<AssignmentList & Args>(await call('webclass_list_assignments'));
      assert.deepEqual(before.problems, []);
      const target = find(before);
      assert.deepEqual([target?.course_id, target?.contents_id, target?.status], [course, fakeId(name), 'none']);
      const ids = { course_id: target!.course_id, contents_id: target!.contents_id };

      const info = dataOf(await call('webclass_get_content_info', ids));
      assert.deepEqual([info['kind'], info['startable'], info['exec_count']], ['レポート', true, 0]);
      const submissions = async () => {
        const list = dataOf<SubmissionList & Args>(await call('webclass_list_submissions', { course_id: course }));
        return list.submissions.filter(({ contents_id }) => contents_id === ids.contents_id);
      };
      assert.deepEqual(await submissions(), []);

      const submitted = dataOf(await approve('webclass_submit_report', { ...ids, files: [{ path: await file('架空のレポート.pdf') }] }));
      assert.equal(submitted['verified'], true);
      assert.equal(asked.length, 1);
      for (const part of [name, '架空のレポート.pdf', '取り消せない']) assert.ok(asked[0]!.includes(part), part);
      assert.deepEqual(sentCommands(writes()), commands);
      assert.deepEqual(fake.state.attempt.submissions.map(({ contentsId, file: sent }) => [contentsId, sent?.data.toString()]), [[ids.contents_id, PDF]]);
      assert.deepEqual(fake.state.attempt.finished.map(({ contentsId, by }) => [contentsId, by]), [[ids.contents_id, 'grade']]);

      const [row] = await submissions();
      assert.deepEqual(row?.files.map(entry => entry.name), ['架空のレポート.pdf']);
      const saved = dataOf(await call('webclass_download_file', { url: row!.files[0]!.ref }));
      assert.equal(await readFile(saved['path'] as string, 'utf8'), PDF);

      // 済んだものは既定の一覧から消え、include_done で submitted になる。
      const after = dataOf<AssignmentList & Args>(await call('webclass_list_assignments'));
      assert.deepEqual([find(after), after.done_count], [undefined, before.done_count + 1]);
      assert.equal(find(dataOf<AssignmentList & Args>(await call('webclass_list_assignments', { course_id: course, include_done: true })))?.status, 'submitted');
    });
  }
}

// --- 自習 ---

for (const route of [{ via: 'legacy', confirm: 'token' }, { via: 'modern', confirm: 'elicitation' }] satisfies Route[]) {
  journey('自習: 開始し、全種類の問に答え、見直して、採点し、履歴に残る', route, async ({ fake, call, approve, asked, writes }) => {
    const ids = contentsOf('全種類の自習');
    let attempt = attemptOf(await approve('webclass_start_attempt', ids));
    assert.deepEqual([attempt.status, attempt.screen!.page, attempt.screen!.total_pages], ['answering', 1, 7]);

    const answers: [kind: string, value: unknown][] = [
      ['single', '2'],
      ['multiple', ['1', '3']],
      ['ordering', ['2', '3', '1']],
      ['matching', ['1', '2']],
      ['dropdown', ['1', '2']],
      ['words', ['this', 'that']],
      ['text', '架空の星は青い。']
    ];
    for (const [index, [kind, value]] of answers.entries()) {
      const no = index + 1;
      const current = attemptOf(await call('webclass_get_attempt'));
      assert.deepEqual([current.screen!.page, current.screen!.questions[0]!.answer_fields.map(answer => [answer.question_no, answer.kind, answer.saved])], [no, [[no, kind, null]]]);
      if (kind === 'multiple') {
        assert.equal(current.screen!.questions[0]!.media[0]!.type, 'image');
        const image = await call('webclass_view_question_media', { question_no: no });
        assert.equal(dataOf(image)['content_type'], 'image/png');
        assert.equal(image.content.filter(block => block.type === 'image').length, 1);
      }
      attempt = attemptOf(await call('webclass_save_answers', { answers: [{ question_no: no, value }], move: attempt.screen!.can.next ? 'next' : 'stay' }));
      assert.deepEqual([attempt.save!.saved, attempt.save!.unconfirmed], [[no], []], kind);
    }
    assert.ok(attempt.screen!.pages.every(({ answered }) => answered === true));

    // 見直して直す。順位で届き、行番号で戻る。
    attempt = attemptOf(await call('webclass_save_answers', { move: 3 }));
    assert.deepEqual(attempt.screen!.questions[0]!.answer_fields[0]!.saved, ['2', '3', '1']);
    attempt = attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 3, value: ['3', '1', '2'] }], move: 'previous' }));
    assert.deepEqual([attempt.screen!.page, attempt.screen!.questions[0]!.answer_fields[0]!.saved], [2, ['1', '3']]);

    const finished = attemptOf(await approve('webclass_finish_attempt'));
    assert.equal(finished.status, 'closed');
    assert.match(finished.score!, /^\d+\/\d+$/);
    assert.match(asked.at(-1)!, /全種類の自習[^]*未回答の問題は無い/);
    assert.deepEqual(sentCommands(writes()), ['next', 'next', 'next', 'next', 'next', 'next', 'checkText', '3', 'pre', 'grade']);
    const stored = fake.state.attempt.runs.get(ids.contents_id)!.answers;
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(no => stored.get(no)), [['2'], ['1', '3'], ['2', '3', '1'], ['1', '2'], ['1', '2'], ['this', 'that'], ['架空の星は青い。']]);

    const info = dataOf<{ results: { score: string }[] }>(await call('webclass_get_content_info', ids));
    assert.deepEqual(info.results.map(({ score }) => score), [finished.score!.split('/')[0]]);
    const { contents } = dataOf<{ contents: { contents_id: string; exec_count: number }[] }>(await call('webclass_get_course', { course_id: ids.course_id, refresh: true }));
    assert.equal(contents.find(({ contents_id }) => contents_id === ids.contents_id)?.exec_count, 1);
    assert.match(await call('webclass_get_attempt').then(textOfResult), /^\[NO_ATTEMPT\]/);
  });
}

journey('自習: 中断すると、ほかの道具を使った後に続きから始められる', MEMORY_TOKEN, async ({ fake, call, approve }) => {
  const ids = contentsOf('全種類の自習');
  await approve('webclass_start_attempt', ids).then(dataOf);
  dataOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '3' }], move: 'next' }));
  assert.equal(attemptOf(await call('webclass_suspend_attempt')).status, 'closed');
  dataOf(await call('webclass_get_course', { course_id: COURSE_ID }));

  const again = attemptOf(await approve('webclass_start_attempt', ids));
  assert.deepEqual([again.screen!.page, again.screen!.pages[0]!.answered], [2, true]);
  assert.equal(attemptOf(await approve('webclass_finish_attempt')).status, 'closed');
  assert.equal(fake.state.attempt.finished.length, 1);
});

journey('アンケート: 1 ページの全問に答えて終える', MEMORY, async ({ call, approve, writes }) => {
  dataOf(await approve('webclass_start_attempt', contentsOf('授業アンケート', COURSE_ID)));
  const answers = [{ question_no: 1, value: '1' }, { question_no: 2, value: '架空の感想です。' }];
  assert.deepEqual(attemptOf(await call('webclass_save_answers', { answers })).save!.unconfirmed, []);
  assert.equal(attemptOf(await approve('webclass_finish_attempt')).status, 'closed');
  assert.deepEqual(sentCommands(writes()), ['checkText', 'grade']);
});

journey('終了の前に確認の画面が挟まっても、承諾したとおりに終える', MEMORY, async ({ fake, call, approve, asked, file, writes }) => {
  dataOf(await approve('webclass_start_attempt', contentsOf('確認が挟まる自習')));
  dataOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' }));
  dataOf(await call('webclass_save_answers', { answers: [{ question_no: 2, value: ['this', 'that'] }], move: 'previous' }));
  assert.equal(attemptOf(await approve('webclass_finish_attempt')).status, 'closed');
  const submitted = await approve('webclass_submit_report', { ...contentsOf('確認が挟まるレポート'), files: [{ path: await file('a.pdf') }] });
  assert.equal(dataOf(submitted)['verified'], true);
  assert.deepEqual(sentCommands(writes()), ['next', 'pre', 'grade', 'grade', 'sendReport', 'grade', 'grade']);
  assert.deepEqual([asked.length, fake.state.attempt.finished.length], [3, 2]);
});

// --- 読む道具とメッセージ ---

for (const route of [{ via: 'legacy', confirm: 'elicitation' }, MEMORY_TOKEN] satisfies Route[]) {
  journey('資料、掲示板、メッセージ、お知らせを読み、メッセージを送る', route, async ({ fake, call, approve, file, writes }) => {
    fake.state.files.byName.set('第1回 配布 資料.pdf', { contentType: 'application/pdf', data: Buffer.from('%PDF-1.7 配布した資料') });
    fake.state.assignments.timeline.set(COURSE_ID, [
      { id: fakeId('投稿'), realname: '架空 教員', datetime: 1_775_000_000, message: '架空の連絡', message_info: { text: '架空の連絡', contents: [] } }
    ]);
    const status = dataOf(await call('webclass_get_status'));
    assert.deepEqual([status['logged_in'], status['unread_messages'], status['unread_announcements'], status['active_attempt']], [true, 1, 2, null]);
    const courses = dataOf<{ timetable: { course_id: string }[] }>(await call('webclass_list_courses'));
    assert.ok(courses.timetable.some(({ course_id }) => course_id === COURSE_ID));
    const { contents } = dataOf<{ contents: { contents_id: string; kind: string; name: string }[] }>(await call('webclass_get_course', { course_id: COURSE_ID }));

    const slides = { course_id: COURSE_ID, contents_id: contents.find(({ name }) => name === '第1回 スライド')!.contents_id };
    const page = dataOf<{ pages: { attachment: { name: string; url: string | null } | null }[]; files: { kind: string; url: string }[] }>(await call('webclass_read_material', { ...slides, page: 2 }));
    assert.equal(page.pages.length, 4);
    const listed = page.pages.flatMap(({ attachment }) => attachment ?? []).find(({ name }) => name === '第1回 配布 資料.pdf');
    const save = async (url: string) => readFile(dataOf(await call('webclass_download_file', { url, save_dir: '架空学' }))['path'] as string, 'utf8');
    for (const url of [listed!.url!, page.files.find(({ kind }) => kind === 'attachment')!.url]) assert.equal(await save(url), '%PDF-1.7 配布した資料');
    // 説明画面で止まる資料。
    assert.match(dataOf<{ text: string }>(await call('webclass_read_material', contentsOf('第2回 スライド', COURSE_ID))).text, /第2回 スライド の本文/);

    const board = { course_id: COURSE_ID, contents_id: contents.find(({ kind }) => kind === '掲示板')!.contents_id };
    const { threads } = dataOf<{ threads: { thread_id: string }[] }>(await call('webclass_list_board_threads', board));
    const thread = dataOf<{ text: string; attachments: { url: string }[] }>(await call('webclass_read_board_thread', { ...board, thread_id: threads[0]!.thread_id }));
    assert.match(thread.text, /締切はいつですか/);
    assert.equal(await save(thread.attachments[0]!.url), '%PDF-1.7 架空の資料');

    const timeline = dataOf<{ messages: { text: string }[] }>(await call('webclass_get_timeline', { course_id: COURSE_ID }));
    assert.deepEqual(timeline.messages.map(({ text }) => text), ['架空の連絡']);
    const scores = dataOf<{ scores: { name: string }[] }>(await call('webclass_get_scores', { course_id: COURSE_ID }));
    assert.ok(scores.scores.some(({ name }) => name === '第0回 レポート'));

    // 授業に入った後でも、全部の授業のメッセージが出る。
    const inbox = dataOf<{ total_pages: number; unread_total: number; messages: { message_id: string; from_id: string }[] }>(await call('webclass_list_messages'));
    assert.deepEqual([inbox.total_pages, inbox.messages.length, inbox.unread_total], [2, 30, 1]);
    const [first] = inbox.messages;
    assert.match(dataOf<{ body: string }>(await call('webclass_get_message', { message_id: first!.message_id })).body, /来週は休講です/);
    const { announcements } = dataOf<{ announcements: { announcement_id: string }[] }>(await call('webclass_list_announcements'));
    assert.match(dataOf<{ text: string }>(await call('webclass_get_announcement', { announcement_id: announcements[0]!.announcement_id })).text, /第 3 週/);
    assert.equal(dataOf(await call('webclass_get_status'))['unread_messages'], 0);
    assert.equal(writes().length, 0);

    // 別の授業を開いた後でも、頼んだ授業から送る。
    dataOf(await call('webclass_get_course', { course_id: OTHER_COURSE_ID }));
    const message = { course_id: COURSE_ID, to: [first!.from_id], subject: '架空の質問', message: '補講は\nありますか。', attachment_path: await file('図.txt', '架空の図') };
    assert.equal(dataOf(await approve('webclass_send_message', message))['verified'], true);
    assert.deepEqual(
      fake.state.compose.delivered.map(({ courseId, to, subject, attachment }) => [courseId, to, subject, attachment?.data.toString()]),
      [[COURSE_ID, '9001', '架空の質問', '架空の図']]
    );
    assert.equal(writes().length, 1);
  });
}

// --- 断る場合 ---

/** 確認のある操作。どれも、受験中でなければ始められる。 */
async function operations({ file }: Journey): Promise<[name: string, args: Args, changed: Args][]> {
  const submit = { ...contentsOf('フォームのレポート'), files: [{ path: await file('a.pdf') }] };
  const message = { course_id: COURSE_ID, to: ['9001'], subject: '架空の質問', message: '本文' };
  return [
    ['webclass_start_attempt', contentsOf('全種類の自習'), contentsOf('1 回だけの自習')],
    ['webclass_submit_report', submit, { ...submit, files: [{ path: await file('b.pdf', `${PDF} 別の版`) }] }],
    ['webclass_send_message', message, { ...message, to: ['9002'] }]
  ];
}

for (const via of ['memory', 'modern'] as const) {
  journey('断る、cancel、印の無い承諾では、何も書き込まない', { via, confirm: 'elicitation' }, async world => {
    const { fake, reply, asked, refused, approve, call, writes } = world;
    const answers: ElicitAnswer[] = [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: { confirm: false } }, { action: 'accept', content: {} }];
    for (const [name, args] of await operations(world)) {
      for (reply.answer of answers) assert.match(await refused(name, args), /^\[CONFIRMATION_REQUIRED\].*実行していない/);
    }
    assert.equal(asked.length, 12);
    assert.equal(writes().length, 0);

    // 受験の途中で採点を断っても、続けて答えられる。
    reply.answer = ACCEPT;
    dataOf(await approve('webclass_start_attempt', contentsOf('全種類の自習')));
    for (reply.answer of answers) assert.match(await refused('webclass_finish_attempt'), /^\[CONFIRMATION_REQUIRED\]/);
    dataOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' }));
    assert.deepEqual([sentCommands(writes()), fake.state.attempt.finished], [['next'], []]);
  });
}

journey('トークン: 別の内容、別の道具、2 回目には使えない', { via: 'legacy', confirm: 'token' }, async world => {
  const { fake, call, refused, approve, writes } = world;
  const list = await operations(world);
  for (const [index, [name, args, changed]] of list.entries()) {
    const token = async () => ({ confirmation_token: tokenOf(await call(name, args)) });
    assert.match(await refused(name, { ...changed, ...(await token()) }), /^\[CONFIRMATION_INVALID\]/);
    const [other, otherArgs] = list[(index + 1) % list.length]!;
    assert.match(await refused(other, { ...otherArgs, ...(await token()) }), /^\[CONFIRMATION_INVALID\]/);
    assert.match(await refused(name, { ...args, confirmation_token: 'でたらめ' }), /^\[CONFIRMATION_INVALID\]/);
  }
  assert.equal(writes().length, 0);

  const [, submit] = list[1]!;
  const submitToken = tokenOf(await call('webclass_submit_report', submit));
  assert.equal(dataOf(await call('webclass_submit_report', { ...submit, confirmation_token: submitToken }))['verified'], true);
  const [, message] = list[2]!;
  const messageToken = tokenOf(await call('webclass_send_message', message));
  assert.equal(dataOf(await call('webclass_send_message', { ...message, confirmation_token: messageToken }))['verified'], true);
  const count = writes().length;
  assert.match(await refused('webclass_submit_report', { ...submit, confirmation_token: submitToken }), /^\[CONFIRMATION_INVALID\]/);
  assert.match(await refused('webclass_send_message', { ...message, confirmation_token: messageToken }), /^\[CONFIRMATION_INVALID\]/);

  // 回答が変わった後は、前の承諾で採点しない。
  dataOf(await approve('webclass_start_attempt', contentsOf('全種類の自習')));
  const finishToken = tokenOf(await call('webclass_finish_attempt'));
  dataOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }] }));
  assert.match(await refused('webclass_finish_attempt', { confirmation_token: finishToken }), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(writes().length, count + 2); // 教材を開く GET と、保存
  assert.deepEqual([fake.state.attempt.submissions.length, fake.state.compose.delivered.length, fake.state.attempt.finished.length], [1, 1, 1]);
});

for (const route of [MEMORY, MEMORY_TOKEN]) {
  journey('確認から 10 分たった承諾では、何も書き込まない', route, async world => {
    world.t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { reply, call, refused, writes } = world;
    const wait = () => world.t.mock.timers.tick(10 * 60_000);
    reply.answer = () => {
      wait();
      return ACCEPT;
    };
    for (const [name, args] of await operations(world)) {
      let token: Args = {};
      if (route.confirm === 'token') {
        token = { confirmation_token: tokenOf(await call(name, args)) };
        wait();
      }
      assert.match(await refused(name, { ...args, ...token }), /^\[CONFIRMATION_INVALID\]/);
    }
    assert.equal(writes().length, 0);
  });
}

journey('試験と、期間の外の教材は、確認も取らずに断る', { via: 'legacy', confirm: 'elicitation' }, async ({ asked, refused, file, writes }) => {
  const files = [{ path: await file('a.pdf') }];
  for (const [name, reason] of [['中間試験', /^\[NOT_AVAILABLE\] 種類が「試験」/], ['第0回 レポート', /^\[NOT_AVAILABLE\]/], ['第2回 レポート', /^\[NOT_AVAILABLE\]/]] as const) {
    assert.match(await refused('webclass_start_attempt', { ...contentsOf(name, COURSE_ID), password: 'himitsu' }), reason);
    assert.match(await refused('webclass_submit_report', { ...contentsOf(name, COURSE_ID), files, password: 'himitsu' }), reason);
  }
  // 資料を読む道具で、課題を開けない。
  for (const tool of ['webclass_read_material', 'webclass_list_board_threads']) assert.match(await refused(tool, contentsOf('中間試験', COURSE_ID)), /^\[/);
  assert.deepEqual([asked.length, writes().length], [0, 0]);
});

journey('受験中は、受験の道具と webclass_get_status のほかを、要求を送らずに断る', MEMORY, async world => {
  const { fake, call, approve, refused, asked } = world;
  dataOf(await approve('webclass_start_attempt', contentsOf('全種類の自習')));
  const course = { course_id: COURSE_ID };
  const slides = contentsOf('第1回 スライド', COURSE_ID);
  const others: [string, Args][] = [
    ['webclass_list_courses', {}],
    ['webclass_get_course', course],
    ['webclass_list_assignments', {}],
    ['webclass_get_content_info', slides],
    ['webclass_list_submissions', course],
    ['webclass_get_scores', course],
    ['webclass_get_timeline', course],
    ['webclass_list_messages', {}],
    ['webclass_get_message', { message_id: fakeId('メッセージ 休講') }],
    ['webclass_list_announcements', {}],
    ['webclass_get_announcement', { announcement_id: '9003' }],
    ['webclass_read_material', slides],
    ['webclass_download_file', { url: `${fake.baseUrl}/webclass/file_down.php?file_name=a.pdf` }],
    ['webclass_list_board_threads', contentsOf('質問の部屋', COURSE_ID)],
    ['webclass_read_board_thread', { ...contentsOf('質問の部屋', COURSE_ID), thread_id: fakeId('スレッド') }],
    ...(await operations(world)).map(([name, args]): [string, Args] => [name, args])
  ];
  const count = fake.requests.length;
  for (const [name, args] of others) assert.match(await refused(name, args), /^\[ATTEMPT_ACTIVE\]/, name);
  const status = dataOf<{ active_attempt: { name: string } }>(await call('webclass_get_status'));
  assert.equal(status.active_attempt.name, '全種類の自習');
  assert.deepEqual([fake.requests.length, asked.length], [count, 1]);

  // 受験の道具と合わせて、道具の全部になる。
  const attemptTools = ['webclass_get_status', 'webclass_get_attempt', 'webclass_view_question_media', 'webclass_save_answers', 'webclass_suspend_attempt', 'webclass_finish_attempt'];
  // UNIPA の道具は、受験中でも使える。
  const webClassTools = (await toolNames(world.t)).filter(name => !name.startsWith('unipa_'));
  assert.deepEqual([...others.map(([name]) => name), ...attemptTools].sort(), webClassTools);
  // 受験は切れていない。
  assert.equal(attemptOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' })).screen!.page, 2);
});

// --- セッション切れと、応答が切れた送信 ---

const expire = ({ fake }: World) => {
  for (const session of fake.state.sessions.values()) session.loggedIn = false;
};

journey('セッション切れ: 読む道具はログインし直し、受験の送信は送り直さない', { via: 'legacy', confirm: 'elicitation' }, async world => {
  const { fake, reply, call, approve, refused, file, writes } = world;
  const logins = () => fake.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/login.php')).length;
  dataOf(await call('webclass_get_course', { course_id: COURSE_ID }));
  assert.equal(logins(), 1);
  expire(world);
  dataOf(await call('webclass_get_course', { course_id: COURSE_ID, refresh: true }));
  assert.equal(logins(), 2);

  // 確認を待つ間に切れても、承諾した提出は 1 回で済む。
  reply.answer = () => {
    expire(world);
    return ACCEPT;
  };
  assert.equal(dataOf(await approve('webclass_submit_report', { ...contentsOf('フォームのレポート'), files: [{ path: await file('a.pdf') }] }))['verified'], true);
  assert.deepEqual(sentCommands(writes()), ['sendReport', 'grade']);

  reply.answer = ACCEPT;
  dataOf(await approve('webclass_start_attempt', contentsOf('全種類の自習')));
  dataOf(await call('webclass_save_answers', { answers: [{ question_no: 1, value: '1' }], move: 'next' }));
  expire(world);
  assert.match(await refused('webclass_save_answers', { answers: [{ question_no: 2, value: ['1'] }] }), /^\[SESSION_EXPIRED\]/);
  // 別のセッションで続けても受験は切れているので、ログインし直しもしない。
  const count = fake.requests.length;
  for (const name of ['webclass_finish_attempt', 'webclass_suspend_attempt', 'webclass_get_attempt']) assert.match(await refused(name), /^\[SESSION_EXPIRED\]/);
  assert.equal(fake.requests.length, count);
  assert.equal(attemptOf(await call('webclass_suspend_attempt', { discard: true })).status, 'closed');
  dataOf(await call('webclass_list_courses'));
});

journey('セッション切れ: ファイルを送るときに切れたら、送り直さず、届いていないと分かる', MEMORY, async world => {
  const { fake, call, approve, file, writes } = world;
  fake.routes.unshift(({ method, path, session }) => {
    if (method === 'POST' && path.includes('dqstn_answer')) session.loggedIn = false;
    return undefined;
  });
  const text = textOfResult(await approve('webclass_submit_report', { ...contentsOf('フォームのレポート'), files: [{ path: await file('a.pdf') }] }));
  assert.match(text, /^\[(?:SESSION_EXPIRED|OPERATION_UNCERTAIN)\]/);
  assert.match(text, /マイレポートに載っていない|届いていない/);
  assert.deepEqual([sentCommands(writes()), fake.state.attempt.submissions], [['sendReport'], []]);
  dataOf(await call('webclass_suspend_attempt', { discard: true }));
  assert.equal(dataOf(await call('webclass_list_submissions', { course_id: ATTEMPT_COURSE_ID }))['total'], 0);
});

for (const [name, path, command, route] of [
  ['フォームのレポート', /dqstn_answer/, 'sendReport', { via: 'modern', confirm: 'token' }],
  ['非同期のレポート', /questions\/api/, 'upload', MEMORY]
] as const) {
  journey(`応答が切れた提出: 送り直さず、画面を読み直して終える (${name})`, route, async ({ fake, call, approve, refused, file, writes }) => {
    fake.state.attempt.cuts.push({ path, ...(command !== 'upload' && { command }) });
    const args = { ...contentsOf(name), files: [{ path: await file('a.pdf') }] };
    const text = textOfResult(await approve('webclass_submit_report', args));
    assert.match(text, /^\[OPERATION_UNCERTAIN\][^]*届いたか分からない。マイレポートに載っている/);
    assert.match(await refused('webclass_submit_report', args), /^\[ATTEMPT_ACTIVE\]/);
    assert.deepEqual(sentCommands(writes()), [command]);

    assert.equal(attemptOf(await call('webclass_get_attempt')).status, 'answering');
    assert.equal(attemptOf(await approve('webclass_finish_attempt')).status, 'closed');
    assert.deepEqual(sentCommands(writes()), [command, 'grade']);
    const { submissions } = dataOf<SubmissionList & Args>(await call('webclass_list_submissions', { course_id: ATTEMPT_COURSE_ID }));
    assert.deepEqual(submissions.map(({ files }) => files.map(entry => entry.name)), [['a.pdf']]);
  });
}

journey('応答が切れた開始、採点、メッセージ: どれも送り直さない', MEMORY_TOKEN, async ({ fake, call, approve, refused, writes }) => {
  fake.state.faults.push({ method: 'POST', path: /msg_editor/, effect: 'drop' });
  const message = { course_id: COURSE_ID, to: ['9001'], subject: '架空の質問', message: '本文' };
  assert.match(textOfResult(await approve('webclass_send_message', message)), /^\[OPERATION_UNCERTAIN\]/);
  assert.equal(writes().length, 1);

  const ids = contentsOf('全種類の自習');
  fake.state.faults.push({ method: 'GET', path: /do_contents/, effect: 'drop' });
  assert.match(textOfResult(await approve('webclass_start_attempt', ids)), /^\[OPERATION_UNCERTAIN\]/);
  assert.match(await refused('webclass_start_attempt', ids), /^\[ATTEMPT_ACTIVE\]/);
  assert.equal(writes().length, 2);
  dataOf(await call('webclass_suspend_attempt', { discard: true }));

  dataOf(await approve('webclass_start_attempt', ids));
  fake.state.attempt.cuts.push({ path: /dqstn_answer/, command: 'grade' });
  assert.match(textOfResult(await approve('webclass_finish_attempt')), /^\[OPERATION_UNCERTAIN\]/);
  assert.match(await refused('webclass_finish_attempt'), /^\[OPERATION_UNCERTAIN\]/);
  assert.deepEqual([sentCommands(writes()), fake.state.attempt.finished.length], [['grade'], 1]);
});

async function toolNames(t: TestContext): Promise<string[]> {
  const { ctx } = await createWorld(t);
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(ctx).connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  return (await client.listTools()).tools.map(({ name }) => name).sort();
}

// --- UNIPA ---

journey('UNIPA: 連絡、時間割、シラバスを読み、受験中でも使える', { via: 'legacy', confirm: 'elicitation' }, async world => {
  const { fake, unipa, call, approve, asked } = world;
  dataOf(await approve('webclass_start_attempt', contentsOf('全種類の自習')));
  const [count, questions] = [fake.requests.length, asked.length];

  const { notices } = dataOf<{ notices: { notice_ref: string; name: string; unread: boolean }[] }>(await call('unipa_list_notices', { group: '休講' }));
  const [notice] = notices;
  assert.equal(notice?.name, '架空学の休講');
  const detail = dataOf<{ body: string; attachments: { name: string }[] }>(await call('unipa_get_notice', { notice_ref: notice.notice_ref }));
  assert.match(detail.body, /休講です/);
  const saved = dataOf<{ path: string }>(await call('unipa_download_notice_file', { notice_ref: notice.notice_ref }));
  assert.match(await readFile(saved.path, 'utf8'), /^%PDF/);

  const { classes } = dataOf<{ classes: { code: string; name: string }[] }>(await call('unipa_get_timetable', { term: 'second' }));
  const lesson = classes.find(({ code }) => code === '1100000001')!;
  assert.equal(dataOf<{ total: number }>(await call('unipa_get_schedule', { date: '2026-12-08' })).total, 2);
  const mine = dataOf<{ syllabuses: { overview: { code: string } }[] }>(await call('unipa_get_my_syllabus', { course: lesson.code }));
  assert.deepEqual(mine.syllabuses.map(({ overview }) => overview.code), [lesson.code]);

  const { courses } = dataOf<{ courses: { code: string; name: string; year: number }[] }>(await call('unipa_search_syllabus', { name: '架空数学', year: 2026, term: 'second' }));
  assert.deepEqual(courses.map(({ code }) => code), [lesson.code]);
  const { code, name, year } = courses[0]!;
  assert.equal(dataOf<{ overview: { code: string } }>(await call('unipa_get_syllabus', { code, name, year })).overview.code, code);

  // ログインは本人の画面の 1 回だけ。WebClass には何も送らず、確認も求めない。
  assert.equal(unipa.state.requests.filter(({ fields }) => fields.some(([name, value]) => name === 'loginForm:password' && value !== '')).length, 1);
  assert.deepEqual([fake.requests.length, asked.length], [count, questions]);
});

// 上の試験の結果を使うので、最後に置く。
test('全部の道具を、少なくとも 1 回は成功させている', async t => {
  assert.deepEqual((await toolNames(t)).filter(name => !succeeded.has(name)), []);
});
