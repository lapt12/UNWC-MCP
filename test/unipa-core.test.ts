import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';

import { JSDOM } from 'jsdom';

import { loadConfig } from '../src/config.ts';
import { createContext } from '../src/context.ts';
import { CredentialStore } from '../src/credentials.ts';
import { layoutChanged } from '../src/errors.ts';
import type { UnwcError, UnwcErrorCode } from '../src/errors.ts';
import { assertOpen } from '../src/unipa/client.ts';
import type { Screen } from '../src/unipa/client.ts';
import { ajaxPairs, applyPartial, formPairs, readAjaxCall } from '../src/unipa/jsf.ts';
import type { FakeUnipa } from './fake-unipa/index.ts';
import { createWorld, temporaryDirectory } from './helpers.ts';

const VIEW_STATE = 'jakarta.faces.ViewState';
const HOME = '/uprx/up/bs/bsa001/Bsa00101.xhtml';
const NOTICES = '/uprx/up/bs/bsd007/Bsd00701.xhtml';
const LOGIN = '/uprx/up/pk/pky001/Pky00101.xhtml';

const failsWith = (code: UnwcErrorCode, message = /./) => (error: unknown) => {
  assert.equal((error as UnwcError).code, code, String(error));
  assert.match((error as UnwcError).message, message);
  return true;
};

const logins = (unipa: FakeUnipa) => unipa.state.requests.filter(({ fields }) => fields.some(([name]) => name === 'loginForm:loginButton')).length;
const lastValue = (unipa: FakeUnipa, name: string) => unipa.state.requests.at(-1)?.fields.find(([field]) => field === name)?.[1];

const shownDate = (screen: Screen) => screen.document.querySelector('.dateDisp')?.textContent;
const dateInput = (screen: Screen) => screen.document.querySelector('[id$="localDayDates_input"]')!.id;

test('ログインは 1 回だけで、同じ画面を続けて使う', async t => {
  const { ctx, unipa } = await createWorld(t);
  await ctx.unipa.run(screen => screen.openMenu('掲示板'));
  const paths = await ctx.unipa.run(async screen => {
    await screen.openHome();
    return screen.byId('funcForm')?.getAttribute('action');
  });
  assert.equal(paths, HOME);
  assert.equal(logins(unipa), 1);
  // 送り先は、開いている画面。
  assert.deepEqual(unipa.state.requests.map(({ method, path }) => `${method} ${path}`), [`GET ${LOGIN}`, `POST ${LOGIN}`, `POST ${HOME}`, `POST ${NOTICES}`]);
  assert.equal(unipa.state.requests.some(({ partial }) => partial), false);
});

test('ゲストは認証情報を送らずに、シラバスの検索だけに入る', async t => {
  const { ctx, unipa } = await createWorld(t, { UNWC_USERNAME: '', UNWC_PASSWORD: '' });
  await ctx.unipaGuest.run(async screen => {
    assert.match(screen.byId('funcForm')?.getAttribute('action') ?? '', /Kmh00601/);
    await screen.openMenu('シラバス照会');
    await assert.rejects(screen.openMenu('掲示板'), failsWith('LAYOUT_CHANGED'));
  });
  assert.equal(logins(unipa), 0);
  assert.equal(unipa.state.requests[1]?.source, 'loginForm:autoLogin');
});

test('拒まれた認証情報は 1 回しか試さない', async t => {
  const { ctx, unipa } = await createWorld(t);
  unipa.state.password = 'another-fake-password';
  await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('AUTH_FAILED'));
  await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('AUTH_FAILED'));
  assert.equal(logins(unipa), 1);
});

test('ログインを 401 か 403 で断られたら、拒まれたとみなし、WebClass でも試さない', async t => {
  for (const status of [401, 403]) {
    const { ctx, fake, unipa } = await createWorld(t);
    unipa.state.replyLogin = { status };
    for (let count = 0; count < 2; count++) await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('AUTH_FAILED', /^UNIPA にログインできなかった/));
    await assert.rejects(ctx.top.login(), failsWith('AUTH_FAILED'));
    assert.deepEqual([logins(unipa), fake.requests.length], [1, 0]);
  }
});

test('パスワードを送った後に、入った後でもログインでもない画面が出たら、UNIPA にはもう送らず、WebClass は使える', async t => {
  const page = (title: string) => ({ body: `<html><head><title>${title}</title></head><body>お知らせ</body></html>` });
  const replies = [
    page('Error Page'),
    page('パスワードの期限のお知らせ'),
    { body: '' },
    { status: 429 },
    { status: 302, headers: { location: 'https://example.invalid/' } },
    { body: 'x'.repeat(9 * 1024 * 1024) }
  ];
  for (const replyLogin of replies) {
    const { ctx, unipa } = await createWorld(t);
    unipa.state.replyLogin = replyLogin;
    for (let count = 0; count < 2; count++) await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('NOT_AVAILABLE', /UNIPA に入れなかった/));
    assert.equal(logins(unipa), 1);
    await ctx.top.login();
  }
});

