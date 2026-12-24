import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { fillComposeForm, findSent, parseOutbox } from '../src/webclass/compose.ts';
import { COURSE_ID, fakeId, OTHER_COURSE_ID } from './fake-webclass/data.ts';
import { html } from './fake-webclass/http.ts';
import type { FakeWebClass } from './fake-webclass/index.ts';
import { composeDate } from './fake-webclass/routes/compose.ts';
import { ACCEPT, connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

const ARGS = { course_id: COURSE_ID, to: ['99ZZ001', '9901'], subject: '質問 & お願い', message: '架空 先生\n\n<b>質問</b>があります。😀' };

const editor = (fake: FakeWebClass, method: string, mode = 'editmsg') =>
  fake.requests.filter(request => request.method === method && request.path.endsWith('msg_editor.php') && request.query.get('msgappmode') === mode);

async function operations(directory: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(directory, 'state', 'operations.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>);
}

test('承諾の後に 1 回だけ送り、送信済箱で確かめる', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const path = join(directory, '図.txt');
  await writeFile(path, '架空の中身');
  let sentBeforeAnswer = -1;
  const { client, asked } = await connectClient(t, ctx, () => {
    sentBeforeAnswer = fake.requests.filter(request => request.path.endsWith('msg_editor.php')).length;
    return ACCEPT;
  });
  // 前の道具で別の授業に入り、送る授業のページは覚えてある。
  await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } });
  await client.callTool({ name: 'webclass_get_course', arguments: { course_id: OTHER_COURSE_ID } });
  const data = dataOf(await client.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, attachment_path: path } }));

  assert.equal(sentBeforeAnswer, 0);
  assert.deepEqual(asked, [
    'WebClass のメッセージを送る。送ると取り消せない。\n授業: 架空学概論(1X)\n宛先 (2 人): 99ZZ001, 9901\n件名: 質問 & お願い\n' +
      `添付: 図.txt (15 バイト、${path})\n本文 (ここから最後まで):\n${ARGS.message}`
  ]);
  assert.equal(editor(fake, 'POST').length, 1);
  const [delivered] = fake.state.compose.delivered;
  assert.deepEqual(
    { ...delivered, attachment: [delivered?.attachment?.fileName, delivered?.attachment?.data.toString()] },
    { courseId: COURSE_ID, to: '99ZZ001,9901', subject: ARGS.subject, message: ARGS.message.replaceAll('\n', '\r\n'), attachment: ['図.txt', '架空の中身'] }
  );
  assert.equal(data['verified'], true);
  assert.deepEqual(data['attachment'], { name: '図.txt', size: 15 });
  assert.match(String(data['note']), /2 人だが、送信済箱で見つかったのは 1 行/);
  assert.equal(data['response_text'], undefined);

  const log = await operations(directory);
  const course = { operation: 'webclass_send_message', courseId: COURSE_ID, courseName: '架空学概論(1X)' };
  assert.deepEqual(log.map(({ time: _, files, ...line }) => [line, (files as { name: string }[])[0]?.name]), [
    [{ ...course, result: 'pending' }, '図.txt'],
    [{ ...course, result: 'done' }, '図.txt']
  ]);
  assert.doesNotMatch(JSON.stringify(log), /質問/);
});

test('承諾の後、送る前に取り消されたら送らない', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const { client, asked } = await connectClient(t, ctx, ACCEPT);
  const abort = new AbortController();
  // 取り消しの知らせは、この要求の応答より先に届く。
  fake.routes.unshift(({ method, query }) => {
    if (method === 'GET' && query.get('msgappmode') === 'editmsg') abort.abort();
    return undefined;
  });
  await assert.rejects(client.callTool({ name: 'webclass_send_message', arguments: ARGS }, { signal: abort.signal }));
  // 呼び出しは 1 つずつ進むので、次の結果が返れば、前の呼び出しは終わっている。
  await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } });
  assert.deepEqual([asked.length, editor(fake, 'GET').length, editor(fake, 'POST').length], [1, 1, 0]);
  assert.deepEqual(await operations(directory), []);
});

