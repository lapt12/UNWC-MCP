import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';

import { withDocument } from '../src/html/dom.ts';
import { registerUnipaTimetableTools } from '../src/tools/unipa-timetable.ts';
import { openTimetable, readClasses, readSchedule } from '../src/unipa/timetable.ts';
import type { TimetableClass } from '../src/unipa/timetable.ts';
import { createWorld, dataOf, textOfResult } from './helpers.ts';
import type { World } from './helpers.ts';

type Timetable = { terms: { year: number; term: string; credits: string | null }[]; total: number; classes: Omit<TimetableClass, 'syllabusButton'>[] };
type Schedule = {
  date: string;
  date_text: string;
  all_day: string[];
  total: number;
  lessons: { start: string; end: string; name: string; teachers: string[]; room: string | null; notices: object[]; notes: string[] }[];
};

/** server.ts への登録によらず、この 2 つの道具だけを試す。 */
async function connect(t: TestContext): Promise<World & { call(name: string, args?: Record<string, unknown>): Promise<CallToolResult> }> {
  const world = await createWorld(t);
  const server = new McpServer({ name: 'test', version: '0' });
  registerUnipaTimetableTools(server, world.ctx);
  const client = new Client({ name: 'test', version: '0' }, {});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  return { ...world, call: (name, args = {}) => client.callTool({ name, arguments: args }) as Promise<CallToolResult> };
}

const sources = ({ unipa }: World) => unipa.state.requests.filter(request => request.partial).map(request => request.source);

test('unipa_get_timetable: 学期、曜日、時限、授業コードを読む', async t => {
  const world = await connect(t);
  const data = dataOf<Timetable>(await world.call('unipa_get_timetable'));
  assert.deepEqual(data.terms, [
    { year: 2026, term: '前期', credits: '前期合計単位 2.0' },
    { year: 2026, term: '後期', credits: '後期合計単位 8.0' }
  ]);
  assert.equal(data.total, 6);
  assert.deepEqual(
    data.classes.find(item => item.day === '火' && item.period === 1),
    {
      year: 2026,
      term: '後期',
      day: '火',
      period: 1,
      code: '1100000001',
      name: '架空数学Ⅰ (1XX)',
      teachers: ['架空 太郎'],
      room: '【千住】1号館10101教室',
      credits: '2.0単位',
      notes: ['複数回']
    }
  );
  // 1 つのマスに 2 つ。片方は教室が空。
  const shared = data.classes.filter(item => item.day === '木' && item.period === 2);
  assert.deepEqual(shared.map(item => [item.code, item.room]), [['1100000003', null], ['1100000004', '【千住】2号館20203教室']]);
  assert.equal(data.classes.find(item => item.period === 3)?.code, '11A000001A');
  // 画面の既定のままでよければ、表示のボタンを押さない。
  assert.deepEqual(sources(world), []);
});

test('unipa_get_timetable: 学期を選ぶ。履修の無い年度は 0 件', async t => {
  const world = await connect(t);
  const first = dataOf<Timetable>(await world.call('unipa_get_timetable', { term: 'first' }));
  assert.deepEqual([first.terms.map(({ term }) => term), first.total], [['前期'], 1]);
  const empty = dataOf<Timetable>(await world.call('unipa_get_timetable', { year: 2025 }));
  assert.deepEqual([empty.terms.map(({ year, credits }) => [year, credits]), empty.total], [[[2025, '前期合計単位 0.0'], [2025, '後期合計単位 0.0']], 0]);
  assert.deepEqual(sources(world), ['funcForm:search', 'funcForm:search']);
});

test('openTimetable: 返したシラバスのボタンを、続けて押せる', async t => {
  const { ctx } = await createWorld(t);
  await ctx.unipa.run(async screen => {
    for (const { code, syllabusButton } of await openTimetable(screen, {})) {
      await screen.click(syllabusButton!);
      assert.match(screen.byId('pkx02301:dialogPanel')?.textContent ?? '', new RegExp(code!));
    }
  });
});

const cell = (info: string, table = 'classTable') =>
  `<fieldset class="colGakki"><legend>2026年度 後期</legend><table class="${table}"><thead><tr><th></th><th>月曜日</th></tr></thead><tbody><tr><td class="colJigen">1</td><td class="colYobi">${info}</td></tr></tbody></table></fieldset>`;
const read = <T>(html: string, parse: (document: Document) => T) => withDocument(html, 'https://example.test/', parse);