test('ログインの途中の通信の失敗と 5xx は、サイトの障害とみなし、次の呼び出しでまた試す', async t => {
  const { ctx, unipa } = await createWorld(t);
  for (const [replyLogin, reason] of [[{ status: 503 }, /503/], [{ body: '<html>', cut: true }, /途中で切れた/]] as const) {
    unipa.state.replyLogin = replyLogin;
    await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('HTTP_ERROR', reason));
  }
  unipa.state.replyLogin = undefined;
  await ctx.unipa.run(screen => screen.openHome());
});

test('パスワードを送る前に 3:00 を過ぎたら、入れなかったと覚えず、5:30 の後にまた試す', async t => {
  const env = { UNWC_UNIPA_BASE_URL: 'https://unipa.invalid', UNWC_REQUEST_INTERVAL_MS: '0', UNWC_USERNAME: '99zz999', UNWC_PASSWORD: 'fake-password', UNWC_STATE_DIR: await temporaryDirectory(t) };
  const ctx = createContext(loadConfig(env), new CredentialStore({ env, readKeychain: async () => undefined }));
  const at = (time: string) => Date.parse(`2026-12-24T${time}+09:00`);
  t.mock.timers.enable({ apis: ['Date'], now: at('02:59:59') });
  const methods: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    methods.push(options.method!);
    if (methods.length === 1) t.mock.timers.setTime(at('03:00:00'));
    return new Response('<form id="loginForm"><input name="loginForm:userId"><input name="loginForm:password"></form>', { headers: { 'content-type': 'text/html' } });
  });
  const open = () => ctx.unipa.run(screen => screen.openHome());
  await assert.rejects(open(), failsWith('NOT_AVAILABLE', /3:00〜5:30/));
  assert.deepEqual(methods, ['GET']);
  t.mock.timers.setTime(at('05:30:00'));
  await assert.rejects(open(), failsWith('AUTH_FAILED'));
  assert.deepEqual(methods, ['GET', 'GET', 'POST']);
});

test('読めない画面が続かないよう、次の呼び出しではログインし直す', async t => {
  const { ctx, unipa } = await createWorld(t);
  await assert.rejects(ctx.unipa.run(async screen => {
    await screen.openHome();
    throw layoutChanged('試験の画面');
  }), failsWith('LAYOUT_CHANGED'));
  await ctx.unipa.run(screen => screen.openHome());
  assert.equal(logins(unipa), 2);
});

test('画面が切れたら、ログインし直して最初から 1 回だけやり直す', async t => {
  const { ctx, unipa } = await createWorld(t);
  await ctx.unipa.run(screen => screen.openHome());
  let runs = 0;
  unipa.state.expireNext = true;
  const date = await ctx.unipa.run(async screen => {
    runs++;
    await screen.openHome();
    return shownDate(screen);
  });
  assert.equal(date, '2026/12/24(木)');
  assert.deepEqual([runs, logins(unipa)], [2, 2]);

  runs = 0;
  const flow = ctx.unipa.run(async screen => {
    runs++;
    unipa.state.expireNext = true;
    await screen.openHome();
  });
  await assert.rejects(flow, failsWith('SESSION_EXPIRED', /別の画面で操作された/));
  assert.deepEqual([runs, logins(unipa)], [2, 3]);
});

test('部分更新の途中で切れたときも、画面のかわりにログイン画面が出たときも、やり直す', async t => {
  const { ctx, unipa } = await createWorld(t);
  await ctx.unipa.run(screen => screen.openHome());
  let first = true;
  const date = await ctx.unipa.run(async screen => {
    await screen.openHome();
    unipa.state.expireNext = first;
    first = false;
    await screen.pickDate(dateInput(screen), '2026/12/08');
    return shownDate(screen);
  });
  assert.equal(date, '2026/12/08(火)');
  assert.equal(logins(unipa), 2);

  unipa.state.replyNext = { body: '<!DOCTYPE html><title>x</title><form id="loginForm"></form>' };
  await ctx.unipa.run(screen => screen.openHome());
  assert.equal(logins(unipa), 3);

  unipa.state.replyNext = {
    headers: { 'content-type': 'text/xml' },
    body: '<partial-response><error><error-name>jakarta.faces.application.ViewExpiredException</error-name><error-message>x</error-message></error></partial-response>'
  };
  await ctx.unipa.run(screen => screen.pickDate(dateInput(screen), '2026/12/08'));
  assert.equal(logins(unipa), 4);
});

