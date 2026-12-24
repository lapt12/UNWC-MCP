import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { UnwcError } from '../src/errors.ts';
import type { UnwcErrorCode } from '../src/errors.ts';
import { withDocument } from '../src/html/dom.ts';
import { collectForm } from '../src/html/form.ts';
import { findJsRedirect, isLoginPage, USER_AGENT } from '../src/http/client.ts';
import type { WebClassClient } from '../src/http/client.ts';
import { fileNameFromHeader, safeFileName } from '../src/http/files.ts';
import { toMobile } from '../src/webclass/mobile.ts';
import { COURSE_ID, fakeId, OTHER_COURSE_ID } from './fake-webclass/data.ts';
import { field, html, json, jsRedirect, pageJump, redirect } from './fake-webclass/http.ts';
import type { FakeReply, UploadedFile } from './fake-webclass/http.ts';
import type { FakeWebClass } from './fake-webclass/index.ts';
import { createWorld } from './helpers.ts';

const TOP = '/webclass/index.php';

const rejectsWith = (promise: Promise<unknown>, code: UnwcErrorCode, message?: RegExp) =>
  assert.rejects(promise, error => {
    assert.ok(error instanceof UnwcError, String(error));
    assert.equal(error.code, code, error.message);
    if (message) assert.match(error.message, message);
    return true;
  });

const count = (fake: FakeWebClass, method: string, path: string) =>
  fake.requests.filter(request => request.method === method && request.path === path).length;

/** ログインした後だけに出る、試験用の画面を足す。 */
function serve(fake: FakeWebClass, pages: Record<string, () => FakeReply>): void {
  fake.routes.splice(1, 0, request => pages[`${request.method} ${request.path}`]?.());
}

test('スマートフォン用の画面への移動は、幅の狭い端末のときの script だけから読む', async () => {
  const to = async (body: string) => {
    const seen: string[] = [];
    const client = { get: async (url: string) => (seen.push(url), { url, html: '' }) };
    await toMobile(client as unknown as WebClassClient, { url: 'https://example.test/webclass/txtbk_frame.php?a=1', html: body });
    return seen;
  };
  const jump = `if($(window).width() < 767) {\n  location.href='/webclass/mbl.php/textbooks/?rnd=1&set_contents_id=2';\n}`;
  const target = 'https://example.test/webclass/mbl.php/textbooks/?rnd=1&set_contents_id=2';
  assert.deepEqual(await to(`<head><script>var a = 1;</script><script>${jump}</script></head><frameset></frameset>`), [target]);
  assert.deepEqual(await to(`<script>${jump.replaceAll("'", '"').replaceAll('&', '&amp;')}</script>`), [target]);
  for (const body of ['<p>本文</p>', `<p>${jump}</p>`, `<script>if (ng) { location.href='a.php'; }</script>`, `<script>location.href='a.php';</script>`]) {
    assert.deepEqual(await to(body), [], body);
  }
});

test('最初に使うときにだけログインし、隠し項目を含むフォームを送る', async t => {
  const { fake, ctx } = await createWorld(t);
  assert.equal(fake.requests.length, 0);
  const page = await ctx.info.get(TOP);
  assert.match(page.html, /参加しているコース/);
  await ctx.info.get(TOP);

  const logins = fake.requests.filter(request => request.method === 'POST');
  assert.equal(logins.length, 1);
  const [login] = logins;
  assert.deepEqual(
    login!.fields.map(([name]) => name),
    ['useragent', 'language', 'token', 'username', 'val', 'login']
  );
  assert.equal(field(login!, 'useragent'), USER_AGENT);
  assert.match(login!.headers['user-agent'] ?? '', /^Mozilla\/5\.0 .* unwc-mcp\/\d/);
  assert.ok(fake.requests.every(request => request.headers.connection === 'close'));
  // ログインの後は、JavaScript と 302 の両方を追ってトップに着く。
  assert.deepEqual(fake.requests.slice(0, 4).map(request => `${request.method} ${request.path}`), [
    'GET /webclass/login.php',
    'POST /webclass/login.php',
    'GET /webclass/',
    `GET ${TOP}`
  ]);
});

test('ログインに失敗したら、どのセッションも同じ認証情報で試し直さない', async t => {
  const { fake, ctx } = await createWorld(t, { UNWC_PASSWORD: 'wrong-password' });
  await rejectsWith(ctx.info.get(TOP), 'AUTH_FAILED');
  const sent = fake.requests.length;
  await rejectsWith(ctx.info.get(TOP), 'AUTH_FAILED');
  await rejectsWith(ctx.material.get(TOP), 'AUTH_FAILED');
  await rejectsWith(ctx.attempt.post('/webclass/x.php', new URLSearchParams()), 'AUTH_FAILED');
  assert.equal(fake.requests.length, sent);
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 1);
});

test('ログインの結果に移動の指示が無ければ、成功とみなさない', async t => {
  const { fake, ctx } = await createWorld(t);
  fake.routes.unshift(request => (request.method === 'POST' ? html('<p>しばらくお待ちください</p>') : undefined));
  await rejectsWith(ctx.info.get(TOP), 'AUTH_FAILED');
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 1);
});

test('通信の失敗でログインできないときは、認証情報を拒まれたことにしない', async t => {
  const { fake, ctx } = await createWorld(t);
  fake.state.faults.push({ method: 'POST', path: /login\.php/, effect: 'drop' });
  await rejectsWith(ctx.info.get(TOP), 'HTTP_ERROR');
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 1);
  assert.match((await ctx.info.get(TOP)).html, /参加しているコース/);
});