test('時間割: 状態の印を notes に入れ、読めない表では止まる', async () => {
  const info = '<div class="jugyo-info jugyo-error"><div class="fontB">架空学</div><div>1100000001</div><div>架空 太郎</div><div>見慣れない文</div></div>';
  const [found] = await read(cell(info), readClasses);
  assert.deepEqual([found?.code, found?.teachers, found?.notes, found?.syllabusButton], ['1100000001', ['架空 太郎'], ['エラー', '見慣れない文'], null]);
  for (const html of ['<p>別の画面</p>', cell(info, 'other'), cell('') + info]) await assert.rejects(read(html, readClasses), { code: 'LAYOUT_CHANGED' });
});

test('unipa_get_schedule: 日付を選んで、コマ、教員、掲示を読む', async t => {
  const world = await connect(t);
  const data = dataOf<Schedule>(await world.call('unipa_get_schedule', { date: '2026-12-08' }));
  assert.deepEqual([data.date, data.date_text, data.all_day, data.total], ['2026-12-08', '2026/12/08(火)', [], 2]);
  const [math, experiment] = data.lessons;
  assert.deepEqual([math?.start, math?.end, math?.name, math?.notes], ['09:30', '11:10', '架空数学Ⅰ (1XX)', []]);
  assert.deepEqual(math?.notices, [{ kind: '休講', name: '架空数学Ⅰの休講のお知らせ', date: '2026-12-07', sender: '架空 太郎' }]);
  assert.deepEqual(experiment?.teachers, ['架空 花子', '見本 次郎', '見本 三郎']);
  assert.match(experiment?.room ?? '', /20202教室$/);

  // 続けて別の日。画面を開き直さない。
  const before = world.unipa.state.requests.length;
  const holiday = dataOf<Schedule>(await world.call('unipa_get_schedule', { date: '2026-11-03' }));
  assert.deepEqual([holiday.date_text, holiday.all_day], ['2026/11/03(火)', ['架空祭']]);
  assert.equal(world.unipa.state.requests.length, before + 1);
  const empty = dataOf<Schedule>(await world.call('unipa_get_schedule', { date: '2026-12-06' }));
  assert.deepEqual([empty.total, empty.lessons, empty.all_day], [0, [], []]);
});

test('unipa_get_schedule: 省くと日本時間の今日。無い日付は断る', async t => {
  const { call } = await connect(t);
  const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  assert.equal(dataOf<Schedule>(await call('unipa_get_schedule')).date, today);
  assert.equal((await call('unipa_get_schedule', { date: '2026-02-30' })).isError, true);
});

test('unipa_get_schedule: 頼んだ日付に変わらなければ止まる', async t => {
  const { call, unipa } = await connect(t);
  dataOf(await call('unipa_get_schedule', { date: '2026-12-08' }));
  // ViewState だけの応答では、画面は前の日のまま。
  unipa.state.replyNext = {
    headers: { 'content-type': 'text/xml;charset=UTF-8' },
    body: '<?xml version="1.0" encoding="UTF-8"?><partial-response><changes></changes></partial-response>'
  };
  const result = await call('unipa_get_schedule', { date: '2026-12-09' });
  assert.match(textOfResult(result), /^\[LAYOUT_CHANGED\]/);
});

const day = (rows: string, allDay = '<div class="ui-datalist-empty-message">予定はありません。</div>') =>
  `<span class="dateDisp">2026/12/08(火)</span><div id="portalSchedule1"><h3>終日</h3>${allDay}</div><div id="portalSchedule2"><h3>時間別</h3><div class="ui-dataview-content">${rows}</div></div>`;

test('予定: 見たことの無い印を notes に入れ、隠れた印とボタンは入れない', async () => {
  const row = (head: string, main: string) => `<li class="ui-dataview-row"><div class="lessonHead"><p>${head}</p></div><div class="lessonMain">${main}</div></li>`;
  const times = '<span class="period">09:30</span><span class="period">-</span><span class="period">11:10</span>';
  const { lessons } = await read(
    day(
      row(`${times}<span class="sign">休講</span>`, '<p class="lessonTitle"><span>補講</span>架空学</p><span class="hiddenStyle">見えない</span><button>登録</button>') +
        row(times, '<p>架空の用事</p>')
    ),
    readSchedule
  );
  assert.deepEqual(lessons.map(({ start, end, name, notes }) => [start, end, name, notes]), [
    ['09:30', '11:10', '架空学', ['補講', '休講']],
    ['09:30', '11:10', '架空の用事', []]
  ]);
});

test('予定: 0 件と、読めなかったことを区別する', async () => {
  assert.deepEqual((await read(day('予定はありません。'), readSchedule)).lessons, []);
  for (const html of [day(''), day('予定はありません。', ''), '<p>別の画面</p>']) await assert.rejects(read(html, readSchedule), { code: 'LAYOUT_CHANGED' });
});
