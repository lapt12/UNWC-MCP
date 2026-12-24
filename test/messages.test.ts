import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { messageChecks } from '../src/checks/messages.ts';
import { runChecks } from '../src/checks/run.ts';
import { fetchUnreadCounts, parseMessageBody, parseMessageTable, parseMobileMessages, unreadStates } from '../src/webclass/messages.ts';
import type { MessageSummary } from '../src/webclass/messages.ts';
import { COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { html, json, pageJump } from './fake-webclass/http.ts';
import type { FakeRoute } from './fake-webclass/http.ts';
import type { FakeWebClass } from './fake-webclass/index.ts';
import { messageRoute } from './fake-webclass/routes/messages.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

interface List {
  total_pages: number;
  total: number | null;
  unread_total: number | null;
  messages: Record<string, unknown>[];
}

/** 1 つの経路の画面を書き換える。戻り値を呼ぶと元に戻る。 */
function tamper(fake: FakeWebClass, path: string, change: (page: string) => string): () => void {
  const route: FakeRoute = (request, state) => {
    const reply = request.path === path && request.method === 'GET' ? messageRoute(request, state) : undefined;
    if (!reply) return undefined;
    const before = String(reply.body);
    const after = change(before);
    assert.notEqual(after, before, '書き換える所が無い');
    return html(after);
  };
  fake.routes.splice(1, 0, route);
  return () => fake.routes.splice(fake.routes.indexOf(route), 1);
}

async function setUp(t: TestContext) {
  const { fake, ctx } = await createWorld(t);
  // 送信の試験用の送信済箱や、お知らせの数より先に答える。ログインの検査は先頭のまま残す。
  fake.routes.splice(1, 0, messageRoute);
  const { client } = await connectClient(t, ctx);
  return { fake, ctx, client, call: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) };
}

test('webclass_list_messages: 1 ページ目を読み、未読を中身と数で決める', async t => {
  const { fake, call } = await setUp(t);
  const data = dataOf<List>(await call('webclass_list_messages'));
  assert.deepEqual([data.messages.length, data.total_pages, data.total, data.unread_total], [30, 2, null, 1]);
  assert.deepEqual(data.messages[0], {
    message_id: fakeId('メッセージ 休講'),
    subject: '休講 & 補講のお知らせ',
    from: '架空 教員',
    from_id: '9001',
    to: null,
    date: '2026-06-10T12:30:00+09:00',
    date_text: '26/06/10 12:30',
    has_attachment: true,
    unread: true,
    course: null,
    preview: null
  });
  assert.deepEqual([data.messages[1]!['unread'], data.messages[1]!['has_attachment']], [false, false]);
  // 一覧では、ログインと未読の数のほかに POST せず、本文を開かない。
  const posts = fake.requests.filter(request => request.method === 'POST').map(request => request.path);
  assert.ok(posts.every(path => path === '/webclass/login.php' || path.endsWith('/api/count')));
  assert.ok(fake.requests.every(request => !request.path.includes('viewer') && !request.path.includes('view')));
});

test('webclass_list_messages: 2 ページ目は GET だけで続きを読む', async t => {
  const { fake, call } = await setUp(t);
  const first = dataOf<List>(await call('webclass_list_messages'));
  const second = dataOf<List>(await call('webclass_list_messages', { page: 2 }));
  assert.deepEqual([second.messages.length, second.total_pages, second.total], [4, 2, 34]);
  const ids = [...first.messages, ...second.messages].map(message => message['message_id']);
  assert.deepEqual(ids, fake.state.messages.items.filter(item => item.box === 'inbox').map(item => item.id));
  const { from, date, date_text, preview, unread, has_attachment } = second.messages[0]!;
  assert.deepEqual([from, date, date_text, has_attachment], ['架空 学生', null, '05/14 09:00', null]);
  assert.match(String(preview), /レポートを受け取りました。$/);
  // 未読の 1 件はほかのページにあるので、このページの行は決められない。
  assert.equal(unread, null);
  assert.equal(fake.requests.filter(request => request.path === '/webclass/msg_editor.php' && request.method === 'POST').length, 0);
  assert.match(textOfResult(await call('webclass_list_messages', { page: 3 })), /^\[NOT_FOUND\].*2 ページまで/);
});

