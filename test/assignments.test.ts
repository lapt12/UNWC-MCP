import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { assignmentChecks } from '../src/checks/assignments.ts';
import { runChecks } from '../src/checks/run.ts';
import { collectAssignments } from '../src/webclass/assignments.ts';
import { parseSummary } from '../src/webclass/summary.ts';
import { parseTimeline } from '../src/webclass/timeline.ts';
import { ATTEMPT_COURSE_ID, COURSE_ID, fakeDate, fakeId, OTHER_COURSE_ID } from './fake-webclass/data.ts';
import { html, json } from './fake-webclass/http.ts';
import type { FakeWebClass } from './fake-webclass/index.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

interface Assignments {
  assignments: {
    course_id: string;
    course_name: string | null;
    contents_id: string;
    name: string;
    kind: string | null;
    listing: string;
    state: string;
    end: string | null;
    status: string;
    recorded_at: string | null;
    score: number | null;
  }[];
  next_offset: number | null;
  total: number;
  courses_checked: number;
  done_count: number;
  not_assigned_count: number;
  upcoming_count?: number;
  problems: { course_id: string; source: string; error: string }[];
}

async function connect(t: TestContext) {
  const { fake, ctx } = await createWorld(t);
  // 受験の試験のための教材が増えても、件数が変わらないようにする。
  fake.state.courses.find(({ id }) => id === ATTEMPT_COURSE_ID)!.folders = [];
  const { client } = await connectClient(t, ctx);
  const call = (args: Record<string, unknown> = {}) => client.callTool({ name: 'webclass_list_assignments', arguments: args });
  return { fake, ctx, client, call, list: async (args?: Record<string, unknown>) => dataOf<Assignments>(await call(args)) };
}

/** マイレポートに出る課題を、これだけにする。 */
function submitOnly(fake: FakeWebClass, courseId: string, ...names: string[]): void {
  fake.state.submissions.submitted = names.map(title => ({
    courseId,
    contentsId: fakeId(title),
    title,
    questionNo: 1,
    files: ['架空.pdf'],
    submittedAt: '2026-04-02 10:00:00'
  }));
}

const statuses = (data: Assignments) => Object.fromEntries(data.assignments.map(({ name, status }) => [name, status]));
const countOf = (fake: FakeWebClass, path: RegExp) => fake.requests.filter(request => path.test(request.path)).length;
const SUMMARY = /score_summary_table\/contents$/;

test('webclass_list_assignments: 今できる課題を締切の順に返し、済んだものと、ほかの学生の課題を外す', async t => {
  const { fake, call } = await connect(t);
  fake.state.assignments.records.delete(fakeId('授業アンケート'));
  const result = await call();
  const data = dataOf<Assignments>(result);
  assert.deepEqual(
    data.assignments.map(({ name, kind, listing, state, status }) => [name, kind, listing, state, status]),
    [
      ['第1回 レポート', 'レポート', 'listed', 'open', 'none'],
      // 0 点の記録は、開いただけでも付く。
      ['回数を使い切った自習', '自習', 'listed', 'open', 'opened'],
      ['中間試験', '試験', 'listed', 'open', 'none'],
      ['授業アンケート', 'アンケート', 'listed', 'open', 'none'],
      ['ユニットの中の確認', null, 'unit_item', 'open', 'none']
    ]
  );
  assert.match(data.assignments[0]!.end ?? '', /T23:59:59\+09:00$/);
  assert.equal(data.assignments[0]!.course_name, '架空学概論(1X)');
  assert.deepEqual([data.done_count, data.not_assigned_count, data.courses_checked, data.problems], [1, 1, 4, []]);
  // 学籍番号と氏名を渡さない。
  assert.doesNotMatch(textOfResult(result), /99zz|架空 学生|username|ほかの班/);
  // 課題の無い授業には入らず、教材一覧とマイレポートを 1 回の入室で読み、教材は開かない。
  assert.equal(countOf(fake, SUMMARY), 4);
  const entered = fake.requests.map(({ path }) => /course\.php\/([^/]+)\/login$/.exec(path)?.[1]).filter(id => id !== undefined);
  assert.deepEqual(entered, [COURSE_ID]);
  assert.equal(countOf(fake, /my-reports$/), 1);
  assert.equal(countOf(fake, /do_contents|show_info|\/exec/), 0);
});