test('送信中に取り消された後、同じ宛先と件名で送ろうとしたら、確認の文で知らせる', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const { client, asked } = await connectClient(t, ctx, () => (asked.length === 1 ? ACCEPT : { action: 'decline' }));
  const abort = new AbortController();
  fake.routes.unshift(({ method, query }) => {
    if (method === 'POST' && query.get('msgappmode') === 'editmsg') abort.abort();
    return undefined;
  });
  await assert.rejects(client.callTool({ name: 'webclass_send_message', arguments: ARGS }, { signal: abort.signal }));
  const send = async (more = {}) => {
    assert.match(textOfResult(await client.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, ...more } })), /^\[CONFIRMATION_REQUIRED\]/);
    return asked.at(-1)!;
  };
  assert.match(await send(), /\n注意: 同じ宛先と件名のメッセージを、直前に送っている \(\d\d-\d\d \d\d:\d\d\)。.*\n授業: /);
  // 宛先の一部だけ、本文だけを変えたときも知らせる。
  assert.match(await send({ to: ['99zz001'], message: '別の文' }), /直前に送っている/);
  assert.doesNotMatch(await send({ to: ['9902'] }), /直前に/);
  assert.doesNotMatch(await send({ subject: '別の件名' }), /直前に/);
  assert.doesNotMatch(asked[0]!, /直前に/);
  assert.equal(editor(fake, 'POST').length, 1);
  assert.deepEqual((await operations(directory)).map(line => line['result']), ['pending', 'done']);
});

test('直前の送信を知らせていない承諾では、2 通目を送らない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const send = async (confirmation_token?: string) =>
    textOfResult(await client.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, ...(confirmation_token && { confirmation_token }) } }));
  const token = (text: string) => /confirmation_token="([^"]+)"/.exec(text)![1]!;
  const [first, second] = [token(await send()), token(await send())];
  assert.match(await send(first), /"verified":true/);
  assert.match(await send(second), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(editor(fake, 'POST').length, 1);
  // 知らせた後の承諾なら送る。
  const warned = await send();
  assert.match(warned, /直前に送っている/);
  assert.match(await send(token(warned)), /"verified":true/);
  assert.equal(editor(fake, 'POST').length, 2);
});

test('断られたら送らない。クライアントが確認の画面に対応していなければトークンを求める', async t => {
  const declined = await createWorld(t);
  const { client } = await connectClient(t, declined.ctx, { action: 'decline' });
  assert.match(textOfResult(await client.callTool({ name: 'webclass_send_message', arguments: ARGS })), /^\[CONFIRMATION_REQUIRED\]/);
  assert.equal(editor(declined.fake, 'POST').length, 0);

  const { fake, ctx } = await createWorld(t);
  const { client: plain } = await connectClient(t, ctx);
  const send = (more = {}) => plain.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, ...more } });
  const token = async () => /confirmation_token="([^"]+)"/.exec(textOfResult(await send()))![1]!;
  assert.match(textOfResult(await send({ confirmation_token: await token(), to: ['99ZZ002'] })), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(editor(fake, 'POST').length, 0);
  const confirmation_token = await token();
  const data = dataOf(await send({ confirmation_token, to: ARGS.to }));
  assert.equal(data['verified'], true);
  assert.match(textOfResult(await send({ confirmation_token })), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(editor(fake, 'POST').length, 1);
});

test('添付は ~/ で始まるパスでも渡せ、確認の文には開いた先を出す', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const home = process.env['HOME'];
  process.env['HOME'] = directory;
  t.after(() => (home === undefined ? delete process.env['HOME'] : (process.env['HOME'] = home)));
  await writeFile(join(directory, 'a.txt'), '架空の中身');
  const { client, asked } = await connectClient(t, ctx, ACCEPT);
  const data = dataOf(await client.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, attachment_path: '~/a.txt' } }));
  assert.deepEqual(data['attachment'], { name: 'a.txt', size: 15 });
  assert.ok(asked[0]!.includes(join(directory, 'a.txt')));
  assert.equal(fake.state.compose.delivered[0]?.attachment?.data.toString(), '架空の中身');
});

test('隠しファイル、隠しフォルダー、アプリのデータの中のファイルは、リンク越しでも添付しない', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const { client, asked } = await connectClient(t, ctx, ACCEPT);
  await mkdir(join(directory, '.ssh'));
  await writeFile(join(directory, '.ssh', 'id_kakuu'), '架空の鍵');
  await writeFile(join(directory, '.env'), '架空の値');
  await symlink(join(directory, '.ssh', 'id_kakuu'), join(directory, 'report.pdf'));
  const attach = async (path: string) =>
    textOfResult(await client.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, attachment_path: path } }));
  for (const path of [
    join(directory, '.ssh', 'id_kakuu'),
    `${directory}/sub/../.env`,
    join(directory, 'report.pdf'),
    '/Users/kakuu/Library/Keychains/login.keychain-db',
    '/users/kakuu/library/Cookies/Cookies.binarycookies',
    '/System/Volumes/Data/Users/kakuu/Library/Cookies/a'
  ]) {
    assert.match(await attach(path), /^\[VALIDATION\] 隠しファイル/, path);
  }
  // iCloud Drive は、ふつうの書類の置き場所。
  assert.match(await attach('/Users/kakuu/Library/Mobile Documents/com~apple~CloudDocs/a.pdf'), /無いか、読めない/);
  assert.deepEqual([asked.length, fake.requests.length], [0, 0]);
});