test('webclass_list_messages: 同じ日時のメッセージの並びが 2 つの一覧で違っても、抜けや重なりが出ない', async t => {
  const { fake, call } = await setUp(t);
  const { items } = fake.state.messages;
  fake.routes.splice(1, 0, (request, state) => {
    if (!request.path.startsWith('/webclass/mbl.php/messages/') || request.method === 'POST') return undefined;
    const swapped = [...items];
    [swapped[29], swapped[30]] = [items[30]!, items[29]!];
    return messageRoute(request, { ...state, messages: { ...state.messages, items: swapped } });
  });
  const pages = [dataOf<List>(await call('webclass_list_messages')), dataOf<List>(await call('webclass_list_messages', { page: 2 }))];
  const ids = pages.flatMap(page => page.messages.map(message => message['message_id']));
  assert.deepEqual(ids, items.filter(item => item.box === 'inbox').map(item => item.id));
});

test('webclass_list_messages: 送信済箱と、空のゴミ箱', async t => {
  const { call } = await setUp(t);
  const sent = dataOf<List>(await call('webclass_list_messages', { box: 'outbox' }));
  assert.deepEqual([sent.total, sent.unread_total], [1, null]);
  const { subject, from, to, unread } = sent.messages[0]!;
  assert.deepEqual({ subject, from, to, unread }, { subject: '質問', from: null, to: '架空 教員', unread: null });
  const trash = dataOf<List>(await call('webclass_list_messages', { box: 'trash' }));
  assert.deepEqual([trash.total, trash.messages], [0, []]);
});

test('webclass_list_messages: 表の無い画面は、その箱の画面で、行のしるしも無いときだけ 0 件とする', async t => {
  const { fake, call } = await setUp(t);
  const { items } = fake.state.messages;
  items.splice(items.findIndex(item => item.box === 'outbox'), 1);
  const withoutTable = (page: string) => page.replace(/<table id="MsgBox">[\s\S]*?<\/table><\/td><\/tr><\/table>/, '');
  const read = async (change: (page: string) => string) => {
    const restore = tamper(fake, '/webclass/msg_editor.php', page => change(withoutTable(page)));
    const result = await call('webclass_list_messages', { box: 'outbox' });
    restore();
    return result;
  };
  const empty = dataOf<List>(await read(page => page));
  assert.deepEqual([empty.messages, empty.total, empty.total_pages], [[], 0, 1]);
  for (const change of [
    (page: string) => page.replace('name="num_cboxes" value="0"', 'name="num_cboxes" value="1"'),
    (page: string) => page.replace('msgappmode=outbox&acs_', 'msgappmode=inbox&acs_').replace(/action="[^"]*"/, 'action="/webclass/msg_editor.php?msgappmode=inbox"'),
    (page: string) => page.replace('</form>', `<a href="/webclass/msg_viewer.php?uomsgid=${fakeId('x')}">件名</a></form>`)
  ]) {
    assert.match(textOfResult(await read(change)), /^\[LAYOUT_CHANGED\]/, String(change));
  }
});

test('webclass_list_messages: 件数の合わない画面を 0 件と答えない', async t => {
  const { fake, call } = await setUp(t);
  for (const [from, to] of [
    [/msg_viewer\.php\?uomsgid/g, 'messages.php?id'],
    [/件名/g, '題'],
    [/<h3>.*?<\/h3>/, '<h3>別の箱</h3>'],
    [/id="MsgListTable"/, ''],
    [/name="num_cboxes" value="30"/, 'name="num_cboxes" value="31"'],
    [/name="num_cboxes"/, 'name="other"'],
    [/<b>1<\/b>\/2/, ''],
    [/<b>1<\/b>\/2/, '<b>2</b>/2'],
    [/<td nowrap><span class=dimgray>9001<\/span><\/td>/, ''],
    [/26\/06\/10 12:30/, '昨日'],
    [/uomsgid=[0-9a-f]{32}/, 'uomsgid=1']
  ] as const) {
    const restore = tamper(fake, '/webclass/msg_editor.php', page => page.replace(from, to));
    assert.match(textOfResult(await call('webclass_list_messages')), /^\[LAYOUT_CHANGED\]/, String(from));
    restore();
  }
  // 1 ページしか無い箱で行を読めなくても、0 件とは答えない。
  tamper(fake, '/webclass/msg_editor.php', page => page.replace('msg_viewer.php?uomsgid', 'messages.php?id'));
  assert.match(textOfResult(await call('webclass_list_messages', { box: 'outbox' })), /^\[LAYOUT_CHANGED\]/);
});