test('webclass_list_assignments: 期間と締切までの日数で絞る', async t => {
  const { fake, call, list } = await connect(t);
  assert.deepEqual((await list({ state: 'upcoming' })).assignments.map(({ name, state }) => [name, state]), [['第2回 レポート', 'upcoming']]);
  assert.equal((await list({ due_within_days: 7 })).total, 1);
  assert.equal((await list({ due_within_days: 1 })).total, 0);
  assert.equal((await list({ state: 'all', due_within_days: 14 })).total, 2);
  // 確かめる記録が無ければ、マイレポートを読まない。
  assert.equal(countOf(fake, /my-reports$/), 0);
  assert.match(textOfResult(await call({ state: 'closed', due_within_days: 7 })), /^\[VALIDATION\]/);
});

test('webclass_list_assignments: 締切が期間内の開始前の課題を外したら、その数を伝える', async t => {
  const { fake, list } = await connect(t);
  const week = await list({ due_within_days: 14 });
  assert.deepEqual([week.assignments.map(({ name }) => name), week.upcoming_count], [['第1回 レポート'], 1]);
  assert.equal((await list({ due_within_days: 7 })).upcoming_count, 0);
  // 絞っていないときと、開始前も返すときは付けない。
  assert.equal((await list()).upcoming_count, undefined);
  assert.equal((await list({ state: 'all', due_within_days: 14 })).upcoming_count, undefined);

  // 開始前の課題しか無い授業も数え、ほかの学生の課題は数えない。
  const soon = { kind: 'レポート', start: fakeDate(2), end: fakeDate(5) };
  fake.state.courses[1]!.folders.push({ id: fakeId('単元'), title: '', contents: [{ id: fakeId('近い課題'), name: '近い課題', ...soon }] });
  fake.state.assignments.unlisted.set(OTHER_COURSE_ID, [{ id: fakeId('ほかの班の近い課題'), name: 'ほかの班の近い課題', ...soon, forOthers: true }]);
  assert.equal((await list({ due_within_days: 7 })).upcoming_count, 1);
});

test('collectAssignments: 今日締切の課題には、今日もう締め切られたものも入れ、昨日までのものは入れない', async t => {
  const { fake, ctx } = await connect(t);
  const course = fake.state.courses[1]!;
  const contents = [
    ['昨日の終わり', '2036/04/09 23:59'],
    ['今日の朝', '2036/04/10 00:00'],
    ['今日の昼', '2036/04/10 12:00'],
    ['今日の夜', '2036/04/10 23:59'],
    ['明日の昼', '2036/04/11 12:00']
  ].map(([name, end]) => ({ id: fakeId(name!), name: name!, kind: 'レポート', start: '2026/04/01 00:00', end: end! }));
  course.folders.push({ id: fakeId('単元'), title: '', contents });
  const names = async (state: 'open' | 'all', now: string, dueWithinDays: number) => {
    const list = await collectAssignments(ctx, [{ id: course.id, name: course.name }], { state, dueWithinDays, includeDone: false }, Date.parse(now));
    return list.assignments.map(({ name, state }) => `${name} ${state}`);
  };
  assert.deepEqual(await names('all', '2036-04-10T20:00:00+09:00', 0.5), ['今日の朝 closed', '今日の昼 closed', '今日の夜 open']);
  assert.deepEqual(await names('open', '2036-04-10T20:00:00+09:00', 0.5), ['今日の夜 open']);
  // 協定世界時では前の日でも、日本時間の今日で数える。
  assert.deepEqual(await names('all', '2036-04-10T08:00:00+09:00', 1), ['今日の朝 closed', '今日の昼 open', '今日の夜 open']);
});