test('確認の後に添付のファイルが変わったら送らない', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const path = join(directory, 'a.txt');
  await writeFile(path, '前');
  const { client } = await connectClient(t, ctx, async () => {
    await writeFile(path, '後');
    return ACCEPT;
  });
  const result = await client.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, attachment_path: path } });
  assert.match(textOfResult(result), /^\[CONFIRMATION_INVALID\]/);
  assert.equal(editor(fake, 'POST').length, 0);
});

test('送信済箱に無ければ verified: false と、送り直さないことを返す', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  fake.state.compose.listed = false;
  // 前に送った同じ件名のメッセージを、今送ったものと取り違えない。
  fake.state.compose.outbox.push({ id: fakeId('前'), courseId: COURSE_ID, to: '架空 先生', subject: ARGS.subject, date: composeDate() });
  const { client } = await connectClient(t, ctx, ACCEPT);
  const data = dataOf(await client.callTool({ name: 'webclass_send_message', arguments: ARGS }));
  assert.deepEqual([data['verified'], data['outbox'], data['response_text']], [false, [], '受け付けました。']);
  assert.match(String(data['note']), /送り直さずに、ブラウザーの送信済箱で確かめる/);
  assert.equal((await operations(directory)).at(-1)?.['result'], 'uncertain');
  assert.equal(editor(fake, 'POST').length, 1);

  // 送った後に送信済箱を読めないときも、誤りにしない。
  let sent = false;
  fake.routes.unshift(request => {
    if (request.path.endsWith('msg_editor.php') && request.method === 'POST') sent = true;
    return sent && request.query.get('msgappmode') === 'outbox' ? html('<p>別の画面</p>') : undefined;
  });
  assert.equal(dataOf(await client.callTool({ name: 'webclass_send_message', arguments: ARGS }))['verified'], false);
  assert.equal(editor(fake, 'POST').length, 2);
});

test('送信済箱: 0 件と読めない画面を分け、読めなければ送らない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx, ACCEPT);
  const sent = { id: fakeId('前'), courseId: COURSE_ID, to: '架空 先生', subject: '前の件名', date: '26/04/01 09:00' };
  fake.state.compose.outbox.push(sent, { ...sent, id: fakeId('前の前') });
  await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } });
  const { html: page, url } = await ctx.info.get('/webclass/msg_editor.php?msgappmode=outbox');
  const [first] = await parseOutbox(page, url);
  assert.deepEqual(first, { id: sent.id, to: sent.to, subject: sent.subject, date: '2026-04-01T09:00:00+09:00' });
  // 添付の欄に、同じメッセージへのリンクがあるとき。
  const attached = page.replace(/(<td nowrap><span class="dimgray">)(<\/span>)/, `$1<a href="/webclass/msg_down.php?uomsgid=${sent.id}">図</a>$2`);
  assert.notEqual(attached, page);
  assert.equal((await parseOutbox(attached, url)).length, 2);
  assert.deepEqual(await parseOutbox(page.replace(/<table id="MsgBox">[\s\S]*<\/table>/, '').replace('name="num_cboxes" value="2"', 'name="num_cboxes" value="0"'), url), []);

  const broken = [
    '<p>別の画面</p>',
    page.replace('MsgListTable', 'Other'),
    page.replace(/<table id="MsgBox">[\s\S]*<\/table>/, ''),
    page.replace('>件名<', '>題<'),
    page.replaceAll('uomsgid=', 'id='),
    page.replace('</tr></table></td>', '<td></td></tr></table></td>'),
    page.replace('name="num_cboxes" value="2"', 'name="num_cboxes" value="3"')
  ];
  let body = '';
  fake.routes.unshift(request => (request.query.get('msgappmode') === 'outbox' ? html(body) : undefined));
  for (body of broken) {
    assert.notEqual(body, page);
    assert.match(textOfResult(await client.callTool({ name: 'webclass_send_message', arguments: ARGS })), /^\[LAYOUT_CHANGED\]/, String(broken.indexOf(body)));
  }
  assert.equal(editor(fake, 'POST').length, 0);
});

test('照合は、増えた行のうち、件名が同じで、送った後の日付のものだけを取る', () => {
  const sentAt = Date.parse('2026-12-01T10:00:30+09:00');
  const row = (id: string, subject: string, date: string | null) => ({ id, to: '架空 先生', subject, date });
  const before = [row('a', '題 名', '2026-12-01T10:00:00+09:00')];
  const after = [
    ...before,
    row('b', '題  名', '2026-12-01T10:00:00+09:00'),
    row('c', '別の題', '2026-12-01T10:00:00+09:00'),
    row('d', '題 名', '2026-11-30T10:00:00+09:00'),
    row('e', '題 名', null)
  ];
  assert.deepEqual(findSent(before, after, '題 名', sentAt).map(({ id }) => id), ['b']);
});

