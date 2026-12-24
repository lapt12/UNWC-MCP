import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';

import { unipaSyllabusChecks } from '../src/checks/unipa-syllabus.ts';
import { registerUnipaSyllabusTools } from '../src/tools/unipa-syllabus.ts';
import { currentSchoolYear, nameWords } from '../src/unipa/syllabus.ts';
import { syllabusDialog, SYLLABUS_COURSES, syllabusScreen } from './fake-unipa/screens/syllabus.ts';
import { TIMETABLE, timetableScreen } from './fake-unipa/screens/timetable.ts';
import type { FakeScreen } from './fake-unipa/types.ts';
import { createWorld, dataOf, textOfResult } from './helpers.ts';
import type { World } from './helpers.ts';

interface Found {
  year: number;
  courses: { code: string; name: string; teachers: string[]; day_periods: string; kind: string; year: number; term: string; credits: string }[];
  next_offset: number | null;
  total: number;
}
interface Detail {
  overview: Record<string, unknown>;
  sections: { name: string; text: string }[];
  plan: { name: string; text: string }[];
  links: { name: string; url: string }[];
}
interface Mine {
  detail: string;
  syllabuses: Detail[];
  without_syllabus: string[];
  next_offset: number | null;
  total: number;
}

/** server.ts への登録によらず、この道具だけを試す。 */
async function connect(t: TestContext) {
  const world = await createWorld(t);
  const server = new McpServer({ name: 'test', version: '0' });
  registerUnipaSyllabusTools(server, world.ctx);
  const client = new Client({ name: 'test', version: '0' }, {});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  return { ...world, call: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<CallToolResult> };
}

/** 入口のほかに、押したものの id。 */
const pressed = ({ unipa }: Pick<World, 'unipa'>) =>
  unipa.state.requests.filter(request => request.partial && !request.source.startsWith('loginForm')).map(request => request.source);
const codes = (found: Found) => found.courses.map(item => item.code);

// 試験の日付によらないよう、年度は必ず渡す。
const year = 2026;

/** 試験の間だけ、画面の応答を変える。 */
function change(t: TestContext, screen: FakeScreen, partial: FakeScreen['partial']): void {
  const original = screen.partial;
  screen.partial = partial;
  t.after(() => (screen.partial = original));
}

/** 時間割のシラバスのボタンに、詳細のダイアログを返させる。 */
function serveTimetableSyllabuses(t: TestContext): void {
  const original = timetableScreen.partial;
  change(t, timetableScreen, (request, state) => {
    const block = timetableScreen
      .render(request.session, state)
      .form.split('class="jugyo-info')
      .find(part => part.includes(`id="${request.source}"`));
    const item = TIMETABLE.find(own => block?.includes(`>${own.code}<`));
    if (!item) return original(request, state);
    const course = { ...SYLLABUS_COURSES[0]!, code: item.code, name: item.name, teachers: [item.teacher], terms: [item.term] };
    return { 'pkx02301:dialogPanel': syllabusDialog(course, timetableScreen.path) };
  });
}

test('unipa_search_syllabus: ログインせずに探し、既定の学期で絞らない', async t => {
  const world = await connect(t);
  const data = dataOf<Found>(await world.call('unipa_search_syllabus', { name: '架空数学I', year }));
  assert.deepEqual(data, {
    year,
    courses: [
      {
        code: '1100000001',
        name: '架空数学Ⅰ (1XX) オンライン開講',
        teachers: ['架空 太郎', '見本 花子'],
        day_periods: '火1 金2',
        kind: '週間授業',
        year,
        term: '後期',
        credits: '2.0単位'
      },
      {
        code: '1100000002',
        name: '架空数学Ⅰ (2XX）(例)',
        teachers: ['架空 太郎'],
        day_periods: '水3',
        kind: '週間授業',
        year,
        term: '前期',
        credits: '2.0単位'
      }
    ],
    next_offset: null,
    total: 2
  });
  assert.ok(world.unipa.state.requests.every(request => request.session.kind !== 'student'));
});