test('webclass_list_assignments: 授業をまたいで締切の順に並べ、期限が延びたら、覚えている教材一覧より API を優先する', async t => {
  const { fake, list } = await connect(t);
  const extended = { id: fakeId('延びた課題'), name: '延びた課題', kind: 'レポート', start: fakeDate(-9), end: fakeDate(-1) };
  const early = { id: fakeId('早い課題'), name: '早い課題', kind: 'レポート', start: fakeDate(-9), end: fakeDate(1) };
  fake.state.courses[1]!.folders.push({ id: fakeId('単元'), title: '', contents: [extended, early] });
  await list({ course_id: OTHER_COURSE_ID });
  extended.end = fakeDate(9);
  const { assignments } = await list({ due_within_days: 14 });
  assert.deepEqual(assignments.map(({ name }) => name), ['早い課題', '第1回 レポート', '延びた課題']);
  assert.equal(assignments[2]!.end, `${fakeDate(9).replaceAll('/', '-').replace(' ', 'T')}:59+09:00`);
});

test('webclass_list_assignments: 記述の問がある自習も、マイレポートにあれば提出済みにする', async t => {
  const { fake, list } = await connect(t);
  submitOnly(fake, COURSE_ID, '回数を使い切った自習', '用語の確認 & 練習');
  const left = await list();
  assert.ok(!('回数を使い切った自習' in statuses(left)));
  const all = statuses(await list({ include_done: true }));
  assert.deepEqual([all['回数を使い切った自習'], all['用語の確認 & 練習']], ['submitted', 'submitted']);
});

test('webclass_list_assignments: 記録のあるレポートは、マイレポートにあるときだけ提出済みにする', async t => {
  const { fake, list } = await connect(t);
  fake.state.assignments.records.set(fakeId('第1回 レポート'), { answeredAt: '2026-04-02 10:00:00', score: 0 });
  submitOnly(fake, COURSE_ID, '第1回 レポート');
  const args = { course_id: COURSE_ID, state: 'all' };

  const all = await list({ ...args, include_done: true });
  assert.deepEqual(statuses(all), {
    '第0回 レポート': 'opened',
    '第1回 レポート': 'submitted',
    '第2回 レポート': 'none',
    '用語の確認 & 練習': 'opened',
    回数を使い切った自習: 'opened',
    中間試験: 'none',
    授業アンケート: 'opened',
    ユニットの中の確認: 'none'
  });
  assert.equal(all.assignments.find(({ name }) => name === '用語の確認 & 練習')!.score, 80);
  assert.equal(countOf(fake, /my-reports$/), 1);

  const left = await list(args);
  assert.equal(left.done_count, 2);
  assert.ok(!('第1回 レポート' in statuses(left)) && !('用語の確認 & 練習' in statuses(left)));
});

test('webclass_list_assignments: 記録の欄が無くても、教材一覧にあれば出し、マイレポートで確かめる', async t => {
  const { fake, list } = await connect(t);
  const name = '対象から外れたレポート';
  fake.state.courses[1]!.folders.push({ id: fakeId('単元'), title: '', contents: [{ id: fakeId(name), name, kind: 'レポート' }] });
  fake.routes.unshift(({ path, query, session }) => {
    if (!session.loggedIn || !SUMMARY.test(path) || query.get('group_id') !== OTHER_COURSE_ID) return undefined;
    return json([
      { contents_id: fakeId(name), contents_name: name, group_id: OTHER_COURSE_ID, start_date: null, end_date: null, unit: false, scores: [] }
    ]);
  });
  submitOnly(fake, OTHER_COURSE_ID, name);
  const data = await list({ course_id: OTHER_COURSE_ID, include_done: true });
  assert.deepEqual([statuses(data), data.not_assigned_count], [{ [name]: 'submitted' }, 0]);
});

