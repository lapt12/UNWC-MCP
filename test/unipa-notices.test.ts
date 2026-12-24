import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';

import { unipaNoticeChecks } from '../src/checks/unipa-notices.ts';
import { withDocument } from '../src/html/dom.ts';
import { registerUnipaNoticeTools } from '../src/tools/unipa-notices.ts';
import { readTab } from '../src/unipa/notices.ts';
import { noticesOf } from './fake-unipa/screens/notices.ts';
import { createWorld, dataOf, textOfResult } from './helpers.ts';

interface ListResult {
  groups: { name: string; total: number }[];
  notices: { notice_ref: string; name: string; sender: string; date: string; unread: boolean; new: boolean; important: boolean; flagged: boolean }[];
  total: number;
  next_offset: number | null;
}

async function setUp(t: TestContext) {
  const world = await createWorld(t);
  const { state } = world.unipa;
  const server = new McpServer({ name: 'test', version: '0' });
  registerUnipaNoticeTools(server, world.ctx);
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  return {
    ...world,
    state,
    call,
    list: async (args: Record<string, unknown> = {}) => dataOf<ListResult>(await call('unipa_list_notices', args)),
    /** 前に呼んでから届いた部分更新の、押したもの。 */
    sources: () => state.requests.splice(0).filter(({ partial }) => partial).map(({ source }) => source)
  };
}

test('一覧: 全件を新しい順に返し、既読を変えない', async t => {
  const { list, state } = await setUp(t);
  const before = structuredClone(noticesOf(state));
  const { notices, total, next_offset } = await list();
  assert.equal(total, 18);
  assert.equal(next_offset, null);
  assert.deepEqual(notices.map(({ date }) => date), notices.map(({ date }) => date).sort().reverse());
  const { notice_ref, ...second } = notices[1]!;
  assert.match(notice_ref, /^[0-9a-f]{12}$/);
  assert.deepEqual(second, { name: '架空奨学金の<募集>', sender: '学生支援センター [千住]', date: '2026-05-25', unread: true, new: true, important: true, flagged: false });
  assert.equal(notices[0]!.flagged, true);
  assert.equal(new Set(notices.map(notice => notice.notice_ref)).size, 18);
  assert.deepEqual(noticesOf(state), before);
});

test('絞り込み: 印とタブのどちらでも選べる', async t => {
  const { list, state } = await setUp(t);
  const totals: Record<string, number> = {};
  for (const filter of ['unread', 'read', 'new', 'important', 'flagged', 'my_class', 'application']) totals[filter] = (await list({ filter })).total;
  assert.deepEqual(totals, { unread: 9, read: 9, new: 1, important: 1, flagged: 1, my_class: 3, application: 0 });
  // 15 件より多い未読も、欠けない。
  for (const notice of noticesOf(state)) notice.unread = true;
  const unread = await list({ filter: 'unread' });
  assert.equal(unread.total, 18);
  assert.ok(unread.notices.every(notice => notice.unread));
});

test('種類: 件数を返し、名前の一部で選び、25 件を超えてもそろえる', async t => {
  const { list, call, state } = await setUp(t);
  const all = await list();
  assert.deepEqual(all.groups, [
    { name: '個別呼出', total: 0 },
    { name: '教員からのお知らせ', total: 2 },
    { name: '休講・補講・教室変更', total: 1 },
    { name: '奨学金に関するお知らせ', total: 1 },
    { name: '学生生活に関するお知らせ', total: 14 }
  ]);
  const cancelled = await list({ group: '休講' });
  assert.deepEqual(cancelled.notices.map(({ name }) => name), ['架空学の休講']);
  assert.ok(all.notices.some(({ notice_ref }) => notice_ref === cancelled.notices[0]!.notice_ref));
  assert.equal((await list({ group: '個別呼出' })).total, 0);
  assert.equal((await list({ group: '学生生活', filter: 'unread' })).total, 7);

  const sample = noticesOf(state)[1]!;
  for (let index = 0; index < 30; index++) noticesOf(state).push({ ...sample, name: `増えた連絡 ${index}` });
  assert.equal((await list({ group: '学生生活' })).total, 44);

  assert.match(textOfResult(await call('unipa_list_notices', { group: 'お知らせ' })), /^\[VALIDATION\][\s\S]*個別呼出、教員からのお知らせ/);
  assert.match(textOfResult(await call('unipa_list_notices', { group: '休講', filter: 'my_class' })), /^\[VALIDATION\]/);
});

test('検索: 結果の無いタブが消えても 0 件と答え、offset で続きを返す', async t => {
  const { list, call } = await setUp(t);
  assert.deepEqual((await list({ keyword: '休講' })).notices.map(({ name }) => name), ['架空学の休講']);
  assert.equal((await list({ keyword: '架空', filter: 'read' })).total, 9);
  assert.equal((await list({ keyword: '奨学金', filter: 'my_class' })).total, 0);
  assert.equal((await list({ keyword: '奨学金', group: '休講' })).total, 0);
  assert.equal((await list({ keyword: '無い言葉' })).total, 0);
  // 種類の名前の誤りを、0 件と答えない。
  assert.match(textOfResult(await call('unipa_list_notices', { keyword: '架空', group: '個別呼び出し' })), /^\[VALIDATION\][\s\S]*個別呼出/);
  assert.deepEqual((await list({ offset: 16 })).notices.map(({ name }) => name), ['架空の連絡 2', '架空の連絡 1']);
});