test('認証情報が無ければ、要求を送らない', async t => {
  const { fake, ctx } = await createWorld(t, { UNWC_USERNAME: '' });
  await rejectsWith(ctx.info.get(TOP), 'NO_CREDENTIALS');
  assert.equal(fake.requests.length, 0);
});

test('GET でセッションが切れていたら、1 回だけログインし直して取り直す', async t => {
  const { fake, ctx } = await createWorld(t);
  await ctx.info.get(TOP);
  fake.state.sessions.clear();
  assert.match((await ctx.info.get(TOP)).html, /参加しているコース/);
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 2);
});

test('ログインし直しても開けないページは SESSION_EXPIRED にし、くり返さない', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, { 'GET /webclass/closed.php': pageJump });
  await rejectsWith(ctx.info.get('/webclass/closed.php'), 'SESSION_EXPIRED');
  assert.equal(count(fake, 'GET', '/webclass/closed.php'), 2);
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 2);
  // ログインそのものは成功しているので、ほかのページは開ける。
  assert.match((await ctx.info.get(TOP)).html, /参加しているコース/);
});

test('POST でセッションが切れていたら、送り直さない', async t => {
  const { fake, ctx } = await createWorld(t);
  await ctx.attempt.get(TOP);
  fake.state.sessions.clear();
  await rejectsWith(ctx.attempt.post('/webclass/submit.php', new URLSearchParams({ a: '1' })), 'SESSION_EXPIRED');
  assert.equal(count(fake, 'POST', '/webclass/submit.php'), 1);
});

test('受験のセッションを保つ間は、切れてもログインし直さず、次の POST も送らない', async t => {
  const { fake, ctx } = await createWorld(t);
  await ctx.attempt.get(TOP);
  ctx.attempt.holdSession();
  assert.match((await ctx.attempt.get(TOP)).html, /参加しているコース/);
  fake.state.sessions.clear();
  await rejectsWith(ctx.attempt.get(TOP), 'SESSION_EXPIRED');
  await rejectsWith(ctx.attempt.post('/webclass/submit.php', new FormData()), 'SESSION_EXPIRED');
  await rejectsWith(ctx.attempt.getJson('/webclass/api.php'), 'SESSION_EXPIRED');
  assert.equal(count(fake, 'POST', '/webclass/submit.php'), 0);
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 1);

  ctx.attempt.releaseSession();
  assert.match((await ctx.attempt.get(TOP)).html, /参加しているコース/);
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 2);
});

test('POST は、切断、5xx、307、読めない応答のどれでもやり直さない', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, {
    'POST /webclass/307.php': () => redirect('/webclass/other.php', 307),
    'POST /webclass/pdf.php': () => ({ headers: { 'content-type': 'application/pdf' }, body: 'x' }),
    'POST /webclass/away.php': () => redirect('https://example.com/'),
    'POST /webclass/421.php': () => ({ status: 421, headers: { 'content-type': 'text/html' }, body: '' }),
    'POST /webclass/lost.php': () => redirect('/webclass/missing.php'),
    'POST /webclass/then-expired.php': () => redirect('/webclass/step.php'),
    'GET /webclass/step.php': pageJump
  });
  await ctx.attempt.get(TOP);
  fake.state.faults.push({ method: 'POST', path: /drop\.php/, effect: 'drop' }, { method: 'POST', path: /500\.php/, effect: 500 });
  for (const name of ['drop', '500', '307', 'pdf', 'away', 'lost', 'then-expired']) {
    await rejectsWith(ctx.attempt.post(`/webclass/${name}.php`, new FormData()), 'OPERATION_UNCERTAIN');
    assert.equal(count(fake, 'POST', `/webclass/${name}.php`), 1, name);
  }
  assert.equal(count(fake, 'POST', '/webclass/other.php'), 0);
  // fetch は、421 を受けると自分で POST を送り直すことがある。
  for (const body of [new FormData(), new URLSearchParams({ a: '1' })]) await rejectsWith(ctx.attempt.post('/webclass/421.php', body), 'HTTP_ERROR');
  assert.equal(count(fake, 'POST', '/webclass/421.php'), 2);
});

test('断られた POST は、届いていない誤りとして返す', async t => {
  const { fake, ctx } = await createWorld(t);
  await ctx.attempt.get(TOP);
  await rejectsWith(ctx.attempt.post('/webclass/none.php', new FormData()), 'NOT_FOUND');
  await fake.close();
  await rejectsWith(ctx.attempt.post('/webclass/none.php', new FormData()), 'HTTP_ERROR', /ECONNREFUSED/);
});

test('つながった後に経路が切れた POST は、届いていないとみなさない', async t => {
  const { ctx } = await createWorld(t);
  await ctx.attempt.get(TOP);
  let syscall = 'read';
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'EHOSTUNREACH', syscall }) });
  });
  await rejectsWith(ctx.attempt.post('/webclass/submit.php', new FormData()), 'OPERATION_UNCERTAIN', /EHOSTUNREACH/);
  syscall = 'connect';
  await rejectsWith(ctx.attempt.post('/webclass/submit.php', new FormData()), 'HTTP_ERROR', /EHOSTUNREACH/);
});