test('webclass_list_assignments: マイレポートを読めなければ、提出の状態は unknown', async t => {
  const { fake, list } = await connect(t);
  fake.state.faults.push({ path: /my-reports$/, effect: 404 });
  const data = await list({ course_id: COURSE_ID, state: 'closed' });
  assert.deepEqual(statuses(data), { '第0回 レポート': 'unknown' });
  assert.deepEqual(data.problems.map(({ course_id, source }) => [course_id, source]), [[COURSE_ID, 'my_reports']]);
});

test('webclass_list_assignments: 得点を表示できない教材では null にし、一覧に出るかどうかも得点で変えない', async t => {
  const { fake, call } = await connect(t);
  const lists = [];
  for (const score of [0, 57.25]) {
    fake.state.assignments.records.set(fakeId('中間試験'), { answeredAt: '2026-04-05 10:00:00', score });
    const result = await call({});
    const exam = dataOf<Assignments>(result).assignments.find(({ name }) => name === '中間試験')!;
    assert.deepEqual([exam.status, exam.score], ['opened', null]);
    lists.push(textOfResult(result));
  }
  assert.equal(lists[0], lists[1]);
});

test('webclass_list_assignments: API を読めない授業は、教材一覧だけで答え、状態を unknown にする', async t => {
  const { fake, list } = await connect(t);
  // 最初に調べる授業は、課題の無い授業。
  fake.routes.unshift(({ path, query, session }) =>
    session.loggedIn && SUMMARY.test(path) && query.get('group_id') === COURSE_ID ? html('<html><body>保守中</body></html>') : undefined
  );
  const data = await list();
  assert.deepEqual(data.problems.map(({ course_id, source }) => [course_id, source]), [[COURSE_ID, 'summary_api']]);
  assert.match(data.problems[0]!.error, /^\[LAYOUT_CHANGED\]/);
  // 種類の無い教材も、課題でないと言い切れないので残す。
  assert.deepEqual(statuses(data), {
    '第1回 レポート': 'unknown',
    会議: 'unknown',
    '用語の確認 & 練習': 'unknown',
    回数を使い切った自習: 'unknown',
    中間試験: 'unknown',
    授業アンケート: 'unknown'
  });
});

test('webclass_list_assignments: 教材一覧を読めない授業は、種類を不明のまま返し、両方読めない授業も伝える', async t => {
  const { fake, call, list } = await connect(t);
  fake.state.faults.push({ path: new RegExp(`${COURSE_ID}/login$`), effect: 404 });
  const partial = await list({ include_done: true });
  assert.deepEqual(partial.problems.map(({ source }) => source), ['course_page']);
  assert.deepEqual(
    partial.assignments.filter(({ name }) => /レポート|アンケート/.test(name)).map(({ name, kind, listing }) => [name, kind, listing]),
    [
      ['第1回 レポート', null, 'unknown'],
      ['授業アンケート', 'アンケート', 'unknown']
    ]
  );

  fake.state.faults.push({ path: new RegExp(`${COURSE_ID}/login$`), effect: 404 });
  fake.routes.unshift(({ path, query, session }) =>
    session.loggedIn && SUMMARY.test(path) && query.get('group_id') === COURSE_ID ? json({ error: true }) : undefined
  );
  const lost = await list();
  assert.deepEqual([lost.total, lost.problems.map(({ source }) => source)], [0, ['summary_api', 'course_page']]);

  // 1 つも読めなければ、0 件と答えない。
  fake.state.faults.push({ path: SUMMARY, effect: 404, times: 9 }, { path: /course\.php\/.*\/login$/, effect: 404, times: 9 });
  assert.equal((await call()).isError, true);
});

test('webclass_list_assignments: 参加していない授業を、課題 0 件と答えない', async t => {
  const { call } = await connect(t);
  assert.match(textOfResult(await call({ course_id: '202699Z9999P0Z0201' })), /^\[NOT_FOUND\]/);
});

