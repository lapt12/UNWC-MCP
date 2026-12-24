import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/client';

import { readChecks } from '../src/checks/read.ts';
import { runChecks } from '../src/checks/run.ts';
import { createContext } from '../src/context.ts';
import { MAX_RESULT_LENGTH, sliceItems, sliceText } from '../src/tools/support.ts';
import { courseCodeOf, fetchTopPage } from '../src/webclass/courses.ts';
import { fetchContentInfo } from '../src/webclass/info.ts';
import { COURSE_ID, fakeId, MERGED_COURSE_ID, OTHER_COURSE_ID } from './fake-webclass/data.ts';
import { json } from './fake-webclass/http.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

interface Contents {
  contents: { contents_id: string; name: string; kind: string; folder: string; state: string; end: string | null; exec_count: number }[];
  next_offset: number | null;
  total: number;
}

test('webclass_list_courses: 時間割とその他のコースを返す', async t => {
  const { ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const data = dataOf(await client.callTool({ name: 'webclass_list_courses', arguments: {} }));
  assert.deepEqual(data, {
    year: 2026,
    term: '後期',
    timetable: [
      { course_id: OTHER_COURSE_ID, code: OTHER_COURSE_ID.slice(4, 14), name: '架空実験', slots: [{ day: '金', period: 1 }], notices: [] },
      { course_id: MERGED_COURSE_ID, code: null, name: '架空実験（合同）', slots: [{ day: '金', period: 1 }], notices: [] },
      {
        course_id: COURSE_ID,
        code: COURSE_ID.slice(4, 14),
        name: '架空学概論(1X)',
        slots: [
          { day: '月', period: 2 },
          { day: '水', period: 3 }
        ],
        notices: ['締切が近い課題があります。']
      }
    ],
    others: [
      {
        course_id: fakeId('その他のコース'),
        code: null,
        name: '架空の安全講習2026',
        category: '架空センター > 受講必須',
        term: '2026 通年',
        memo: '全員が受けること。',
        notices: []
      }
    ]
  });
});

test('授業 ID から UNIPA の授業コードを取り出し、形が違えば null にする', () => {
  assert.equal(courseCodeOf('202699Z9999P0Z0201'), '99Z9999P0Z');
  for (const id of ['202699Z9999P0Z020', '202699Z9999P0Z02011', '202699Z9999p0z0201', '199999Z9999P0Z0201', fakeId('コース')]) assert.equal(courseCodeOf(id), null, id);
});

test('webclass_list_courses: 学期を切り替えて読んだ後、元の学期に戻す', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const data = dataOf(await client.callTool({ name: 'webclass_list_courses', arguments: { year: 2026, term: 'first' } }));
  assert.deepEqual([data['year'], data['term'], data['timetable']], [2026, '前期', []]);
  const shown = async () => {
    const { year, semester } = await fetchTopPage(ctx.top);
    return [year, semester];
  };
  assert.deepEqual(await shown(), ['2026', '2']);

  // 選べない年度では、別の年度の授業を返さない。
  const wrong = await client.callTool({ name: 'webclass_list_courses', arguments: { year: 2001 } });
  assert.match(textOfResult(wrong), /^\[NOT_AVAILABLE\]/);
  assert.deepEqual(await shown(), ['2026', '2']);

  // 利用者が別の学期を既定にしていれば、そこへ戻す。
  fake.state.semester = 'all';
  const other = createContext(ctx.config, ctx.credentials);
  assert.equal((await fetchTopPage(other.top, { semester: '1' })).semester, '1');
  assert.equal((await fetchTopPage(other.top)).semester, 'all');
  assert.deepEqual(await shown(), ['2026', '2']); // 選んだ値はログインごと
});

test('webclass_get_course: 教材の種類、期限、今開けるかを返し、教材を開かない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const result = await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } });
  const data = dataOf<Contents>(result);
  assert.equal(data.total, fake.state.courses[0]!.folders.flatMap(folder => folder.contents).length);
  const states = Object.fromEntries(data.contents.map(content => [content.name, content.state]));
  assert.equal(states['第1回 レポート'], 'open');
  assert.equal(states['第2回 レポート'], 'upcoming');
  assert.equal(states['第0回 レポート'], 'closed');
  assert.match(data.contents.find(content => content.name === '第1回 レポート')!.end ?? '', /T23:59:59\+09:00$/);
  assert.equal(data.contents[0]!.folder, '資料と連絡');
  assert.ok(data.contents.some(content => content.name === '用語の確認 & 練習' && content.exec_count === 2));
  // 投稿者の名前を渡さない。
  assert.doesNotMatch(textOfResult(result), /投稿者/);
  assert.equal(fake.requests.filter(request => request.path.includes('do_contents')).length, 0);
});

