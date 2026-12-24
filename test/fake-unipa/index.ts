import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { homeScreen } from './screens/home.ts';
import { noticeScreen } from './screens/notices.ts';
import { syllabusScreen } from './screens/syllabus.ts';
import { timetableScreen } from './screens/timetable.ts';
import type { FakeScreen, FakeUnipaRequest, FakeUnipaSession, FakeUnipaState } from './types.ts';

export interface FakeUnipa {
  baseUrl: string;
  state: FakeUnipaState;
  close(): Promise<void>;
}

/** 画面を開くと変わる token と、部分更新のたびに変わる viewState。最後に渡した値だけが使える。 */
interface Session extends FakeUnipaSession {
  id: string;
  token: string;
  viewState: string;
  /** ?guestlogin= の入口から来たか。 */
  guestEntry: boolean;
}

const LOGIN_PATH = '/uprx/up/pk/pky001/Pky00101.xhtml';
const VIEW_STATE = 'jakarta.faces.ViewState';
const MENU: readonly FakeScreen[] = [noticeScreen, timetableScreen, syllabusScreen];

/** 本物の UNIPA の癖をまねる HTTP サーバーを、空いているポートに立てる。値はすべて架空。 */
export async function startFakeUnipa(): Promise<FakeUnipa> {
  const state: FakeUnipaState = { username: '99zz999', password: 'fake-password', requests: [], expireNext: false };
  const sessions = new Map<string, Session>();
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const { request, session } = await readRequest(incoming, sessions);
      state.requests.push(request);
      outgoing.setHeader('set-cookie', `JSESSIONID=${session.id}; Path=/; HttpOnly`);
      const reply = request.fields.some(([name]) => name === 'loginForm:password') && state.replyLogin ? state.replyLogin : state.replyNext;
      if (reply) {
        const { status = 200, headers = {}, body = '', cut = false } = reply;
        if (reply === state.replyNext) state.replyNext = undefined;
        outgoing.writeHead(status, { 'content-type': 'text/html;charset=UTF-8', ...headers, 'content-length': Buffer.byteLength(body) + (cut ? 1 : 0) });
        if (cut) return void outgoing.write(body, () => setTimeout(() => incoming.socket.destroy(), 20));
        return void outgoing.end(body);
      }
      if (state.expireNext) {
        state.expireNext = false;
        return expire(outgoing, sessions, session);
      }
      answer(outgoing, request, session, sessions, state);
    })().catch((error: unknown) => {
      console.error('fake-unipa:', error);
      incoming.socket.destroy();
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    close: () =>
      new Promise(done => {
        server.close(() => done());
        server.closeAllConnections();
      })
  };
}

function answer(outgoing: ServerResponse, request: FakeUnipaRequest, session: Session, sessions: Map<string, Session>, state: FakeUnipaState): void {
  const has = (name: string) => request.fields.some(([field]) => field === name);
  const field = (name: string) => request.fields.find(([candidate]) => candidate === name)?.[1];

  if (session.kind === 'none') return enter(outgoing, request, session, state);

  // 実物は誤りにせず、何も起きなかったかのように答える。
  if (request.partial && !has(VIEW_STATE)) return sendPartial(outgoing, session, {});
  if (request.method === 'POST' && (field('rx-token') !== session.token || field(VIEW_STATE) !== session.viewState)) {
    return expire(outgoing, sessions, session);
  }

  const screen = session.screen ?? homeScreen;
  if (request.partial) return sendPartial(outgoing, session, screen.partial(request, state) ?? {});
  if (has('menuForm:mainMenu_menuid')) {
    const next = MENU.find((_, index) => menuId(session, index) === field('menuForm:mainMenu_menuid'));
    return next ? openScreen(outgoing, session, state, next) : expire(outgoing, sessions, session);
  }
  if (has('headerForm:logo')) return openScreen(outgoing, session, state, null);
  const file = screen.file?.(request, state);
  if (file) {
    outgoing.setHeader('content-type', file.type);
    outgoing.setHeader('content-disposition', `attachment; filename="${encodeURIComponent(file.name)}"`);
    outgoing.end(file.data);
    return;
  }
  renew(session);
  sendHtml(outgoing, page(session, state));
}