test('POST の応答の移動は GET で追う', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, {
    'POST /webclass/save.php': () => redirect('/webclass/a.php', 303),
    'GET /webclass/a.php': () => html(`<script>alert('受け取った'); location.href='/webclass/b.php?acs_=01234567';</script>`),
    'GET /webclass/b.php': () => html('<p>保存した</p>')
  });
  const page = await ctx.attempt.post('/webclass/save.php', new URLSearchParams({ a: '1' }));
  assert.match(page.html, /保存した/);
  assert.equal(new URL(page.url).pathname, '/webclass/b.php');
  // 途中の画面にしか出ない知らせも読める。
  assert.equal(page.passed?.length, 1);
  assert.match(page.passed[0]!.html, /受け取った/);
});

test('GET は、通信の失敗と 5xx だけを 2 回までやり直す', async t => {
  const { fake, ctx } = await createWorld(t);
  await ctx.info.get(TOP);
  const before = count(fake, 'GET', TOP);
  fake.state.faults.push({ path: /index\.php/, effect: 'drop' }, { path: /index\.php/, effect: 503 });
  assert.match((await ctx.info.get(TOP)).html, /参加しているコース/);
  assert.equal(count(fake, 'GET', TOP) - before, 3);

  fake.state.faults.push({ path: /index\.php/, effect: 'drop', times: 3 });
  await rejectsWith(ctx.info.get(TOP), 'HTTP_ERROR');
  assert.equal(count(fake, 'GET', TOP) - before, 6);

  await rejectsWith(ctx.info.get('/webclass/none.php'), 'NOT_FOUND');
  assert.equal(count(fake, 'GET', '/webclass/none.php'), 1);
});

test('リダイレクトは 8 回まで追う', async t => {
  const { fake, ctx } = await createWorld(t);
  let hops = 0;
  let limit = 8;
  serve(fake, {
    'GET /webclass/loop.php': () => {
      if (hops === limit) return html('<p>着いた</p>');
      return hops++ % 2 === 0 ? redirect('/webclass/loop.php') : jsRedirect('/webclass/loop.php');
    }
  });
  assert.match((await ctx.info.get('/webclass/loop.php')).html, /着いた/);
  hops = 0;
  limit = 9;
  await rejectsWith(ctx.info.get('/webclass/loop.php'), 'HTTP_ERROR', /多すぎる/);
});

test('JavaScript の移動は、短いページの script の中の代入だけを追う', () => {
  const base = new URL('https://example.test/webclass/x.php');
  const find = (body: string) => findJsRedirect(body, base)?.href;
  assert.equal(find(`<script>location.href="\\/webclass\\/?acs_=0a1b2c3d"</script>`), 'https://example.test/webclass/?acs_=0a1b2c3d');
  assert.equal(find(`<script>top.location = 'a.php?b=1&amp;c=2';</script>`), 'https://example.test/webclass/a.php?b=1&c=2');
  assert.equal(find(`<a onclick="location.href='a.php'">次へ</a>`), undefined);
  assert.equal(find(`<script>opener.location.href="a.php"; var url = ''; location.href=url; f("toolbar=no,location=no");</script>`), undefined);
  assert.equal(find(`<script>location.href="a.php"</script>${' '.repeat(3000)}`), undefined);
  // ページの中の移動と、戻る指示では、今の画面を捨てない。
  assert.equal(find(`<script>alert('断られた'); location.href="javascript:history.back()"</script>`), undefined);
  assert.equal(find(`<script>location.href="#top"</script>`), undefined);
  assert.equal(find(`<!-- <script>location.href="a.php"</script> --><script>location.href="b.php"</script>`), 'https://example.test/webclass/b.php');
  const phone = `<script>if ($(window).width() < 767) { location.href='/webclass/mbl.php/questions/?a=1'; }</script>`;
  assert.equal(find(`<html><head>${phone}</head><frameset rows="40,*"><frame name="answer" src="dqstn_answer.php"></frameset></html>`), undefined);
  // 関数、if、連結の中は、必ず動くとは限らないか、行き先が分からない。
  for (const script of [
    `function back() { location.href='a.php'; }`,
    `if (ng) location.href='a.php';`,
    `if (ng)\n  location.href='a.php';`,
    `if (ok) { f(); } else location.href='a.php';`,
    `$(function () { location.href='a.php'; });`,
    `// location.href='a.php'`,
    `/*\nlocation.href='a.php'\n*/`,
    `var s = "; location.href='a.php'";`,
    `location.href='a.php?id=' + id;`,
    `location.replace('a.php');`
  ]) {
    assert.equal(find(`<script>${script}</script>`), undefined, script);
  }
  for (const script of [
    `<!--\nlocation.href='a.php';\n//-->`,
    `function f() { return "}"; }\nwindow.top.location.href="a.php".replace(/&amp;/g,"&");`,
    `alert('送った'); location.href = "a.php"`
  ]) {
    assert.equal(find(`<script>${script}</script>`), 'https://example.test/webclass/a.php', script);
  }
  assert.equal(isLoginPage('<form name="login"><input name="val">'), true);
  const started = performance.now();
  assert.equal(isLoginPage('<form '.repeat(1_000_000)), false);
  assert.ok(performance.now() - started < 5000, '壊れたタグが並ぶ HTML で止まらない');
  assert.equal(isLoginPage('<form name="login_x"><input name="value">'), false);
  assert.equal(isLoginPage('<textarea>&lt;form name="login">&lt;input name="val"></textarea>'), false);
});