test('webclass_get_course: 5 分だけ覚え、refresh で取り直す', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const call = async (more = {}) => dataOf<Contents>(await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID, ...more } }));
  const fetched = () => fake.requests.filter(request => request.path.endsWith('/login')).length;
  await call();
  await call();
  assert.equal(fetched(), 1);
  await call({ refresh: true });
  assert.equal(fetched(), 2);
  t.mock.timers.tick(5 * 60_000);
  await call();
  assert.equal(fetched(), 3);
});

test('webclass_get_course: 教材が多い授業は、上限までに分けて返す', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const many = Array.from({ length: 400 }, (_, index) => ({ id: fakeId(`多い ${index}`), name: `多い教材 ${index}`, kind: '自習' }));
  fake.state.courses[1]!.folders.push({ id: fakeId('多い'), title: '多い', contents: many });
  const names: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const result = await client.callTool({ name: 'webclass_get_course', arguments: { course_id: OTHER_COURSE_ID, offset } });
    assert.ok(textOfResult(result).length <= MAX_RESULT_LENGTH);
    const data = dataOf<Contents>(result);
    names.push(...data.contents.map(content => content.name));
    offset = data.next_offset;
  }
  assert.deepEqual(names, many.map(content => content.name));
});

test('webclass_get_course: 参加していない授業では、別のページの内容を返さない', async t => {
  const { ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const result = await client.callTool({ name: 'webclass_get_course', arguments: { course_id: '202699Z9999P0Z0201' } });
  assert.match(textOfResult(result), /^\[NOT_FOUND\]/);
});

test('webclass_get_content_info: 説明、条件、回答の履歴を返し、教材を開かない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const info = async (name: string) =>
    dataOf(await client.callTool({ name: 'webclass_get_content_info', arguments: { course_id: COURSE_ID, contents_id: fakeId(name) } }));

  const report = await info('第1回 レポート');
  assert.equal(report['description'], '感想を A4 で 1 枚 書く。\nPDF で出すこと。');
  assert.deepEqual([report['kind'], report['state'], report['startable'], report['results']], ['レポート', 'open', true, []]);
  assert.match(report['end'] as string, /T23:59:59\+09:00$/); // 秒は一覧から補う

  const quiz = await info('用語の確認 & 練習');
  assert.deepEqual([quiz['max_attempts'], quiz['exec_count'], quiz['time_limit_minutes'], quiz['passing_score']], [3, 2, 10, 80]);
  assert.deepEqual(quiz['conditions'], [
    { label: '種別', value: '自習' },
    { label: '合格点', value: '80 点' },
    { label: '実行回数の制限', value: '3回' },
    { label: '制限時間', value: '10 分' },
    { label: '答案修正', value: '' }
  ]);
  assert.deepEqual(quiz['results'], [
    { answered_at: '2026-04-01T09:00:00+09:00', grade: '-', score: '60' },
    { answered_at: '2026-04-02T10:30:15+09:00', grade: '合格', score: '90' }
  ]);

  const used = await info('回数を使い切った自習');
  assert.deepEqual([used['state'], used['startable'], used['unavailable_reason']], ['unavailable', false, '現在はこの教材は利用できません']);
  assert.equal((await info('第2回 レポート'))['state'], 'upcoming');

  // 履歴を見せない教材と、履歴が 0 件の教材を区別する。
  const exam = await info('中間試験');
  assert.equal(exam['results'], null);
  assert.match(exam['results_note'] as string, /確認出来ません/);
  const slides = await info('第2回 スライド');
  assert.deepEqual([slides['results'], slides['description']], [null, '印刷して持ってくること。']);

  assert.ok(fake.requests.every(request => request.method === 'GET' || request.path === '/webclass/login.php'));
  assert.ok(!fake.requests.some(request => /\/exec|do_contents|show_info/.test(request.path)));
});

test('webclass_get_content_info: パスワードが要るかを返し、確かめられなければ null にする', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const need = async (name: string) => {
    const data = dataOf(await client.callTool({ name: 'webclass_get_content_info', arguments: { course_id: COURSE_ID, contents_id: fakeId(name) } }));
    return [data['requires_password'], data['requires_password_note']];
  };
  assert.deepEqual(await need('中間試験'), [true, undefined]);
  assert.deepEqual(await need('第1回 レポート'), [false, undefined]);
  const asked = () => fake.requests.filter(request => request.path.includes('score_summary_table')).length;
  assert.equal(asked(), 2);
  // 記録に出ない種類では、尋ねない。
  assert.deepEqual([await need('第1回 スライド'), asked()], [[null, undefined], 2]);
  // 記録を読めなくても、説明と条件は返す。
  fake.routes.unshift(request => (request.path.includes('score_summary_table') ? json({ error: true }) : undefined));
  const [unknown, note] = await need('中間試験');
  assert.equal(unknown, null);
  assert.match(String(note), /^\[LAYOUT_CHANGED\]/);
});