test('部分更新のたびに変わる ViewState を、次の操作で送る', async t => {
  const { ctx, unipa } = await createWorld(t);
  await ctx.unipa.run(async screen => {
    await screen.openHome();
    const seen: unknown[] = [];
    for (const [date, shown, lessons] of [['2026/12/08', '2026/12/08(火)', 2], ['2026/12/11', '2026/12/11(金)', 0]] as const) {
      await screen.pickDate(dateInput(screen), date);
      assert.equal(shownDate(screen), shown);
      assert.equal(screen.document.querySelectorAll('#portalSchedule2 li.ui-dataview-row').length, lessons);
      seen.push(lastValue(unipa, VIEW_STATE));
    }
    assert.notEqual(seen[0], seen[1]);
    // 部分更新の後に、別のフォームからも移れる。
    await screen.openMenu('掲示板');
  });
  assert.equal(logins(unipa), 1);
});

test('ViewState を入れずに送ると、架空のサーバーも何も起こさない', async t => {
  const { ctx, unipa } = await createWorld(t);
  await ctx.unipa.run(async screen => {
    await screen.openHome();
    for (const input of screen.document.querySelectorAll(`[name="${VIEW_STATE}"]`)) input.remove();
    await screen.pickDate(dateInput(screen), '2026/12/08');
    assert.equal(shownDate(screen), '2026/12/24(木)');
  });
  assert.equal(logins(unipa), 1);
});

test('書き込むボタンは押さない', async t => {
  const { ctx, unipa } = await createWorld(t);
  await ctx.unipa.run(async screen => {
    await screen.openHome();
    const save = [...screen.document.querySelectorAll('button')].find(button => button.textContent === '登録')!;
    const before = unipa.state.requests.length;
    await assert.rejects(screen.click(save), failsWith('NOT_AVAILABLE', /登録/));
    const place = screen.document.createElement('div');
    screen.byId('funcForm')!.append(place);
    const onclick = `onclick="PrimeFaces.ab({s:'x',f:'funcForm'});return false;"`;
    for (const [html, code] of [
      [`<button title="履修登録" ${onclick}></button>`, 'NOT_AVAILABLE'],
      [`<button aria-label="既読にする" ${onclick}></button>`, 'NOT_AVAILABLE'],
      [`<a class="ui-commandlink" href="#" ${onclick}>開く</a>`, 'NOT_AVAILABLE'],
      [`<div class="fr-view"><button ${onclick}>検索</button></div>`, 'LAYOUT_CHANGED']
    ] as const) {
      place.innerHTML = html;
      await assert.rejects(screen.click(place.querySelector('button, a')!), failsWith(code), html);
    }
    assert.equal(unipa.state.requests.length, before);
  });
});

test('UNIPA の外へは、移す指示があっても出ない', async t => {
  const { ctx, unipa, fake } = await createWorld(t);
  await ctx.unipa.run(screen => screen.openHome());
  unipa.state.replyNext = { status: 302, headers: { location: `${fake.baseUrl}/webclass/` } };
  await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('BLOCKED_URL'));

  await ctx.unipa.run(screen => screen.openHome());
  unipa.state.replyNext = { headers: { 'content-type': 'text/xml' }, body: `<partial-response><redirect url="${fake.baseUrl}/webclass/"/></partial-response>` };
  await assert.rejects(ctx.unipa.run(screen => screen.pickDate(dateInput(screen), '2026/12/08')), failsWith('BLOCKED_URL'));
  assert.equal(fake.requests.length, 0);
});

test('応答が途中で切れたら誤りにし、その画面を捨てる', async t => {
  const { ctx, unipa } = await createWorld(t);
  await ctx.unipa.run(screen => screen.openHome());
  unipa.state.replyNext = { body: '<!DOCTYPE html><html>', cut: true };
  await assert.rejects(ctx.unipa.run(screen => screen.openMenu('掲示板')), failsWith('HTTP_ERROR'));
  assert.equal(logins(unipa), 1);
  await ctx.unipa.run(screen => screen.openHome());
  assert.equal(logins(unipa), 2);
});

test('つなげないときと、サーバーが誤りを返したとき', async t => {
  const { ctx, unipa } = await createWorld(t);
  unipa.state.replyNext = { status: 503 };
  await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('HTTP_ERROR', /503/));
  await unipa.close();
  await assert.rejects(ctx.unipa.run(screen => screen.openHome()), failsWith('HTTP_ERROR', /接続できなかった/));
});