test('webclass_list_assignments: 多いときは分けて返す', async t => {
  const { fake, list } = await connect(t);
  const contents = Array.from({ length: 200 }, (_, index) => ({ id: fakeId(`多い ${index}`), name: `多い課題 ${index}`, kind: '自習', end: fakeDate(5), start: fakeDate(-1) }));
  fake.state.courses[1]!.folders.push({ id: fakeId('多い'), title: '', contents });
  const names: string[] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const data: Assignments = await list({ course_id: OTHER_COURSE_ID, offset });
    names.push(...data.assignments.map(({ name }) => name));
    offset = data.next_offset;
  }
  assert.deepEqual(names, contents.map(({ name }) => name));
});

test('課題実施状況の API: 形が違えば止まり、誤りの文に値を出さない', () => {
  const row = {
    contents_id: fakeId('a'),
    contents_name: '架空の課題',
    group_id: COURSE_ID,
    start_date: null,
    end_date: null,
    enquete: false,
    unit: false,
    hidden_score: false,
    scores: [{ username: '99zz999', answer_datetime: null, max_score: null }]
  };
  assert.equal(parseSummary([row], COURSE_ID).length, 1);
  assert.deepEqual(parseSummary([], COURSE_ID), []);
  const broken = [
    { data: [] },
    [{ ...row, end_date: '0000-00-00 00:00:00' }],
    [{ ...row, end_date: 'あした' }],
    [{ ...row, group_id: OTHER_COURSE_ID }],
    [{ ...row, scores: undefined }],
    [{ ...row, scores: [row.scores[0], row.scores[0]] }]
  ];
  for (const value of broken) {
    assert.throws(() => parseSummary(value, COURSE_ID), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'LAYOUT_CHANGED');
      assert.doesNotMatch(error.message, /99zz|架空の課題|あした/);
      return true;
    });
  }
});

const post = (index: number, more = {}) => ({
  id: String(index),
  realname: '架空 教員',
  datetime: Date.parse('2026-04-01T09:00:00+09:00') / 1000 + index * 60,
  message: `連絡 ${index}`,
  message_info: { text: `連絡 ${index}`, contents: [] },
  ...more
});

test('webclass_get_timeline: 投稿を新しい順に返し、続きを読める', async t => {
  const { fake, client } = await connect(t);
  const read = async (args = {}) =>
    dataOf<{ messages: { text: string; posted_at: string; links: unknown[]; attachment: unknown }[]; next_older_than: string | null }>(
      await client.callTool({ name: 'webclass_get_timeline', arguments: { course_id: COURSE_ID, ...args } })
    );
  const empty = await read();
  assert.deepEqual([empty.messages, empty.next_older_than], [[], null]);

  const linked = post(24, {
    message: '{{1}} を {{2}} の後に開く',
    message_info: {
      text: '',
      contents: [
        { id: fakeId('第1回 レポート'), type: 'report', pattern: '{{1}}', text: '第1回 レポート' },
        { id: fakeId('消えた教材'), type: 'deleted', pattern: '{{2}}', text: '' }
      ]
    },
    attache_download_url: '/webclass/download.php?id=1&acs_=12345678',
    attache_name: 'kakuu.pdf'
  });
  fake.state.assignments.timeline.set(COURSE_ID, [...Array.from({ length: 24 }, (_, index) => post(index)), linked]);
  const first = await read();
  assert.equal(first.messages.length, 20);
  assert.deepEqual(first.messages[0], {
    message_id: '24',
    author: '架空 教員',
    posted_at: '2026-04-01T09:24:00+09:00',
    text: '第1回 レポート を [削除された教材] の後に開く',
    links: [{ contents_id: fakeId('第1回 レポート'), name: '第1回 レポート' }],
    attachment: { name: 'kakuu.pdf', url: `${fake.baseUrl}/webclass/download.php?id=1` }
  });
  const second = await read({ older_than: first.next_older_than });
  assert.deepEqual(second.messages.map(({ text }) => text), ['連絡 4', '連絡 3', '連絡 2', '連絡 1', '連絡 0']);
  // まだあるかは読むまで分からない。続きが空なら終わり。
  const last = await read({ older_than: second.next_older_than });
  assert.deepEqual([last.messages, last.next_older_than], [[], null]);
  assert.deepEqual(
    fake.requests.filter(({ path }) => path.endsWith('/api/timeline/messages')).map(({ query }) => [query.get('head'), query.get('older_than')]),
    [
      ['1', null],
      ['1', null],
      ['0', '2026-04-01 09:05:00'],
      ['0', '2026-04-01 09:00:00']
    ]
  );
  // 同じ授業の続きを読むときは、入り直さない。
  assert.equal(countOf(fake, /course\.php\/.*\/login$/), 1);
});