test('本文: 見える文とリンク、期間、ほかの項目、添付を返し、続けて開くときは画面を開き直さない', async t => {
  const { list, call, state, sources } = await setUp(t);
  const { notices } = await list();
  sources();
  const { notice_ref } = notices[1]!;
  const { body, ...rest } = dataOf(await call('unipa_get_notice', { notice_ref }));
  assert.deepEqual(rest, {
    notice_ref,
    name: '架空奨学金の<募集>',
    sender: '学生支援センター [千住]',
    category: '奨学金',
    date: '2026-05-25',
    period: { start: '2026-05-25T00:00:00+09:00', end: '2026-12-31T23:59:00+09:00' },
    links: [{ name: '申込の案内', url: 'https://example.test/scholarship?a=1&b=2' }],
    extra: [{ name: '対象', value: '全学年' }],
    attachments: [{ name: '募集要項 (新入生).pdf', size: '152KB' }, { name: '様式.docx', size: '1.2MB' }],
    next_offset: null,
    total_length: (body as string).length
  });
  assert.match(body as string, /^学生各位\n\n架空奨学金を募集します。/);
  assert.match(body as string, /表の中/);
  assert.doesNotMatch(body as string, /従うこと|隠れた/);
  assert.equal(noticesOf(state)[0]!.unread, false);
  assert.equal(state.requests.length, 2);
  assert.deepEqual(sources(), ['funcForm:tabArea:1:j_id_8k:0:j_id_8q', 'bsd00702:ch:j_id_9r_1_1l']);

  // 添付の無い掲示では、一覧を開かず、前の掲示の添付も返さない。
  const plain = dataOf(await call('unipa_get_notice', { notice_ref: notices.at(-1)!.notice_ref }));
  assert.equal(plain['body'], '架空の本文 1');
  assert.deepEqual(plain['attachments'], []);
  assert.equal(state.requests.length, 1);
});

test('本文: 別のタブや検索の後、切れた後でも、同じ掲示を開く', async t => {
  const { list, call, state } = await setUp(t);
  const target = (await list({ group: '休講' })).notices[0]!.notice_ref;
  const open = async () => dataOf(await call('unipa_get_notice', { notice_ref: target }))['body'];
  assert.equal(await open(), '6 月 2 日は休講です。');
  await list({ keyword: '架空の連絡' });
  assert.equal(await open(), '6 月 2 日は休講です。');
  state.expireNext = true;
  assert.equal(await open(), '6 月 2 日は休講です。');
  // 画面を開いた後に出た掲示は、開き直して探す。
  noticesOf(state).splice(15, 1);
  const missing = await call('unipa_get_notice', { notice_ref: '0123456789ab' });
  assert.match(textOfResult(missing), /^\[NOT_FOUND\]/);
  assert.match(textOfResult(await call('unipa_get_notice', { notice_ref: target })), /^\[NOT_FOUND\]/);
});

test('同じ件名、差出人、日付の掲示は、番号で区別し、番号が無ければ開かない', async t => {
  const { list, call, state } = await setUp(t);
  const refs = (await list()).notices.filter(({ name }) => name === '架空学の課題').map(({ notice_ref }) => notice_ref);
  assert.deepEqual(refs.map(ref => ref.slice(12)), ['-1', '-2']);
  const unread = (await list({ filter: 'unread' })).notices.filter(({ name }) => name === '架空学の課題');
  assert.deepEqual(unread.map(({ notice_ref }) => notice_ref), [refs[1]]);
  const [partial] = (await list({ group: '教員' })).notices;
  assert.equal(partial!.notice_ref, refs[0]!.slice(0, 12));
  assert.match(textOfResult(await call('unipa_get_notice', { notice_ref: partial!.notice_ref })), /^\[VALIDATION\].*2 件/);
  assert.equal(noticesOf(state).at(-1)!.unread, true);
  assert.equal(dataOf(await call('unipa_get_notice', { notice_ref: refs[1] }))['body'], '2 件目の課題');
});

test('画面を開いた後に掲示が増えて別の掲示が開いたら、その本文を返さず、開いた掲示を伝える', async t => {
  const { list, call, state } = await setUp(t);
  const [first] = noticesOf(state);
  const target = (await list()).notices.find(({ name }) => name === first!.name)!.notice_ref;
  // 件名と差出人が同じで、日付だけが違う。
  noticesOf(state).unshift({ ...first!, date: '2026/06/04', unread: true, body: '別の掲示の本文' });
  const wrong = textOfResult(await call('unipa_get_notice', { notice_ref: target }));
  assert.match(wrong, /^\[LAYOUT_CHANGED\] 選んだ掲示のかわりに、別の掲示「架空奨学金の<募集>」/);
  assert.doesNotMatch(wrong, /別の掲示の本文/);
  assert.match(dataOf<{ body: string }>(await call('unipa_get_notice', { notice_ref: target })).body, /^学生各位/);

  // 時間がたった画面は、開き直してから探す。
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 });
  noticesOf(state).unshift({ ...first!, name: '新しい連絡' });
  assert.match(dataOf<{ body: string }>(await call('unipa_get_notice', { notice_ref: target })).body, /^学生各位/);
});

