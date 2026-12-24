import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { resolveSaveDirectory, safeFileName } from '../src/http/files.ts';
import { COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { html, jsRedirect, pageJump } from './fake-webclass/http.ts';
import type { FakeReply } from './fake-webclass/http.ts';
import { connectClient, createWorld, dataOf, temporaryDirectory, textOfResult } from './helpers.ts';

interface Saved {
  path: string;
  size: number;
  content_type: string;
}

async function setUp(t: TestContext) {
  const world = await createWorld(t);
  const { client } = await connectClient(t, world.ctx);
  return {
    ...world,
    downloads: world.ctx.config.downloadDir,
    download: (args: Record<string, string>) => client.callTool({ name: 'webclass_download_file', arguments: args })
  };
}

const ATTACHMENT = `/webclass/file_down.php?${new URLSearchParams({
  target_type: 'attach',
  file: 'abc.pdf',
  contents_id: fakeId('第1回 スライド'),
  file_name: '第1回 配布資料.pdf'
})}`;

test('webclass_download_file: 資料の添付を、file_down.php から本体へたどって保存する', async t => {
  const { fake, downloads, download } = await setUp(t);
  const file = fake.state.files.byName.get('第1回 配布資料.pdf')!;
  const saved = dataOf<Saved>(await download({ url: ATTACHMENT }));
  assert.deepEqual(saved, { path: join(downloads, '第1回 配布資料.pdf'), size: file.data.length, content_type: 'application/pdf' });
  assert.ok(file.data.equals(await readFile(saved.path)));

  // 同じ名前があれば、上書きせずに名前を変える。
  const again = dataOf<Saved>(await download({ url: fake.baseUrl + ATTACHMENT }));
  assert.equal(again.path, join(downloads, '第1回 配布資料 (2).pdf'));

  const named = dataOf<Saved>(await download({ url: ATTACHMENT, save_dir: '架空学/第1回', file_name: '../資料.pdf' }));
  assert.equal(named.path, join(downloads, '架空学', '第1回', '_資料.pdf'));
});

test('webclass_download_file: file_down.php が、本体を返すか、スクリプトで本体へ移しても保存する', async t => {
  const { fake, download } = await setUp(t);
  const file = fake.state.files.byName.get('第1回 配布資料.pdf')!;
  const body = `/webclass/download.php/${encodeURIComponent('第1回 配布資料.pdf')}`;
  const text = { headers: { 'content-type': 'text/plain' }, body: '架空の文' };
  const replies = [
    { reply: { headers: { 'content-type': file.contentType }, body: file.data }, size: file.data.length },
    { reply: jsRedirect(body), size: file.data.length },
    { reply: jsRedirect('/webclass/download.php/memo.txt'), size: Buffer.byteLength(text.body) },
    { reply: html(`<a href="${body.slice('/webclass/'.length)}">保存</a>`), size: file.data.length }
  ];
  let reply = replies[0]!.reply;
  fake.routes.splice(1, 0, ({ path }) => (path === '/webclass/file_down.php' ? reply : path.endsWith('/memo.txt') ? text : undefined));
  for (const [index, expected] of replies.entries()) {
    reply = expected.reply;
    assert.equal(dataOf<Saved>(await download({ url: ATTACHMENT })).size, expected.size, String(index));
  }
  // 本体でなく、ほかの画面へのリンクなら開かない。
  reply = html('<a href="/webclass/logout.php?next=download.php">保存</a>');
  assert.match(textOfResult(await download({ url: ATTACHMENT })), /^\[LAYOUT_CHANGED\]/);
  assert.ok(fake.requests.every(({ path }) => path !== '/webclass/logout.php'));
});

test('webclass_download_file: 資料の PDF と音声の URL を受け付ける', async t => {
  const { fake, download } = await setUp(t);
  fake.routes.splice(1, 0, ({ path }) =>
    /\.pdf$|direct_download_inspector/.test(path) ? { headers: { 'content-type': 'application/octet-stream' }, body: '架空' } : undefined
  );
  const pdf = dataOf<Saved>(await download({ url: `/webclass/data/course/20/${COURSE_ID}/${fakeId('x')}/0a1b.pdf` }));
  assert.match(pdf.path, /\/0a1b\.pdf$/);
  const audio = dataOf<Saved>(await download({ url: '/webclass/inc/Views/Tools/direct_download_inspector.php/a.wav?tt=attach&download=0' }));
  assert.match(audio.path, /\/a\.wav$/);
});

test('webclass_download_file: 資料の HTML ファイルを保存し、画面なら保存しない', async t => {
  const { fake, downloads, download } = await setUp(t);
  const url = `/webclass/data/course/20/${COURSE_ID}/0a1b.html`;
  const refused = {
    誤りの画面: html('<html><head><title>エラー - WebClass</title></head><body>架空の誤り</body></html>'),
    別の画面: jsRedirect('/webclass/index.php'),
    空: html(''),
    読めない文字: { headers: { 'content-type': 'text/html' }, body: Buffer.from([0x3c, 0x70, 0x3e, 0x82, 0xa0]) },
    ログイン画面: html('<form name="login"><input name="username"><input name="val"></form>'),
    ログインへ戻す: pageJump()
  };
  let reply: FakeReply = html('');
  fake.routes.unshift(({ path }) => (path === url ? reply : undefined));
  for (const [what, page] of Object.entries(refused)) {
    reply = page;
    const result = textOfResult(await download({ url }));
    assert.match(result, what.startsWith('ログイン') ? /^\[SESSION_EXPIRED\]/ : /^\[UNSUPPORTED_PAGE\]/, what);
    assert.doesNotMatch(result, /架空の誤り/);
  }
  await assert.rejects(readdir(downloads), { code: 'ENOENT' });

  const body = '<html><head><meta charset="Shift_JIS"><title>WebClass の使い方</title></head><body>架空の文</body></html>';
  reply = html(body);
  const saved = dataOf<Saved>(await download({ url, file_name: '第1回.html' }));
  assert.deepEqual([saved.path, saved.content_type], [join(downloads, '第1回.html'), 'text/html']);
  assert.equal(await readFile(saved.path, 'utf8'), `\ufeff${body}`);
});

test('webclass_download_file: ファイルを返す URL でなければ、要求を送らずに断る', async t => {
  const { fake, downloads, download } = await setUp(t);
  const refused = [
    `/webclass/do_contents.php?reset_status=1&set_contents_id=${fakeId('中間試験')}`,
    '/webclass/logout.php',
    '/webclass/download.php/..%2flogout.php',
    '/webclass/download.php/../logout.php',
    '/webclass/data/..%2fmsg_editor.php/a.pdf',
    '/webclass/download.php/..%5cmsg_editor.php',
    `/webclass/course.php/${COURSE_ID}/my-reports/download?filename=a.pdf&file=1`,
    '/webclass/data/..%2flogout.html',
    '/webclass/data/course/20/x/page.php',
    '/webclass/data/course/page.php/a/%2e%2e/%2e%2e/%2e%2e/%2e%2e/do_contents.php',
    `/webclass/course.php/${COURSE_ID}/contents/${fakeId('中間試験')}/exec`,
    'https://example.test/webclass/download.php/a.pdf',
    'http://user:pass@127.0.0.1/webclass/download.php/a.pdf',
    'file:///etc/passwd'
  ];
  for (const url of refused) assert.match(textOfResult(await download({ url })), /^\[BLOCKED_URL\]/, url);
  assert.equal(fake.requests.length, 0);
  await assert.rejects(readdir(downloads), { code: 'ENOENT' });
});

test('webclass_download_file: HTML が返ったら、ファイルとして保存しない', async t => {
  const { fake, downloads, download } = await setUp(t);
  let reply = html('<html><body>このファイルは開けません。</body></html>');
  fake.routes.splice(1, 0, ({ path }) => (path.startsWith('/webclass/download.php/') ? reply : undefined));
  const url = '/webclass/download.php/a.pdf';
  const result = textOfResult(await download({ url }));
  assert.match(result, /^\[UNSUPPORTED_PAGE\]/);
  assert.doesNotMatch(result, /このファイルは/);
  reply = { body: '<!DOCTYPE html><p>形式の指定が無い画面</p>' };
  assert.match(textOfResult(await download({ url })), /^\[UNSUPPORTED_PAGE\]/);
  await assert.rejects(readdir(downloads), { code: 'ENOENT' });

  reply = { body: '%PDF-1.7 形式の指定が無いファイル' };
  assert.equal(dataOf<Saved>(await download({ url })).size, Buffer.byteLength('%PDF-1.7 形式の指定が無いファイル'));

  // 本体へのリンクが無い画面。
  assert.match(textOfResult(await download({ url: '/webclass/file_down.php?file_name=none' })), /^\[LAYOUT_CHANGED\]/);
});

test('webclass_download_file: セッションが切れていたら、ログインし直して本体を取る', async t => {
  const { fake, download } = await setUp(t);
  const url = `/webclass/download.php/${encodeURIComponent('第1回 配布資料.pdf')}`;
  dataOf(await download({ url }));
  fake.state.sessions.clear();
  const saved = dataOf<Saved>(await download({ url }));
  assert.equal(saved.size, fake.state.files.byName.get('第1回 配布資料.pdf')!.data.length);
});

test('保存先の外を指すフォルダーを断る', async t => {
  const outside = await temporaryDirectory(t);
  const { downloads, download, fake } = await setUp(t);
  await mkdir(downloads, { recursive: true });
  await symlink(outside, join(downloads, 'link'));
  for (const save_dir of ['..', 'a/../..', '/etc', '.hidden', 'a//b', 'a\\..\\b', 'CON', 'link', 'link/a']) {
    assert.match(textOfResult(await download({ url: ATTACHMENT, save_dir })), /^\[VALIDATION\]/, save_dir);
  }
  assert.equal(fake.requests.length, 0);
  assert.deepEqual(await readdir(outside), []);
  assert.equal(await resolveSaveDirectory(downloads, 'a/b'), join(downloads, 'a', 'b'));
});

test('Windows の予約名を避ける', () => {
  assert.equal(safeFileName('CON'), '_CON');
  assert.equal(safeFileName('nul.txt'), '_nul.txt');
  assert.equal(safeFileName('com1.tar.gz'), '_com1.tar.gz');
  assert.equal(safeFileName('console.txt'), 'console.txt');
});