test('副作用のある URL と外の URL を開かず、そのためのログインもしない', async t => {
  const { fake, ctx } = await createWorld(t);
  const id = fakeId('第1回 スライド');
  const blocked = [
    '/webclass/logout.php',
    '/webclass//logout.php',
    '/webclass/%6cogout.php',
    '/webclass/%6cogout.php/%zz',
    '/webclass/LogOut.php;a=1',
    '/webclass/;a=1/logout.php',
    '/webclass;a=1/logout.php',
    `${fake.baseUrl}//webclass/logout.php`,
    `/webclass//do_contents.php?reset_status=1&set_contents_id=${id}`,
    `/webclass;a=1/Do_Contents.php/x?reset_status=1&set_contents_id=${id}`,
    '/webclass/x%2f..%2flogout.php',
    '/webclass/mbl.php/logout',
    `blob:${fake.baseUrl}/webclass/index.php`,
    '/webclass/x/../logout.php?acs_=1',
    `/webclass/course.php/${COURSE_ID}/logout`,
    `/webclass/course.php/${COURSE_ID}/contents/${id}/exec`,
    `/webclass/course.php/${COURSE_ID}/contents/${id}/exec;a=1`,
    '/webclass/user.php/switchLanguage?language=ENGLISH',
    `/webclass/do_contents.php?set_contents_id=${id}`,
    `/webclass/do_contents.php?reset_status=1&set_contents_id=${id}`,
    'https://example.com/webclass/index.php',
    `${fake.baseUrl.replace('127.0.0.1', '127.0.0.1.example.com')}/webclass/index.php`,
    fake.baseUrl.replace('//', '//user:pass@')
  ];
  for (const client of [ctx.info, ctx.material]) for (const url of blocked) await rejectsWith(client.get(url), 'BLOCKED_URL');
  // info は、許すと言われても教材を開かない。
  await rejectsWith(ctx.info.get(`/webclass/do_contents.php?reset_status=1&set_contents_id=${id}`, { openContent: true }), 'BLOCKED_URL');
  for (const path of ['textbook.php', 'qstn_frame.php', 'loadit.php', 'mbl.php/bbs/', 'mbl.php/textbooks/']) await rejectsWith(ctx.info.get(`/webclass/${path}`), 'BLOCKED_URL');
  await rejectsWith(ctx.material.get(`/webclass/do_contents.php?set_contents_id=${id}`, { openContent: true }), 'BLOCKED_URL');
  await rejectsWith(ctx.attempt.get(`/webclass/do_contents.php?reset_status=1&set_contents_id=${id}`), 'BLOCKED_URL');
  // 終える移動として許しても、開き直す印か始める印があれば開かない。受験のほかのセッションには効かない。
  for (const mark of ['reset_status=1', 'start_from_show_info=true']) {
    await rejectsWith(ctx.attempt.get(`/webclass/do_contents.php?${mark}&set_contents_id=${id}`, { leaveContent: true }), 'BLOCKED_URL');
  }
  for (const client of [ctx.top, ctx.info, ctx.material]) await rejectsWith(client.get(`/webclass/do_contents.php?set_contents_id=${id}`, { leaveContent: true }), 'BLOCKED_URL');
  await rejectsWith(ctx.attempt.post('https://example.com/', new FormData()), 'BLOCKED_URL');
  // 提出や受験の開始は、読み取りのセッションから送れない。
  for (const [client, path] of [
    [ctx.info, `show_info.php?set_contents_id=${id}`],
    [ctx.top, `show_info.php?set_contents_id=${id}`],
    [ctx.top, `course.php/${COURSE_ID}/`],
    [ctx.material, 'dqstn_answer.php'],
    [ctx.material, 'mbl.php/questions/api'],
    [ctx.attempt, 'logout.php']
  ] as const) {
    await rejectsWith(client.post(`/webclass/${path}`, new FormData()), 'BLOCKED_URL');
  }
  assert.equal(fake.requests.length, 0);
});

test('種類を確かめた教材は、openContent で開ける', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, { 'GET /webclass/do_contents.php': () => html('<p>中身</p>') });
  // 説明画面の「開始」の後に移される URL には、reset_status が無い。
  const started = `/webclass/do_contents.php?set_contents_id=${fakeId('第1回 スライド')}&start_from_show_info=true`;
  assert.match((await ctx.material.get(started, { openContent: true })).html, /中身/);
  await rejectsWith(ctx.material.get(started), 'BLOCKED_URL');
  const url = `/webclass/do_contents.php?reset_status=1&set_contents_id=${fakeId('第1回 スライド')}`;
  assert.match((await ctx.material.get(url, { openContent: true })).html, /中身/);
  assert.match((await ctx.attempt.get(url, { openContent: true })).html, /中身/);
});

test('教材を開く GET は、届いたおそれがあればやり直さない', async t => {
  const { fake, ctx } = await createWorld(t);
  const path = '/webclass/do_contents.php';
  const url = `${path}?reset_status=1&set_contents_id=${fakeId('第1回 スライド')}`;
  await ctx.attempt.get(TOP);
  for (const effect of ['drop', 503] as const) {
    fake.state.faults.push({ path: /do_contents/, effect });
    const before = count(fake, 'GET', path);
    await rejectsWith(ctx.attempt.get(url, { openContent: true }), 'OPERATION_UNCERTAIN');
    assert.equal(count(fake, 'GET', path) - before, 1);
  }

  // 開いた後で切れたときも、開き直さない。
  serve(fake, { [`GET ${path}`]: () => redirect('/webclass/step.php'), 'GET /webclass/step.php': pageJump });
  const before = count(fake, 'GET', path);
  await rejectsWith(ctx.attempt.get(url, { openContent: true }), 'OPERATION_UNCERTAIN');
  assert.equal(count(fake, 'GET', path) - before, 1);
});