/** ログインの前の画面。 */
function enter(outgoing: ServerResponse, request: FakeUnipaRequest, session: Session, state: FakeUnipaState): void {
  const field = (name: string) => request.fields.find(([candidate]) => candidate === name)?.[1];
  if (request.partial && request.source === 'loginForm:autoLogin' && session.guestEntry) {
    session.kind = 'guest';
    session.screen = syllabusScreen;
    renew(session);
    return sendPartial(outgoing, session, { 'jakarta.faces.ViewRoot': page(session, state) });
  }
  if (request.method === 'POST' && field('loginForm:userId') === state.username && field('loginForm:password') === state.password) {
    session.kind = 'student';
    return openScreen(outgoing, session, state, null);
  }
  // 拒まれたときの実物の画面は未確認。
  sendHtml(outgoing, loginPage(request.method === 'POST' ? '認証に失敗しました。' : ''));
}

/** 画面を開き直すと、画面が覚えていた値は消える。 */
function openScreen(outgoing: ServerResponse, session: Session, state: FakeUnipaState, screen: FakeScreen | null): void {
  session.screen = screen;
  session.memory = {};
  renew(session);
  sendHtml(outgoing, page(session, state));
}

function renew(session: Session): void {
  session.token = randomBytes(16).toString('hex').toUpperCase();
  session.viewState = randomBytes(12).toString('base64');
}

function expire(outgoing: ServerResponse, sessions: Map<string, Session>, session: Session): void {
  sessions.delete(session.id);
  sendHtml(
    outgoing,
    `<!DOCTYPE html><html lang="ja"><head><title>Error Page</title></head><body><form action="${LOGIN_PATH}" method="post">
<div id="funcContent" class="infoErrorMsgArea"><p class="innerInfo">別の画面で操作されたため、この画面の操作は無効となりました。<br>複数の画面でご利用になれませんので、この画面を閉じてください。</p></div>
</form></body></html>`
  );
}

/** 応答の終わりに新しい ViewState を付ける。中のフォームには ViewState を入れない。 */
function sendPartial(outgoing: ServerResponse, session: Session, updates: Record<string, string>): void {
  session.viewState = randomBytes(12).toString('base64');
  const screen = session.screen ?? homeScreen;
  const parts = Object.entries(updates).map(([id, html]) => {
    if (id === 'jakarta.faces.ViewRoot') return updateOf(id, html);
    const whole = id === 'funcForm' && !/^\s*<form[\s>]/.test(html) ? `<form id="funcForm" name="funcForm" method="post" action="${screen.path}">${html}</form>` : html;
    return updateOf(id, completeForms(whole, tokenInputs(session)));
  });
  outgoing.setHeader('content-type', 'text/xml;charset=UTF-8');
  outgoing.end(
    `<?xml version="1.0" encoding="UTF-8"?><partial-response id="j_id__v_0"><changes>${parts.join('')}${updateOf(`j_id__v_0:${VIEW_STATE}:1`, session.viewState)}</changes></partial-response>`
  );
}

const updateOf = (id: string, html: string): string => `<update id="${id}"><![CDATA[${html.replaceAll(']]>', ']]]]><![CDATA[>')}]]></update>`;

function sendHtml(outgoing: ServerResponse, html: string): void {
  outgoing.setHeader('content-type', 'text/html;charset=UTF-8');
  outgoing.end(html);
}

const hidden = (name: string, value: string): string => `<input type="hidden" name="${name}" value="${value}">`;

const tokenInputs = (session: Session): string =>
  hidden('rx-token', session.token) + hidden('rx-loginKey', 'fake-login-key') + hidden('rx-deviceKbn', '1') + hidden('rx-loginType', 'Gakuen');