test('unipa_search_syllabus: 条件を 1 つずつ使い、前の検索の条件を残さない', async t => {
  const world = await connect(t);
  const search = async (args: object) => codes(dataOf<Found>(await world.call('unipa_search_syllabus', { year, ...args })));
  assert.deepEqual(await search({ teacher: '見本' }), ['1100000001']);
  assert.deepEqual(await search({ keyword: 'はんだ' }), ['11F000001X']);
  assert.deepEqual(await search({ campus: '鳩山' }), ['1100000002']);
  assert.deepEqual(await search({ department: '埼玉鳩山' }), ['1100000002']);
  assert.deepEqual(await search({ department: '東京千住(第二部)' }), []);
  // 昼間などを含まない「東京千住キャンパス」を選んで、少ない結果を黙って返さない。
  for (const department of ['東京千住キャンパス', '千住キャンパス', '東京千住']) {
    const refused = textOfResult(await world.call('unipa_search_syllabus', { year, department }));
    assert.match(refused, /^\[VALIDATION\][\s\S]*東京千住（昼間）/);
    assert.ok(!refused.split('次にすること')[1]!.includes('東京千住キャンパス'));
  }
  assert.deepEqual(await search({ days: ['金'], periods: [2] }), ['1100000001']);
  assert.deepEqual(await search({ name: '架空', term: 'second' }), ['1100000001', '1100000004']);
  assert.deepEqual(await search({ name: '架空数学', year: 2025 }), ['1100000001']);
  const both = dataOf<Found>(await world.call('unipa_search_syllabus', { name: '架空ゼミ', year }));
  assert.equal(both.courses[0]!.term, '前期・後期');
  // 画面は開き直さず、検索だけを送る。
  assert.deepEqual(pressed(world), Array(9).fill('funcForm:search'));
});

test('unipa_search_syllabus: 続きでは同じ検索を繰り返さず、始めから読むときと時間がたったときは検索し直す', async t => {
  const world = await connect(t);
  const search = async (offset: number) => dataOf<Found>(await world.call('unipa_search_syllabus', { name: '例題学', year, offset }));
  const first = await search(0);
  assert.deepEqual([first.courses.length, first.total, first.next_offset], [100, 105, 100]);
  const second = await search(100);
  assert.deepEqual([second.courses.length, second.total, second.next_offset], [5, 105, null]);
  assert.equal(second.courses[0]!.code, '1200000101');
  assert.deepEqual(codes(await search(103)), ['1200000104', '1200000105']);
  assert.deepEqual(pressed(world), ['funcForm:search', 'funcForm:table']);
  assert.equal((await search(20)).courses[0]!.code, '1200000021');
  assert.match(textOfResult(await world.call('unipa_search_syllabus', { name: '例題学', year, offset: 105 })), /VALIDATION/);

  world.unipa.state.requests.splice(0);
  await search(0);
  assert.deepEqual(pressed(world), ['funcForm:search']);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  await search(100);
  assert.deepEqual(pressed(world), ['funcForm:search', 'funcForm:search', 'funcForm:table']);
});

test('unipa_search_syllabus: 0 件、条件なし、合わないキャンパスを区別する', async t => {
  const world = await connect(t);
  const none = dataOf<Found>(await world.call('unipa_search_syllabus', { name: '存在しない', year }));
  assert.deepEqual([none.courses, none.total, none.next_offset], [[], 0, null]);
  assert.match(textOfResult(await world.call('unipa_search_syllabus', { year, term: 'first', days: [] })), /VALIDATION.*条件が無い/);
  assert.match(textOfResult(await world.call('unipa_search_syllabus', { campus: '神田', year })), /VALIDATION[\s\S]*東京千住キャンパス、埼玉鳩山キャンパス/);
  assert.match(textOfResult(await world.call('unipa_search_syllabus', { campus: 'キャンパス', year })), /3 個/);
  assert.match(textOfResult(await world.call('unipa_search_syllabus', { department: '千住', year })), /department[\s\S]*2 個/);
});

test('unipa_search_syllabus: 結果が更新されなければ、前の結果を返さずに止まる', async t => {
  const world = await connect(t);
  dataOf(await world.call('unipa_search_syllabus', { name: '架空数学', year }));
  change(t, syllabusScreen, () => undefined);
  assert.match(textOfResult(await world.call('unipa_search_syllabus', { name: '例題学', year })), /LAYOUT_CHANGED/);
});