test('教材を開いた後の画面が取れなければ、開けたか分からないと伝える', async t => {
  const { fake, ctx } = await createWorld(t);
  const path = '/webclass/do_contents.php';
  const url = `${path}?reset_status=1&set_contents_id=${fakeId('第1回 スライド')}`;
  let next = '';
  let hops = 0;
  serve(fake, { [`GET ${path}`]: () => jsRedirect(next), 'GET /webclass/loop.php': () => redirect(`/webclass/loop.php?n=${hops++}`) });
  const cases: [next: string, code: UnwcErrorCode, message: RegExp][] = [
    ['/webclass/none.php', 'OPERATION_UNCERTAIN', /ページが見つからない: \/webclass\/none\.php/],
    ['/webclass/loop.php', 'OPERATION_UNCERTAIN', /リダイレクトが多すぎる/],
    // 説明画面へ移されたのなら、まだ利用回数を使っていない。
    ['/webclass/show_frame.php', 'NOT_FOUND', /show_frame/],
    ['/webclass/logout.php', 'BLOCKED_URL', /副作用/]
  ];
  for (const [index, [to, code, message]] of cases.entries()) {
    next = to;
    await rejectsWith(ctx.attempt.get(url, { openContent: true }), code, message);
    assert.equal(count(fake, 'GET', path), index + 1);
  }
});

test('途中で教材を開いた GET も、開き直さない', async t => {
  const { fake, ctx } = await createWorld(t);
  const path = '/webclass/do_contents.php';
  const url = `${path}?reset_status=1&set_contents_id=${fakeId('第1回 スライド')}`;
  let next = redirect('/webclass/step.php');
  serve(fake, {
    'GET /webclass/start.php': () => jsRedirect(url),
    [`GET ${path}`]: () => next,
    'GET /webclass/step.php': pageJump
  });
  // 別の画面から移されて開き、その後で切れた。
  await rejectsWith(ctx.material.get('/webclass/start.php', { openContent: true }), 'OPERATION_UNCERTAIN', /セッションが切れた/);
  assert.equal(count(fake, 'GET', path), 1);
  // 開く URL 自身へ戻され続ける。
  next = redirect(url);
  await rejectsWith(ctx.material.get(url, { openContent: true }), 'OPERATION_UNCERTAIN', /もう一度開く/);
  assert.equal(count(fake, 'GET', path), 2);
});

test('移動の先が生の UTF-8 で書かれていても、正しく追う', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, {
    'GET /webclass/raw.php': () => redirect(Buffer.from('/webclass/named.php?file_name=資料.pdf').toString('latin1')),
    'GET /webclass/named.php': () => html('<p>着いた</p>')
  });
  const page = await ctx.material.get('/webclass/raw.php');
  assert.equal(new URL(page.url).searchParams.get('file_name'), '資料.pdf');
});

test('教材を開く前に切れていたら、ログインし直して開く', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, { 'GET /webclass/do_contents.php': () => html('<p>中身</p>') });
  await ctx.material.get(TOP);
  fake.state.sessions.clear();
  const url = `/webclass/do_contents.php?reset_status=1&set_contents_id=${fakeId('第1回 スライド')}`;
  assert.match((await ctx.material.get(url, { openContent: true })).html, /中身/);
});

test('受験では、確認した教材から別の教材へ移されたら開かない', async t => {
  const { fake, ctx } = await createWorld(t);
  const [id, other] = [fakeId('第1回 スライド'), fakeId('別の教材')];
  serve(fake, { 'GET /webclass/do_contents.php': () => redirect(`/webclass/do_contents.php?reset_status=1&set_contents_id=${id}&set_contents_id=${other}`) });
  await rejectsWith(ctx.attempt.get(`/webclass/do_contents.php?reset_status=1&set_contents_id=${id}`, { openContent: true }), 'OPERATION_UNCERTAIN', /別の教材へ移された/);
  assert.equal(count(fake, 'GET', '/webclass/do_contents.php'), 1);
});

test('資料から受験の画面へ移されたら、開く前に止める', async t => {
  const { fake, ctx } = await createWorld(t);
  let next = '';
  serve(fake, { 'GET /webclass/do_contents.php': () => jsRedirect(next) });
  const url = `/webclass/do_contents.php?reset_status=1&set_contents_id=${fakeId('第1回 スライド')}`;
  for (const path of ['/webclass/qstn_frame.php', '/webclass/dqstn_answer.php', '/webclass/mbl.php/questions/']) {
    next = `${path}?set_contents_id=${fakeId('別の教材')}`;
    await rejectsWith(ctx.material.get(url, { openContent: true }), 'BLOCKED_URL', /受験の画面/);
    assert.equal(count(fake, 'GET', path), 0);
  }
});