test('結果が分からないときは OPERATION_UNCERTAIN とし、送り直さない', async t => {
  for (const effect of ['drop', 500] as const) {
    const { fake, ctx, directory } = await createWorld(t);
    const { client, asked } = await connectClient(t, ctx, ACCEPT);
    fake.state.faults.push({ method: 'POST', path: /msg_editor/, effect });
    const result = await client.callTool({ name: 'webclass_send_message', arguments: ARGS });
    assert.match(textOfResult(result), /^\[OPERATION_UNCERTAIN\]/);
    assert.equal(editor(fake, 'POST').length, 1);
    assert.deepEqual((await operations(directory)).map(line => line['result']), ['pending', 'uncertain']);
    fake.state.faults.length = 0;
    const before = asked.length;
    await client.callTool({ name: 'webclass_send_message', arguments: ARGS });
    assert.match(asked[before]!, /直前に送っている \(\d\d-\d\d \d\d:\d\d、届いたかは確かめられていない\)/);
  }
});

test('フォームが知っている形と違えば送らない', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const { client } = await connectClient(t, ctx, ACCEPT);
  await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } });
  const page = await ctx.info.get('/webclass/msg_editor.php?msgappmode=editmsg');
  const message = { courseId: COURSE_ID, to: ['9901'], subject: '題', message: '文' };
  assert.equal((await fillComposeForm(page.html, page.url, message)).entries.length, 11);

  const changes: [string, string][] = [
    ['name="withmail" value="true"', 'name="withmail" value="false"'],
    ['</form>', '<input type="hidden" name="extra" value="1"></form>'],
    ['</form>', '<input type="hidden" name="to" value=""></form>'],
    ['<input type="file" name="attachment">', ''],
    ['<input type="text" name="subject" value="">', '<input type="text" name="subject" value="書きかけ">'],
    ["method='post'", "method='get'"],
    ['enctype="multipart/form-data"', ''],
    ['msgappmode=editmsg', 'msgappmode=other'],
    ["name='condition'", "name='other'"]
  ];
  for (const [from, to] of changes) {
    const changed = page.html.replace(from, to);
    assert.notEqual(changed, page.html);
    await assert.rejects(fillComposeForm(changed, page.url, message), { name: 'UnwcError' }, to);
  }
  // 別の授業のフォーム。
  await assert.rejects(fillComposeForm(page.html, page.url, { ...message, courseId: OTHER_COURSE_ID }), /送る元の授業/);

  fake.routes.unshift(request =>
    request.query.get('msgappmode') === 'editmsg' && request.method === 'GET' ? html(page.html.replace(...changes[1]!)) : undefined
  );
  assert.match(textOfResult(await client.callTool({ name: 'webclass_send_message', arguments: ARGS })), /^\[UNSUPPORTED_PAGE\]/);
  assert.equal(editor(fake, 'POST').length, 0);
  assert.deepEqual(await operations(directory), []);
});

test('正しくない宛先、件名、添付では、確認も通信もしない', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const { client, asked } = await connectClient(t, ctx, ACCEPT);
  await writeFile(join(directory, 'empty.txt'), '');
  const pipe = join(directory, 'pipe');
  if (process.platform !== 'win32') execFileSync('mkfifo', [pipe]);
  // u の印が無い検査では、\p が「p」などの文字になり、正しい件名まで断られる。
  const schema = (await client.listTools()).tools.find(tool => tool.name === 'webclass_send_message')?.inputSchema;
  assert.doesNotMatch(JSON.stringify(schema), /\\p\{|\(\?/);
  const wrong = [
    { to: [] },
    { to: ['架空 先生'] },
    { to: ['9901,9902'] },
    { to: ['yamada'] },
    { to: ['99zz001', '99ZZ001'] },
    { to: Array.from({ length: 11 }, (_, index) => String(9900 + index)) },
    { subject: ' ' },
    { subject: '題\n宛先: 9902' },
    { subject: '題\u202e名' },
    { message: '\n' },
    { message: '文\u001b[2J' },
    { message: '文\r別の文' },
    { message: 'あ'.repeat(3001) },
    { attachment_path: pipe },
    { attachment_path: 'a.txt' },
    { attachment_path: directory },
    { attachment_path: join(directory, 'empty.txt') },
    { attachment_path: join(directory, 'none.txt') }
  ];
  for (const more of wrong) {
    const result = await client.callTool({ name: 'webclass_send_message', arguments: { ...ARGS, ...more } });
    assert.equal(result.isError, true, JSON.stringify(more).slice(0, 60));
  }
  assert.deepEqual([asked.length, fake.requests.length], [0, 0]);
});