test('unipa_get_syllabus: 検索の結果の行を押し、詳細を読む', async t => {
  const world = await connect(t);
  dataOf(await world.call('unipa_search_syllabus', { name: '架空数学', year }));
  const data = dataOf<Detail & { next_offset: number | null; total: number }>(
    await world.call('unipa_get_syllabus', { code: '1100000001', name: '架空数学Ⅰ (1XX) オンライン開講', year })
  );
  assert.deepEqual(pressed(world), ['funcForm:search', 'funcForm:table:0:jugyoKmkName']);
  assert.deepEqual(data.overview, {
    code: '1100000001',
    name: '架空数学Ⅰ (1XX) オンライン開講',
    english_name: 'Fake Studies',
    year,
    term: '後期',
    day_periods: '火曜1限 金曜2限',
    credits: '2.0単位',
    room: '【千住】1号館10101教室',
    teachers: ['架空 太郎', '見本 花子']
  });
  // 空の項目を除き、画面の順と見出しのまま。画面に出ない文は渡さない。
  assert.deepEqual(data.sections.map(item => item.name), ['科目ナンバリング', '授業形態', '目的概要', '達成目標', '教科書名', '参考書名', '評価方法']);
  assert.equal(data.sections[3]!.text, '1. 言葉を説明できる。\n2. 計算できる。');
  assert.equal(data.sections[4]!.text, '架空の教科書\n\n[画面に出ない文を省いた]');
  assert.deepEqual([data.plan.length, data.plan[0]!.name, data.plan[13]!.name], [14, '第1回', '第14回']);
  assert.match(data.plan[0]!.text, /^架空の話題 1\n\n【事前学習】教科書を読む。$/);
  assert.deepEqual(data.links, [{ name: '架空の参考書', url: 'https://books.example/1' }]);
  assert.deepEqual([data.next_offset, data.total], [null, 21]);

  const rest = dataOf<Detail>(await world.call('unipa_get_syllabus', { code: '1100000001', name: '架空数学Ⅰ', year, offset: 6 }));
  assert.deepEqual([rest.sections.map(item => item.name), rest.plan.length], [['評価方法'], 14]);
  const plan = dataOf<Detail>(await world.call('unipa_get_syllabus', { code: '1100000001', name: '架空数学Ⅰ', year, offset: 20 }));
  assert.deepEqual([plan.sections, plan.plan.map(item => item.name)], [[], ['第14回']]);
});

test('unipa_get_syllabus: 名前の短い部分で探し、次のページと、同じコードの年度を見分ける', async t => {
  const world = await connect(t);
  const get = async (args: object) => dataOf<Detail>(await world.call('unipa_get_syllabus', { year, ...args } as Record<string, unknown>)).overview;
  assert.equal((await get({ code: '1200000105', name: '例題学 (105)' }))['name'], '例題学 (105)');
  assert.deepEqual(pressed(world), ['funcForm:search', 'funcForm:table', 'funcForm:table:104:jugyoKmkName']);
  assert.equal((await get({ code: '1100000001', name: '架空数学Ⅰ', year: 2025 }))['year'], 2025);
  assert.equal((await get({ code: '1100000001', name: '架空数学Ⅰ' }))['year'], year);
});

test('unipa_get_syllabus: 見つからなければ、名前を短くして 1 回だけ探し直す', async t => {
  const world = await connect(t);
  dataOf(await world.call('unipa_get_syllabus', { code: '11F000001X', name: '架空実習', year }));
  assert.equal(pressed(world).filter(source => source === 'funcForm:search').length, 2);
  const missing = await world.call('unipa_get_syllabus', { code: '9900000000', name: '無い授業', year });
  assert.match(textOfResult(missing), /NOT_FOUND[\s\S]*unipa_search_syllabus/);
  assert.equal(pressed(world).filter(source => source === 'funcForm:search').length, 4);
});