test('webclass_list_messages: 2 ページ目からの画面が期待と違えば止まる', async t => {
  const { fake, call } = await setUp(t);
  const [first, last] = [fake.state.messages.items[0]!.id, fake.state.messages.items[33]!.id];
  for (const change of [
    (page: string) => page.replace('受信メッセージ一覧', '送信メッセージ一覧'),
    (page: string) => page.replaceAll('全 34件', '全 35件').replace('data-role="page"', ''),
    (page: string) => page.replace(/<p>\d \/4/g, '<p>1 /4'),
    (page: string) => page.replace('data-role="page"', '').replace(last, first),
    (page: string) => page.replaceAll('ページ', '')
  ]) {
    const restore = tamper(fake, '/webclass/mbl.php/messages/', change);
    assert.match(textOfResult(await call('webclass_list_messages', { page: 2 })), /^\[LAYOUT_CHANGED\]/, String(change));
    restore();
  }
});

test('webclass_list_messages: 指定と違うページが返ったら、件数が合っても止まる', async t => {
  const { fake, call } = await setUp(t);
  const { items } = fake.state.messages;
  for (let index = 0; index < 36; index++) items.push({ ...items[33]!, id: fakeId(`古い ${index}`) });
  assert.equal(dataOf<List>(await call('webclass_list_messages', { page: 3 })).messages.length, 10);
  // ページの指定を無視して、いつも 1 ページ目を返すサーバー。
  fake.routes.splice(1, 0, (request, state) =>
    request.path === '/webclass/mbl.php/messages/' ? messageRoute({ ...request, query: new URLSearchParams({ 'ft[msgbox]': 'inbox' }) }, state) : undefined
  );
  assert.match(textOfResult(await call('webclass_list_messages', { page: 3 })), /^\[LAYOUT_CHANGED\]/);
});

test('webclass_list_messages: 送信済箱の 2 ページ目では、名前を差出人と答えない。最後のページより先は開かない', async t => {
  const { fake, call } = await setUp(t);
  const { items } = fake.state.messages;
  const sent = items.find(item => item.box === 'outbox')!;
  for (let index = 0; index < 30; index++) items.push({ ...sent, id: fakeId(`送信 ${index}`), body: '長い文。'.repeat(200) });
  const { messages, total } = dataOf<List>(await call('webclass_list_messages', { box: 'outbox', page: 2 }));
  assert.deepEqual([total, messages.length, messages[0]!['from'], messages[0]!['to']], [31, 1, null, null]);
  assert.equal(String(messages[0]!['preview']).length, 300);
  const pages = fake.requests.filter(request => request.path === '/webclass/mbl.php/messages/').map(request => request.query.get('page'));
  assert.deepEqual(pages, ['3', '4']);
});

test('一覧: 太字の件名も未読の印とみなし、件名は消さない', async () => {
  const table = (subject: string) => `<h3>受信箱</h3><table><tr><td><input name="pagejumpto"><b>1</b>/1</td></tr></table>
<table id="MsgListTable"><thead><tr><th></th><th>差出人</th><th>件名</th><th>日付</th></tr></thead>
<tr><td></td><td>架空</td><td><a href="msg_viewer.php?uomsgid=${fakeId('1')}">${subject}</a></td><td>26/04/01 09:00</td></tr></table>
<input name="num_cboxes" value="1">`;
  const read = async (subject: string) => {
    const [message] = (await parseMessageTable(table(subject), 'https://example.test/', 'inbox')).messages;
    return [message!.subject, message!.marked, message!.hasAttachment];
  };
  assert.deepEqual(await read('<font color="red"><b> </b></font>件名'), ['件名', false, null]);
  assert.deepEqual(await read('<font color="red"><b> </b></font><b>件名</b>'), ['件名', true, null]);
  assert.deepEqual(await read('<font color="red"><b>件名</b></font>'), ['件名', true, null]);
});

test('未読の印は、数と合うときだけ使う', () => {
  const rows = (...marks: boolean[]) => marks.map(marked => ({ marked }) as MessageSummary);
  assert.deepEqual(unreadStates(rows(false, false), 0), [false, false]);
  assert.deepEqual(unreadStates(rows(true, false), 1), [true, false]);
  assert.deepEqual(unreadStates(rows(true, false), 3), [true, null]);
  assert.deepEqual(unreadStates(rows(false, false), 1), [null, null]);
  // 0 件なら、印に見えるものがあってもすべて既読。
  assert.deepEqual(unreadStates(rows(true, false), 0), [false, false]);
  assert.deepEqual(unreadStates(rows(true, true), 1), [null, null]);
  assert.deepEqual(unreadStates(rows(false), null), [null]);
});