/** WebClass でない、外のサーバー。届いた要求のヘッダーを覚える。 */
async function startOutside(t: TestContext) {
  const seen: { url: string; cookie: string | undefined }[] = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url ?? '', cookie: request.headers.cookie });
    if (request.url === '/moved') return void response.writeHead(302, { location: '/data.json' }).end();
    if (request.url === '/away') return void response.writeHead(302, { location: 'https://example.com/data.json' }).end();
    response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'outside=1' }).end('{"a":1}');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { seen, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('外へ移されても追わず、Cookie を送らない', async t => {
  const outside = await startOutside(t);
  const { fake, ctx } = await createWorld(t);
  serve(fake, {
    'GET /webclass/http.php': () => redirect(`${outside.origin}/steal`),
    'GET /webclass/js.php': () => jsRedirect(`${outside.origin}/steal`),
    'GET /webclass/to-logout.php': () => redirect('/webclass/logout.php')
  });
  await rejectsWith(ctx.info.get('/webclass/http.php'), 'BLOCKED_URL');
  await rejectsWith(ctx.info.get('/webclass/js.php'), 'BLOCKED_URL');
  await rejectsWith(ctx.info.get('/webclass/to-logout.php'), 'BLOCKED_URL');
  assert.deepEqual(outside.seen, []);
  assert.equal(count(fake, 'GET', '/webclass/logout.php'), 0);
});

test('外の部品は、許したホストだけから Cookie なしで取る', async t => {
  const outside = await startOutside(t);
  const { ctx } = await createWorld(t, { UNWC_ASSET_HOSTS: 'cdn.example.test, 127.0.0.1' });
  await ctx.attempt.get(TOP);
  const media = await ctx.attempt.getMedia(`${outside.origin}/moved`);
  assert.equal(media.data.toString(), '{"a":1}');
  assert.equal(media.contentType, 'application/json');
  await rejectsWith(ctx.attempt.getMedia(`${outside.origin}/away`), 'BLOCKED_URL');
  assert.deepEqual(outside.seen.map(({ cookie }) => cookie), [undefined, undefined, undefined]);

  const strict = await createWorld(t, { UNWC_ASSET_HOSTS: 'cdn.example.test' });
  await rejectsWith(strict.ctx.attempt.getMedia(`${outside.origin}/data.json`), 'BLOCKED_URL');
  await rejectsWith(strict.ctx.attempt.getMedia('http://cdn.example.test/a.json'), 'BLOCKED_URL');
  assert.equal(outside.seen.length, 3);
});

test('WebClass の画像は、Cookie つきで取る', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, { 'GET /webclass/show_image.php': () => ({ headers: { 'content-type': 'image/png' }, body: Buffer.from([1, 2, 3]) }) });
  const media = await ctx.attempt.getMedia('/webclass/show_image.php?c=1');
  assert.deepEqual([...media.data], [1, 2, 3]);
  await rejectsWith(ctx.attempt.getMedia(TOP), 'UNSUPPORTED_PAGE');
});

test('要求は 3 つのセッションを通じて 1 つずつ、間をあけて送る', async t => {
  const { fake, ctx } = await createWorld(t, { UNWC_REQUEST_INTERVAL_MS: '30' });
  const times: number[] = [];
  fake.routes.unshift(() => {
    times.push(performance.now());
    return undefined;
  });
  await Promise.all([ctx.info.get(TOP), ctx.material.get(TOP), ctx.attempt.get(TOP), ctx.info.get(TOP)]);
  // 同時に頼んでも、ログインは 1 つのセッションに 1 回。
  assert.equal(count(fake, 'POST', '/webclass/login.php'), 3);
  const gaps = times.slice(1).map((time, index) => time - times[index]!);
  assert.ok(Math.min(...gaps) >= 29, `最も短い間隔 ${Math.min(...gaps)} ms`);
});

test('multipart と x-www-form-urlencoded を、日本語とファイルを含めて送る', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, { 'POST /webclass/save.php': () => html('<p>ok</p>') });
  const body = new FormData();
  body.append('QuestionAnswer[1][value][]', '一');
  body.append('QuestionAnswer[1][value][]', '');
  body.append('upload_file', new File(['中身'], '第1回 レポート.pdf', { type: 'application/pdf' }));
  await ctx.attempt.post('/webclass/save.php', body);
  await ctx.attempt.post('/webclass/save.php', new URLSearchParams({ next: '開始' }));

  const [multipart, encoded] = fake.requests.filter(request => request.path === '/webclass/save.php');
  assert.match(multipart!.headers['content-type'] ?? '', /^multipart\/form-data; boundary=/);
  assert.equal(multipart!.headers.origin, fake.baseUrl);
  assert.equal(multipart!.headers['content-length'], String(multipart!.body.length));
  assert.deepEqual(multipart!.fields.slice(0, 2), [
    ['QuestionAnswer[1][value][]', '一'],
    ['QuestionAnswer[1][value][]', '']
  ]);
  const file = multipart!.fields[2]![1] as UploadedFile;
  assert.deepEqual([file.fileName, file.contentType, file.data.toString()], ['第1回 レポート.pdf', 'application/pdf', '中身']);
  assert.match(encoded!.headers['content-type'] ?? '', /^application\/x-www-form-urlencoded/);
  assert.deepEqual(encoded!.fields, [['next', '開始']]);
});