test('unipa_get_syllabus: 別の授業の詳細を、頼まれたものとして返さない', async t => {
  const world = await connect(t);
  const original = syllabusScreen.partial;
  change(t, syllabusScreen, (request, state) =>
    request.source.endsWith(':jugyoKmkName') ? { 'pkx02301:dialogPanel': syllabusDialog(SYLLABUS_COURSES[3]!) } : original(request, state)
  );
  assert.match(textOfResult(await world.call('unipa_get_syllabus', { code: '1100000001', name: '架空数学Ⅰ', year })), /LAYOUT_CHANGED/);
});

test('画面が切れていたら、入り直して最初からやり直す', async t => {
  const world = await connect(t);
  dataOf(await world.call('unipa_search_syllabus', { name: '架空数学', year }));
  world.unipa.state.expireNext = true;
  assert.equal(dataOf<Detail>(await world.call('unipa_get_syllabus', { code: '1100000001', name: '架空数学Ⅰ', year })).overview['code'], '1100000001');
});

test('unipa_get_my_syllabus: 複数なら brief でまとめ、同じ授業は 1 回だけ読んで覚える', async t => {
  serveTimetableSyllabuses(t);
  const world = await connect(t);
  const data = dataOf<Mine>(await world.call('unipa_get_my_syllabus', { term: 'second', year }));
  const expected = [...new Set(TIMETABLE.filter(item => item.term === '後期').map(item => item.code))];
  assert.deepEqual([data.detail, data.total, data.without_syllabus, data.next_offset], ['brief', expected.length, [], null]);
  assert.deepEqual(data.syllabuses.map(item => item.overview['code']).sort(), expected.sort());
  for (const item of data.syllabuses) {
    assert.deepEqual([item.sections.map(section => section.name), item.plan], [['目的概要', '達成目標', '教科書名', '評価方法'], []]);
  }
  const syllabusPresses = () => pressed(world).filter(source => source !== 'funcForm:search').length;
  assert.equal(syllabusPresses(), expected.length);

  const again = dataOf<Mine>(await world.call('unipa_get_my_syllabus', { course: '数学i', term: 'second', year }));
  assert.deepEqual([again.detail, again.total, again.syllabuses[0]!.plan.length], ['full', 1, 14]);
  assert.equal(syllabusPresses(), expected.length);
  assert.equal(dataOf<Mine>(await world.call('unipa_get_my_syllabus', { course: '1100000001', year, detail: 'brief' })).detail, 'brief');
});

test('unipa_get_my_syllabus: 合う授業が無いときと、時間割が空のときを区別する', async t => {
  serveTimetableSyllabuses(t);
  const world = await connect(t);
  assert.match(textOfResult(await world.call('unipa_get_my_syllabus', { course: '無い授業', year })), /NOT_FOUND[\s\S]*架空演習/);
  const empty = dataOf<Mine>(await world.call('unipa_get_my_syllabus', { year: 2020 }));
  assert.deepEqual([empty.syllabuses, empty.total], [[], 0]);
});

test('unipa_get_my_syllabus: 押しても何も届かなければ止まる', async t => {
  change(t, timetableScreen, () => undefined);
  const world = await connect(t);
  assert.match(textOfResult(await world.call('unipa_get_my_syllabus', { year })), /LAYOUT_CHANGED/);
});

test('年度は 4 月に始まり、名前は空白か括弧の前までで探す', () => {
  assert.equal(currentSchoolYear(new Date('2027-03-31T14:59:59Z')), 2026);
  assert.equal(currentSchoolYear(new Date('2027-03-31T15:00:00Z')), 2027);
  assert.deepEqual(nameWords('架空数学Ⅰ （1XX）　オンライン開講'), ['架空数学Ⅰ', '架空数']);
  assert.deepEqual(nameWords('(集中) 架空'), ['集中']);
});

test('本物での確認は、件数だけを返す', async t => {
  const { ctx } = await createWorld(t);
  // 架空のデータは 2026 年度。
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-01T00:00:00Z') });
  assert.equal(await unipaSyllabusChecks[0]!.run(ctx, { courseIds: [] }), '検索 2 件、先頭の詳細 7 項目と 14 回');
});