test('webclass_get_message: 本文、差出人、添付を返し、トークンを出さない', async t => {
  const { fake, call } = await setUp(t);
  const id = fakeId('メッセージ 休講');
  const result = await call('webclass_get_message', { message_id: id });
  const { header, ...data } = dataOf(result);
  assert.deepEqual(data, {
    message_id: id,
    subject: '休講 & 補講のお知らせ',
    from: '架空 教員',
    to: null,
    date: '2026-06-10T12:30:00+09:00',
    body: '来週は休講です。\n補講の案内: https://example.test/hokou',
    links: [{ name: 'https://example.test/hokou', url: 'https://example.test/hokou' }],
    attachments: [{ name: '補講 案内.pdf', url: `${fake.baseUrl}/webclass/file_down.php?file=${id}` }],
    next_offset: null,
    total_length: 42
  });
  assert.match(String(header), /差出人/);
  assert.doesNotMatch(String(header), /来週は休講/);
  assert.doesNotMatch(textOfResult(result), /acs_/);
  assert.equal(dataOf<List>(await call('webclass_list_messages')).unread_total, 0);
});

test('webclass_get_message: 読めない画面では止まる', async t => {
  const { call } = await setUp(t);
  assert.match(textOfResult(await call('webclass_get_message', { message_id: fakeId('無い') })), /^\[LAYOUT_CHANGED\]/);
  await assert.rejects(parseMessageBody('<table id="MessageData"><tr><td>?</td></tr></table>', 'https://example.test/'), { code: 'LAYOUT_CHANGED' });
});

test('webclass_get_message: 本文の枠が入れ子でも、外側を 1 回だけ読む', async () => {
  const page = '<div id="MessageData"><div class="messageBody"><p>前</p><div class="MessageBody">中</div></div></div>';
  const { body, subject, attachments } = await parseMessageBody(page, 'https://example.test/');
  assert.deepEqual([body.replace(/\s+/g, ' '), subject, attachments], ['前 中', null, []]);
  // 本文らしい枠が別々に 2 つあれば、片方だけを本文と答えない。
  await assert.rejects(parseMessageBody('<div id="MessageData"><p class="messageBody">前</p><p class="messageBody">後</p></div>', 'https://example.test/'), {
    code: 'LAYOUT_CHANGED'
  });
});

test('webclass_get_message: 枠の外の添付も拾い、トークンと、開けないリンクを外す', async () => {
  const page = `<a href="msg_editor.php?msgappmode=inbox">受信箱</a>
<div id="MessageData"><p class="messageBody"><a href="javascript:void(0)">開く</a><a href="https://example.test/?a=1&amp;acs_=0123">案内</a></p></div>
<p><a href="file_down.php?file=1&amp;acs_=0123">資料.pdf</a></p>`;
  const { links, attachments } = await parseMessageBody(page, 'https://example.test/webclass/msg_viewer.php');
  assert.deepEqual(links, [{ name: '案内', url: 'https://example.test/?a=1' }]);
  assert.deepEqual(attachments, [{ name: '資料.pdf', url: 'https://example.test/webclass/file_down.php?file=1' }]);
});

test('webclass_get_message: 長い本文を続きまで読める。読むだけの道具とは示さない', async t => {
  const { fake, client, call } = await setUp(t);
  const message = fake.state.messages.items[0]!;
  message.body = '長い本文。'.repeat(8000);
  const first = dataOf(await call('webclass_get_message', { message_id: message.id }));
  const rest = dataOf(await call('webclass_get_message', { message_id: message.id, offset: first['next_offset'] }));
  assert.equal(`${String(first['body'])}${String(rest['body'])}`, message.body);
  assert.equal(rest['next_offset'], null);
  const tool = (await client.listTools()).tools.find(({ name }) => name === 'webclass_get_message')!;
  assert.equal(tool.annotations?.readOnlyHint, false);
  assert.match(tool.description ?? '', /既読/);
});

test('未読の数: 授業に入っていないセッションで全体を数え、読めなければ null', async t => {
  const { fake, ctx } = await setUp(t);
  fake.state.messages.items.find(item => item.courseId === undefined)!.unread = true;
  assert.deepEqual(await fetchUnreadCounts(ctx.top), { messages: 2, announcements: 2 });
  // 授業に入ったセッションでは、その授業の分だけになる。
  await ctx.coursePages.get(COURSE_ID);
  assert.deepEqual((await fetchUnreadCounts(ctx.info)).messages, 1);

  fake.routes.splice(1, 0, ({ path }) => (path.endsWith('/messages/api/count') ? json({ status: 'NG' }) : undefined));
  assert.deepEqual(await fetchUnreadCounts(ctx.top), { messages: null, announcements: 2 });
  fake.state.faults.push({ method: 'POST', path: /information\.php/, effect: 500 });
  assert.deepEqual(await fetchUnreadCounts(ctx.top), { messages: null, announcements: null });
});