test('選んでいないファイル欄と、特別な文字の入った名前を、ブラウザーと同じ形で送る', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, { 'POST /webclass/save.php': () => html('<p>ok</p>') });
  const { body } = await withDocument(
    '<form method="post" enctype="multipart/form-data"><textarea name="a&quot;b">一\n二</textarea><input type="file" name="report1"></form>',
    `${fake.baseUrl}/webclass/save.php`,
    document => collectForm(document.querySelector('form')!)
  );
  (body as FormData).append('report2', new File([Buffer.from([0, 13, 10, 255])], '表 "1".bin'));
  await ctx.attempt.post('/webclass/save.php', body);

  const request = fake.requests.at(-1)!;
  const boundary = /boundary=(.+)$/.exec(request.headers['content-type']!)![1]!;
  const part = (header: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; ${header}\r\n\r\n${value}\r\n`;
  const expected =
    part('name="a%22b"', '一\r\n二') +
    part('name="report1"; filename=""\r\nContent-Type: application/octet-stream', '') +
    part('name="report2"; filename="表 %221%22.bin"\r\nContent-Type: application/octet-stream', 'DATA') +
    `--${boundary}--\r\n`;
  assert.equal(request.body.toString('latin1'), Buffer.from(expected).toString('latin1').replace('DATA', '\0\r\n\xff'));
  // 架空のサーバーにも、名前の空のファイルとして届く。
  assert.equal((request.fields[1]![1] as UploadedFile).fileName, '');
});

test('postJson は、短い時間切れを渡せる', async t => {
  const { fake, ctx } = await createWorld(t);
  await ctx.attempt.get(TOP);
  const silent = createServer(() => undefined);
  await new Promise<void>(done => silent.listen(0, '127.0.0.1', done));
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  const { port } = silent.address() as AddressInfo;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (_: URL, init: RequestInit) => realFetch(`http://127.0.0.1:${port}/`, init));
  await rejectsWith(ctx.attempt.postJson('/webclass/lm.php/api/update', new URLSearchParams(), { timeoutMs: 50 }), 'OPERATION_UNCERTAIN', /TimeoutError/);
  assert.equal(count(fake, 'POST', '/webclass/lm.php/api/update'), 0);
});

test('文字コードは、応答の見出し、HTML の meta の順に見る', async t => {
  const { fake, ctx } = await createWorld(t);
  // Shift_JIS の「架空」
  const name = Buffer.from([0x89, 0xcb, 0x8b, 0xf3]);
  const page = (contentType: string, head: string, body: Buffer) => () => ({
    headers: { 'content-type': contentType },
    body: Buffer.concat([Buffer.from(`<html><head>${head}</head><body>`), body])
  });
  const meta = '<!-- <meta charset="euc-jp"> --><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">';
  serve(fake, {
    'GET /webclass/meta.php': page('text/html', meta, name),
    'GET /webclass/header.php': page('text/html; charset=UTF-8', meta, Buffer.from('架空')),
    'GET /webclass/none.php': page('text/html', '', Buffer.from('架空')),
    'GET /webclass/unknown.php': page('text/html', '<meta charset="x-unknown">', Buffer.from('架空'))
  });
  for (const path of ['meta', 'header', 'none', 'unknown']) assert.match((await ctx.info.get(`/webclass/${path}.php`)).html, /架空$/, path);
});

test('JSON を読む。HTML が返ったら、読めなかったと伝える', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, {
    'GET /webclass/api.php': () => json({ records: [1] }),
    'GET /webclass/number.php': () => html('3'),
    'POST /webclass/api.php': () => json({ status: 'OK' }),
    'POST /webclass/broken.php': () => html('<p>保守中</p>')
  });
  assert.deepEqual(await ctx.info.getJson('/webclass/api.php'), { records: [1] });
  assert.equal(await ctx.info.getJson('/webclass/number.php'), 3);
  assert.deepEqual(await ctx.info.postJson('/webclass/api.php', new URLSearchParams()), { status: 'OK' });
  await rejectsWith(ctx.info.getJson(TOP), 'LAYOUT_CHANGED');
  await rejectsWith(ctx.info.postJson('/webclass/broken.php', new URLSearchParams()), 'OPERATION_UNCERTAIN');

  // セッションが切れると、JSON でなく PageJump が返る。
  fake.state.sessions.clear();
  assert.deepEqual(await ctx.info.getJson('/webclass/api.php'), { records: [1] });
});