test('ダウンロードで画面か移動が返ったら、保存せずにやり直す', async t => {
  for (const reply of [{ body: '<title>Error Page</title>' }, { status: 302, headers: { 'content-type': 'application/octet-stream', location: '/' } }]) {
    const { ctx, unipa, directory } = await createWorld(t);
    const target = { directory: `${directory}/files` };
    const pdf = { headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="%E6%9E%B6%E7%A9%BA.pdf"' }, body: '%PDF-fake' };
    let runs = 0;
    const saved = await ctx.unipa.run(async screen => {
      await screen.openHome();
      unipa.state.replyNext = runs++ === 0 ? reply : pdf;
      return screen.download(screen.document.querySelector('#funcForm button')!, target);
    });
    assert.equal(saved.size, 9);
    assert.deepEqual(await readdir(target.directory), ['架空.pdf']);
    assert.equal(logins(unipa), 2);
  }
});

test('毎日 3:00〜5:30 (日本時間) は、つながない', () => {
  const at = (time: string) => () => assertOpen(new Date(`2026-12-24T${time}+09:00`));
  assert.doesNotThrow(at('02:59:59'));
  assert.throws(at('03:00:00'), failsWith('NOT_AVAILABLE'));
  assert.throws(at('05:29:59'), failsWith('NOT_AVAILABLE'));
  assert.doesNotThrow(at('05:30:00'));
});

test('ボタンの通信の中身を読み、@(.class) を id の並びに直す', () => {
  const { document } = new JSDOM('<div id="a:x" class="main"></div><div class="main"></div><div id="a:y" class="main"></div>').window;
  const call = readAjaxCall('PrimeFaces.ab({s:"a:b",f:"a",u:"@(.main)",e:"dateSelect",rv:true,onco:function(xhr){x();}});return false;');
  assert.deepEqual(call, { source: 'a:b', form: 'a', process: undefined, update: '@(.main)', event: 'dateSelect', resetValues: true });
  assert.deepEqual(ajaxPairs(document, call!), [
    ['jakarta.faces.partial.ajax', 'true'],
    ['jakarta.faces.source', 'a:b'],
    ['jakarta.faces.partial.execute', '@all'],
    ['jakarta.faces.partial.render', 'a:x a:y'],
    ['primefaces.resetvalues', 'true'],
    ['jakarta.faces.behavior.event', 'dateSelect'],
    ['jakarta.faces.partial.event', 'dateSelect']
  ]);
  assert.equal(readAjaxCall("confirmIfModified('x');"), undefined);
  assert.equal(readAjaxCall(null), undefined);
});

const partial = (updates: Record<string, string>) =>
  `<?xml version="1.0" encoding="UTF-8"?><partial-response><changes>${Object.entries(updates)
    .map(([id, html]) => `<update id="${id}"><![CDATA[${html}]]></update>`)
    .join('')}</changes></partial-response>`;

test('置き換わったフォームにも ViewState を入れ、無い要素の更新は飛ばす', () => {
  const dom = new JSDOM(`<form id="menu"><input name="${VIEW_STATE}" value="old"></form><form id="func"><input name="${VIEW_STATE}" value="old"></form>`);
  const result = applyPartial(dom, partial({ func: '<form id="func"><input name="q" value="1"></form>', none: '<p></p>', [`x:${VIEW_STATE}:1`]: 'new' }));
  assert.deepEqual(result, { updated: ['func'] });
  const pairs = (id: string) => formPairs(dom.window.document.getElementById(id) as HTMLFormElement);
  assert.deepEqual(pairs('func'), [['q', '1'], [VIEW_STATE, 'new']]);
  assert.deepEqual(pairs('menu'), [[VIEW_STATE, 'new']]);
});

test('行だけの更新は、表の中身と置き換える', () => {
  const dom = new JSDOM('<div id="f:table"><p>105件</p><table><tbody id="f:table_data"><tr data-ri="0"><td>a</td></tr></tbody></table></div>');
  applyPartial(dom, partial({ 'f:table': '<tr data-ri="100"><td>b</td></tr><tr data-ri="101"><td>c</td></tr>' }));
  const { document } = dom.window;
  assert.deepEqual([...document.querySelectorAll('#f\\:table tr')].map(row => row.getAttribute('data-ri')), ['100', '101']);
  assert.equal(document.querySelector('p')?.textContent, '105件');
});

test('部分更新でない応答は、画面が変わったとみなす', () => {
  assert.throws(() => applyPartial(new JSDOM(''), '<other/>'), failsWith('LAYOUT_CHANGED'));
});

test('formPairs は、ボタン、使えない欄、選んでいないチェックを送らない', () => {
  const { document } = new JSDOM(`<form><input name="a" value="1"><input name="b" disabled><input type="checkbox" name="c" value="1"><input type="checkbox" name="c" value="2" checked>
<select name="d"><option value="x">x<option value="y" selected>y</select><textarea name="e">z</textarea><button name="f" value="1">送信</button><input type="submit" name="g"></form>`).window;
  assert.deepEqual(formPairs(document.querySelector('form')!), [['a', '1'], ['c', '2'], ['d', 'y'], ['e', 'z']]);
});