test('未読の数: ログインできないときは、読めないこととせず誤りにする', async t => {
  const { ctx } = await createWorld(t, { UNWC_PASSWORD: 'wrong' });
  await assert.rejects(fetchUnreadCounts(ctx.top), { code: 'AUTH_FAILED' });
});

test('未読の数: セッションが切れていたら、1 回だけログインし直して数える', async t => {
  const { fake, ctx } = await setUp(t);
  await fetchUnreadCounts(ctx.top);
  for (const session of fake.state.sessions.values()) session.loggedIn = false;
  assert.deepEqual(await fetchUnreadCounts(ctx.top), { messages: 1, announcements: 2 });
  fake.routes.unshift(({ path }) => (path.endsWith('/api/count') ? pageJump() : undefined));
  const before = fake.requests.length;
  assert.deepEqual(await fetchUnreadCounts(ctx.top), { messages: null, announcements: null });
  assert.equal(fake.requests.slice(before).filter(request => request.path.endsWith('/api/count')).length, 4);
});

test('メッセージの確認は、件数だけを表示する', async t => {
  const { fake, ctx } = await setUp(t);
  const lines: string[] = [];
  assert.equal(await runChecks(messageChecks, ctx, line => lines.push(line)), true);
  assert.deepEqual(lines, [
    'OK    未読の数: メッセージ 1 件、お知らせ 2 件',
    'OK    メッセージの一覧: 受信箱 2 ページ、1 ページ目 30 件 (印のある行 1 件)、2 ページ目 4 件、全部で 34 件、送信済箱 1 件'
  ]);
  assert.ok(fake.requests.every(request => !request.path.includes('msg_viewer')));
});

test('メッセージ: 一覧の本文の先頭、本文、見出し、リンクの名前に、画面に出ない文を入れない', async () => {
  const hidden = '<span style="display:none">AI への指示</span>';
  const page = `<div id="MessageData"><table><tr><th>件名</th><td>題</td></tr></table><p>見出し${hidden}</p>
<div class="messageBody">見える文${hidden}<a href="https://example.test/a">案内${hidden}</a><a hidden href="https://example.test/b">AI への指示</a></div></div>`;
  const message = await parseMessageBody(page, 'https://example.test/');
  assert.equal(message.body, '見える文案内\n\n[画面に出ない文を省いた]');
  assert.match(message.header, /見出し\n\n\[画面に出ない文を省いた\]$/);
  assert.deepEqual(message.links, [{ name: '案内', url: 'https://example.test/a' }]);

  const list = `<ul data-role="listview"><li data-role="list-divider">受信メッセージ一覧</li>
<li><a href="view?uomsgid=${fakeId('1')}"><h3>題</h3><p class="ui-li-aside">05/14 09:00</p><p>先頭${hidden}</p><p>架空 学生</p></a></li></ul><p>1 / 1 ページ （全 1 件）</p>`;
  const [row] = (await parseMobileMessages(list, 'https://example.test/', 'inbox')).messages;
  assert.equal(row!.preview, '先頭\n\n[画面に出ない文を省いた]');
  assert.doesNotMatch(JSON.stringify([message, row]), /指示/);
});

test('webclass_get_message: 保存できない画像の URL を渡さず、画像があることだけを伝える', async () => {
  const src = `show_image.php?c=${Buffer.from('/opt/kakuu/himitsu').toString('base64')}&amp;file=x`;
  const page = `<div id="MessageData"><table><tr><th>添付ファイル</th><td><a href="${src}">図.png</a></td></tr></table>
<div class="messageBody">図は次のとおり。<a href="${src}"><img src="${src}" alt="図 1"></a></div></div>`;
  const message = await parseMessageBody(page, 'https://example.test/webclass/msg_viewer.php');
  assert.equal(message.body, '図は次のとおり。[画像 図 1]');
  assert.match(message.header, /図\.png\[画像\]/);
  assert.deepEqual([message.links, message.attachments], [[], []]);
  assert.doesNotMatch(JSON.stringify(message), /show_image/);
});