test('ファイルを保存する。既にあるファイルを上書きせず、切れたら取り直す', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  const data = Buffer.alloc(8 * 1024 * 1024, 'abcdefg');
  serve(fake, {
    'GET /webclass/download.php/a.pdf': () => ({
      headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('第1回 資料.pdf')}` },
      body: data
    })
  });
  const target = { directory: join(directory, 'downloads') };
  const first = await ctx.material.download('/webclass/download.php/a.pdf', target);
  assert.deepEqual(first, { path: join(target.directory, '第1回 資料.pdf'), size: data.length, contentType: 'application/pdf' });
  assert.ok(data.equals(await readFile(first.path)));

  await writeFile(first.path, '利用者が書き換えた');
  fake.state.faults.push({ path: /download\.php/, effect: 'drop' });
  fake.state.sessions.clear();
  const second = await ctx.material.download('/webclass/download.php/a.pdf', target);
  assert.equal(second.path, join(target.directory, '第1回 資料 (2).pdf'));
  assert.equal(await readFile(first.path, 'utf8'), '利用者が書き換えた');
  assert.equal((await stat(second.path)).size, data.length);

  const named = await ctx.material.download('/webclass/download.php/a.pdf', { ...target, fileName: '../../外.pdf' });
  assert.equal(named.path, join(target.directory, '_.._外.pdf'));
  assert.equal((await readdir(target.directory)).length, 3);
});

test('途中で切れたファイルを残さない', async t => {
  const outside = createServer((_, response) => {
    response.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': '1000' });
    response.write('途中', () => response.destroy());
  });
  await new Promise<void>(done => outside.listen(0, '127.0.0.1', done));
  t.after(() => outside.close());
  const { ctx, directory } = await createWorld(t, { UNWC_ASSET_HOSTS: '127.0.0.1' });
  const url = `http://127.0.0.1:${(outside.address() as AddressInfo).port}/a.mp3`;
  await rejectsWith(ctx.material.download(url, { directory }), 'HTTP_ERROR');
  assert.deepEqual(await readdir(directory), []);
});

test('保存できないフォルダーは、取り直さずに断る', async t => {
  const { fake, ctx, directory } = await createWorld(t);
  serve(fake, { 'GET /webclass/a.pdf': () => ({ headers: { 'content-type': 'application/pdf' }, body: 'x' }) });
  await writeFile(join(directory, 'file'), '');
  await rejectsWith(ctx.material.download('/webclass/a.pdf', { directory: join(directory, 'file') }), 'VALIDATION');
  assert.equal(count(fake, 'GET', '/webclass/a.pdf'), 1);
});

test('ファイル名から、パスの区切りと制御文字を除く', () => {
  assert.equal(safeFileName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(safeFileName('a\u0000b\u202efdp.exe'), 'abfdp.exe');
  assert.equal(safeFileName('..'), 'download');
  assert.equal(safeFileName('.env'), 'env');
  const long = safeFileName(`${'あ'.repeat(300)}.pdf`);
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith('.pdf'));
  assert.equal(fileNameFromHeader(`attachment; filename="x.pdf"; filename*=UTF-8''%E8%B3%87%E6%96%99.pdf`), '資料.pdf');
  assert.equal(fileNameFromHeader('attachment; filename=a.pdf'), 'a.pdf');
  // fetch は、生の UTF-8 で来た名前を 1 バイト 1 文字にして渡す。
  assert.equal(fileNameFromHeader(`attachment; filename="${Buffer.from('資料.pdf').toString('latin1')}"`), '資料.pdf');
  assert.equal(fileNameFromHeader('inline'), undefined);
});

test('大きすぎる HTML は、解析せずに断る', async t => {
  const { fake, ctx } = await createWorld(t);
  serve(fake, { 'GET /webclass/huge.php': () => html(' '.repeat(8 * 1024 * 1024 + 1)) });
  await rejectsWith(ctx.info.get('/webclass/huge.php'), 'UNSUPPORTED_PAGE', /8 MiB/);
  assert.equal(count(fake, 'GET', '/webclass/huge.php'), 1);
});

test('デバッグの保存では、書き方を変えたパスワードと Cookie も隠す', async t => {
  const { fake, env, directory } = await createWorld(t);
  fake.state.password = `a&<"'b/日本`;
  const { ctx } = await createWorld(t, { UNWC_BASE_URL: env['UNWC_BASE_URL'], UNWC_PASSWORD: fake.state.password, UNWC_DEBUG_DIR: directory });
  const session = () => fake.requests.at(-1)!.session.id;
  serve(fake, {
    'GET /webclass/echo.php': () =>
      html(`<i title="a&amp;&lt;&quot;&#039;b/日本">${encodeURIComponent(fake.state.password)}</i>${JSON.stringify(fake.state.password)}<b>${session()}</b>`)
  });
  await ctx.info.get('/webclass/echo.php');
  const file = (await readdir(directory)).find(name => name.endsWith('echo.php.html'))!;
  assert.equal(await readFile(join(directory, file), 'utf8'), '<i title="***">***</i>"***"<b>***</b>');
});

test('UNWC_DEBUG_DIR に、パスワードを除いた HTML を所有者だけが読める権限で保存する', async t => {
  const { fake, ctx, directory, env } = await createWorld(t, {});
  const debug = await createWorld(t, { UNWC_BASE_URL: env['UNWC_BASE_URL'], UNWC_DEBUG_DIR: join(directory, 'debug') });
  serve(fake, { 'GET /webclass/echo.php': () => html(`<p>${fake.state.password}</p>`) });
  await debug.ctx.info.get('/webclass/echo.php');
  const files = (await readdir(join(directory, 'debug'))).sort();
  assert.equal(files.length, 4); // 302 の応答には HTML が無いので、保存しない
  assert.match(files.at(-1)!, /-info-GET-echo\.php\.html$/);
  assert.equal(await readFile(join(directory, 'debug', files.at(-1)!), 'utf8'), '<p>***</p>');
  assert.equal((await stat(join(directory, 'debug', files[0]!))).mode & 0o777, 0o600);
  assert.equal((await stat(join(directory, 'debug'))).mode & 0o777, 0o700);
  await ctx.info.get(TOP);
  assert.equal((await readdir(join(directory, 'debug'))).length, 4);
});

test('授業のページを開く前に、違う授業にいるときと、ログインし直したときだけ、その授業に入る', async t => {
  const { fake, ctx } = await createWorld(t);
  const entered = () => fake.requests.filter(request => request.path.endsWith('/login')).map(request => request.path.split('/')[3]);
  const open = async (courseId: string) => {
    const path = `/webclass/course.php/${courseId}/my-reports`;
    assert.equal(new URL((await ctx.info.get(path)).url).pathname, path);
  };

  await open(COURSE_ID);
  await open(COURSE_ID);
  assert.deepEqual(entered(), [COURSE_ID]);
  await open(OTHER_COURSE_ID);
  await open(COURSE_ID);
  assert.deepEqual(entered(), [COURSE_ID, OTHER_COURSE_ID, COURSE_ID]);

  fake.state.sessions.clear();
  await open(COURSE_ID);
  assert.deepEqual(entered(), [COURSE_ID, OTHER_COURSE_ID, COURSE_ID, COURSE_ID]);
  assert.equal(count(fake, 'GET', '/webclass/logout.php'), 0);
  await rejectsWith(ctx.info.get('/webclass/course.php/NOSUCHCOURSE/my-reports'), 'NOT_FOUND');
});