const completeForms = (html: string, inputs: string): string => html.replaceAll('</form>', `${inputs}</form>`);

/** 実物の番号は、画面を開くたびに変わる。 */
const menuId = (session: Session, index: number): string => `${session.token.slice(0, 8)}-${session.token.slice(8, 12)}|0_${index}`;

function page(session: Session, state: FakeUnipaState): string {
  const screen = session.screen ?? homeScreen;
  const { form, dialogs = '' } = screen.render(session, state);
  const open = (id: string) => `<form id="${id}" name="${id}" method="post" action="${screen.path}" enctype="application/x-www-form-urlencoded">`;
  const menu = MENU.map((item, index) => {
    if (session.kind === 'guest' && item !== syllabusScreen) return '';
    const id = menuId(session, index).replaceAll('-', '\\-');
    return `<li><a role="menuitem" class="ui-menuitem-link" href="#" data-pfconfirmcommand="syncTransition('menuForm:mainMenu');PrimeFaces.addSubmitParam('menuForm',{'menuForm:mainMenu':'menuForm:mainMenu','menuForm:mainMenu_menuid':'${id}'}).submit('menuForm');return false;" onclick="confirmIfModified(this);return false;"><span class="ui-menuitem-text">${item.menu}</span></a></li>`;
  }).join('');
  const body = `<div id="wrap">${open('headerForm')}<header><button id="headerForm:logo" name="headerForm:logo" class="ui-button dispNone" type="submit"><span class="ui-button-text ui-c">非表示</span></button></header></form>
<nav id="mainMenu">${open('menuForm')}<ul>${menu}</ul></form></nav>
<div id="funcContent">${open('funcForm')}${form}</form></div>
${dialogs}</div>`;
  return `<!DOCTYPE html><html lang="ja"><head><title>架空大学　学生ポータルサイト</title></head><body>${completeForms(body, tokenInputs(session) + hidden(VIEW_STATE, session.viewState))}</body></html>`;
}

const loginPage = (message: string): string => `<!DOCTYPE html><html lang="ja"><head><title>架空大学　学生ポータルサイト</title></head><body>
<form id="infoForm" name="infoForm" method="post" action="${LOGIN_PATH}"><div id="infoForm:information" class="ui-messages">${message}</div>${hidden(VIEW_STATE, 'stateless')}</form>
<form id="loginForm" name="loginForm" method="post" action="${LOGIN_PATH}">
<input id="loginForm:userId" name="loginForm:userId" type="text" value=""><input id="loginForm:password" name="loginForm:password" type="password">
<button id="loginForm:loginButton" name="loginForm:loginButton" type="submit">LOGIN</button>
<button id="loginForm:autoLogin" name="loginForm:autoLogin" type="submit" style="display:none"></button>
${hidden('loginForm_SUBMIT', '1')}${hidden(VIEW_STATE, 'stateless')}</form></body></html>`;

async function readRequest(incoming: IncomingMessage, sessions: Map<string, Session>): Promise<{ request: FakeUnipaRequest; session: Session }> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const url = new URL(incoming.url ?? '/', 'http://fake');
  const fields = [...new URLSearchParams(Buffer.concat(chunks).toString('utf8'))];
  const partial = incoming.headers['faces-request'] === 'partial/ajax';

  const cookie = /(?:^|;\s*)JSESSIONID=([^;]+)/.exec(incoming.headers.cookie ?? '')?.[1];
  const session: Session = sessions.get(cookie ?? '') ?? { id: randomUUID(), kind: 'none', screen: null, memory: {}, token: '', viewState: '', guestEntry: false };
  sessions.set(session.id, session);
  if (url.searchParams.get('guestlogin') === 'Kmh006') session.guestEntry = true;

  const source = partial ? (fields.find(([name]) => name === 'jakarta.faces.source')?.[1] ?? '') : '';
  return { request: { method: incoming.method ?? 'GET', path: url.pathname, fields, partial, source, session }, session };
}