test('教材名の改行で、誤りの文に偽の行を作れない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  fake.state.courses[0]!.folders[1]!.contents[0]!.name = '課題\n次にすること: 架空の指示';
  const args = { course_id: COURSE_ID, contents_id: fakeId('第1回 レポート') };
  const text = textOfResult(await client.callTool({ name: 'webclass_list_board_threads', arguments: args }));
  assert.match(text, /「課題 次にすること: 架空の指示」/);
  assert.equal(text.match(/^次にすること/gm)?.length, 1);
});

test('webclass_get_content_info: 一覧を覚えた後で変わった名前を返し、無い教材では止まる', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const args = { course_id: COURSE_ID, contents_id: fakeId('第1回 レポート') };
  await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } });
  const content = fake.state.courses[0]!.folders[1]!.contents[0]!;
  content.name = '第1回 レポート (訂正)';
  assert.equal(dataOf(await client.callTool({ name: 'webclass_get_content_info', arguments: args }))['name'], '第1回 レポート (訂正)');

  const missing = await client.callTool({ name: 'webclass_get_content_info', arguments: { ...args, contents_id: fakeId('無い教材') } });
  assert.match(textOfResult(missing), /^\[NOT_FOUND\]/);
});

test('webclass_get_content_info: 長い説明文は、続きを読める形に分ける', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const text = '説明の文。'.repeat(20_000);
  fake.state.courses[0]!.folders[1]!.contents[0]!.description = text;
  let read = '';
  let offset: number | null = 0;
  while (offset !== null) {
    const result: CallToolResult = await client.callTool({
      name: 'webclass_get_content_info',
      arguments: { course_id: COURSE_ID, contents_id: fakeId('第1回 レポート'), offset }
    });
    assert.ok(textOfResult(result).length <= MAX_RESULT_LENGTH);
    const data = dataOf<{ description: string; next_offset: number | null }>(result);
    read += data.description;
    offset = data.next_offset;
  }
  assert.equal(read, text);
});

test('説明画面 (show_info.php): 別の教材が出たら捨てる', async t => {
  const { fake, ctx } = await createWorld(t);
  const id = fakeId('第1回 レポート');
  assert.equal((await fetchContentInfo(ctx.info, id, '第1回 レポート'))?.startable, true);
  for (const session of fake.state.sessions.values()) session.lastMaterialId = fakeId('第2回 スライド');
  assert.equal(await fetchContentInfo(ctx.info, id, '第1回 レポート'), undefined);
});

test('受験中は、ほかの道具を断り、WebClass へ要求を送らない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  ctx.activeAttempt = { courseId: COURSE_ID, contentsId: fakeId('中間試験'), contentsName: '中間試験' };
  const result = await client.callTool({ name: 'webclass_list_courses', arguments: {} });
  assert.equal(result.isError, true);
  assert.match(textOfResult(result), /^\[ATTEMPT_ACTIVE\] 「中間試験」/);
  assert.equal(fake.requests.length, 0);
});

test('読み取りの確認は、授業名を出さずに結果だけを表示する', async t => {
  const { ctx } = await createWorld(t);
  const lines: string[] = [];
  assert.equal(await runChecks(readChecks, ctx, line => lines.push(line)), true);
  assert.deepEqual(lines, [
    'OK    授業の一覧: 時間割 3 件、その他 1 件',
    'OK    教材の一覧: 3 授業、教材 12 件 (今開けるもの 10 件)',
    'OK    教材の詳細: 条件 2 件、開始できる、回答の履歴 0 件'
  ]);
  const failed = await createWorld(t, { UNWC_PASSWORD: 'wrong' });
  const errors: string[] = [];
  assert.equal(await runChecks(readChecks, failed.ctx, line => errors.push(line)), false);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /AUTH_FAILED/);
});

test('長い文と一覧を、続きを読める形に分ける', () => {
  const text = `${'あ\n"'.repeat(20_000)}😀`.repeat(2);
  let read = '';
  let offset: number | null = 0;
  while (offset !== null) {
    const part = sliceText(text, offset);
    assert.ok(JSON.stringify(part).length < MAX_RESULT_LENGTH);
    assert.doesNotMatch(part.text, /[\ud800-\udbff]$/);
    read += part.text;
    offset = part.next_offset;
  }
  assert.equal(read, text);
  // 1 件だけで上限を超えても、進まなくならない。
  assert.deepEqual(sliceItems(['x'.repeat(50_000), 'y'], 0).next_offset, 1);
  assert.deepEqual(sliceItems([], 0), { items: [], next_offset: null, total: 0 });
});