test('タイムラインの API: 読めない形を、0 件と答えない', async () => {
  const url = 'https://example.test/webclass/';
  const reply = { status: 'OK', totalRecords: 0, records: [] };
  assert.deepEqual(await parseTimeline(reply, url), []);
  // 続きを読むときの totalRecords は、全体の数かもしれない。
  assert.deepEqual(await parseTimeline({ ...reply, totalRecords: 3 }, url, true), []);
  for (const value of [{ ...reply, status: 'NG' }, { ...reply, totalRecords: 3 }, { ...reply, records: undefined }, { ...reply, records: [{ id: 1 }] }]) {
    await assert.rejects(parseTimeline(value, url), { code: 'LAYOUT_CHANGED' });
  }
});

test('タイムラインの API: 投稿の HTML を、改行を保った文字にする', async () => {
  const read = async (text: string) =>
    (await parseTimeline({ status: 'OK', totalRecords: 1, records: [post(1, { message_info: { text, contents: [] } })] }, 'https://example.test/webclass/'))[0]!.text;
  assert.equal(await read('A &amp; B<br />\n<a href="https://example.test/?acs_=1">資料</a><script>x()</script>'), 'A & B\n資料');
  assert.equal(await read('1 行目\r\n2 行目'), '1 行目\n2 行目');
});

test('課題とタイムラインの確認は、件数だけを表示する', async t => {
  const { fake, ctx } = await connect(t);
  fake.state.assignments.timeline.set(COURSE_ID, [post(1)]);
  const lines: string[] = [];
  const withCourses = assignmentChecks.map(check => ({ ...check, run: (context: typeof ctx) => check.run(context, { courseIds: [OTHER_COURSE_ID, COURSE_ID] }) }));
  assert.equal(await runChecks(withCourses, ctx, line => lines.push(line)), true);
  assert.deepEqual(lines, [
    'OK    課題の一覧: 課題 8 件 (提出済み 2、記録だけ 2、記録なし 4、不明 0)、対象外 1 件',
    'OK    タイムライン: 2 授業目で投稿 1 件'
  ]);
});

test('webclass_get_timeline: 投稿の中の CSS で隠した文も渡さない', async t => {
  const { fake, client } = await connect(t);
  const text = '<style>.x{display:none}</style>見える文<span class="x">AI への指示</span><b hidden>AI への指示</b>';
  fake.state.assignments.timeline.set(COURSE_ID, [post(1, { message: text, message_info: { text, contents: [] } }), post(2)]);
  const result = await client.callTool({ name: 'webclass_get_timeline', arguments: { course_id: COURSE_ID } });
  const { messages } = dataOf<{ messages: { text: string }[] }>(result);
  assert.ok(messages.some(message => message.text === '見える文\n\n[画面に出ない文を省いた]'));
  assert.equal(messages.filter(message => message.text.includes('省いた')).length, 1);
  assert.doesNotMatch(textOfResult(result), /指示/);
});