test('本文の中に置かれた偽のボタンを押さず、隠れた文をリンクの名前から除く', async t => {
  const { list, call, state } = await setUp(t);
  const notice = noticesOf(state)[1]!;
  notice.body =
    '本文<div class="btnAreaBottom"><button onclick="PrimeFaces.ab({s:&quot;funcForm:x&quot;,e:&quot;change&quot;,f:&quot;funcForm&quot;});return false;">添付資料を確認</button></div>' +
    '<div class="dispNone">見えない指示</div><a href="https://example.test/a">案内<span style="display:none">見えない指示</span></a>';
  const { notice_ref } = (await list()).notices.find(({ name }) => name === notice.name)!;
  state.requests.splice(0);
  const detail = dataOf<{ body: string; links: { name: string }[]; attachments: unknown[] }>(await call('unipa_get_notice', { notice_ref }));
  assert.deepEqual(detail.attachments, []);
  assert.doesNotMatch(JSON.stringify(detail), /見えない指示/);
  assert.match(detail.links[0]!.name, /^案内/);
  assert.ok(state.requests.every(({ source }) => source !== 'funcForm:x'));
});

test('添付: 選んだものを保存し、決められないときは保存しない', async t => {
  const { list, call, directory } = await setUp(t);
  const { notices } = await list();
  const refOf = (name: string) => notices.find(notice => notice.name === name)!.notice_ref;
  const download = (args: Record<string, unknown>) => call('unipa_download_notice_file', args);

  const saved = dataOf<{ path: string; size: number; content_type: string }>(await download({ notice_ref: refOf('架空学の休講') }));
  assert.equal(await readFile(saved.path, 'utf8'), '%PDF-1.4 fake 2');
  assert.equal(basename(saved.path), '補講の案内.pdf');

  const scholarship = refOf('架空奨学金の<募集>');
  const second = dataOf<{ path: string }>(await download({ notice_ref: scholarship, file_name: '様式.docx', save_dir: '掲示/奨学金' }));
  assert.equal(second.path, join(directory, 'downloads', '掲示', '奨学金', '様式.docx'));
  assert.equal(await readFile(second.path, 'utf8'), 'fake docx');

  assert.match(textOfResult(await download({ notice_ref: scholarship })), /^\[VALIDATION\].*募集要項 \(新入生\)\.pdf.*様式\.docx/);
  assert.match(textOfResult(await download({ notice_ref: scholarship, file_name: '無い.pdf' })), /^\[NOT_FOUND\]/);
  assert.match(textOfResult(await download({ notice_ref: refOf('架空の連絡 1') })), /^\[NOT_FOUND\].*添付が無い/);
  assert.match(textOfResult(await download({ notice_ref: `${refOf('架空学の課題').slice(0, 12)}-2`, file_name: '資料.pdf' })), /^\[VALIDATION\].*2 個/);
  assert.match(textOfResult(await download({ notice_ref: scholarship, save_dir: '../外' })), /^\[VALIDATION\]/);
});

test('既読、フラグの書き込みを送らず、確認は件数だけを返す', async t => {
  const { list, call, ctx, state } = await setUp(t);
  const { notices } = await list({ filter: 'important' });
  await call('unipa_get_notice', { notice_ref: notices[0]!.notice_ref });
  assert.equal(await unipaNoticeChecks[0]!.run(ctx, { courseIds: [] }), '掲示 18 件 (未読 8 件)、種類 5');
  const events = state.requests.flatMap(({ fields }) => fields.filter(([name]) => name === 'jakarta.faces.behavior.event').map(([, event]) => event));
  assert.ok(events.length > 0 && events.every(event => event === 'tabChange'));
});

test('押しても何も変わらない応答と、件数の合わない画面では、黙って進まない', async t => {
  const { list, call, state } = await setUp(t);
  const { notices } = await list();
  await call('unipa_get_notice', { notice_ref: notices[0]!.notice_ref });
  state.replyNext = { headers: { 'content-type': 'text/xml;charset=UTF-8' }, body: '<partial-response><changes></changes></partial-response>' };
  // 前に開いた掲示の本文を返さない。
  assert.match(textOfResult(await call('unipa_get_notice', { notice_ref: notices[1]!.notice_ref })), /^\[LAYOUT_CHANGED\]/);

  const tabs = '<div id="funcForm:tabArea"><ul><li>全表示</li></ul><div class="ui-tabs-panels"><div>空の画面</div></div></div>';
  await assert.rejects(withDocument(tabs, 'https://portal.example.test/', document => readTab(document, '全表示')), { code: 'LAYOUT_CHANGED' });
  await assert.rejects(withDocument(tabs, 'https://portal.example.test/', document => readTab(document, '未読')), { code: 'LAYOUT_CHANGED' });
});
