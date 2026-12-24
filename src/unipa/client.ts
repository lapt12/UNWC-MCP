import type { JSDOM } from 'jsdom';
import { CookieJar } from 'tough-cookie';

import { isLoopback } from '../config.ts';
import type { Config } from '../config.ts';
import { layoutChanged, UnwcError } from '../errors.ts';
import { openDocument, textOf } from '../html/dom.ts';
import { USER_AGENT } from '../http/client.ts';
import type { ClientDependencies } from '../http/client.ts';
import { fileNameFromHeader, mediaType, saveResponse } from '../http/files.ts';
import type { SavedFile, SaveTarget } from '../http/files.ts';
import { ajaxPairs, applyPartial, formPairs, readAjaxCall } from './jsf.ts';
import type { AjaxCall, Pairs } from './jsf.ts';

const LOGIN_PATH = '/uprx/up/pk/pky001/Pky00101.xhtml';
/** ログインせずに、シラバスの検索だけを使う入口。 */
const GUEST_QUERY = '?guestlogin=Kmh006';
const TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
// 掲示を全部並べた画面で 1 MB ほどになる。
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** 開いてよい画面。履修登録、出席、アンケート、申請の画面は開かない。 */
export type MenuLabel = '掲示板' | '学生時間割表' | 'シラバス照会';

/** 押すと何かが書き込まれるボタンの文字。 */
const WRITING = /登録|申込|申請|回答|送信|更新|削除|既読|未読|フラグ|ふせん|判定|ログアウト|実行|確定/;
/** 押してよいリンク。掲示の件名と、シラバスの検索の結果。文字は他人が書いたものなので、WRITING と照らさない。 */
const OPENING_LINK = 'dl.keiji a.ui-commandlink, a[id$=":jugyoKmkName"]';
/** 他人の書いた文が入る所。中のボタンとリンクは押さない。 */
const WRITTEN_BY_OTHERS = '.fr-view';
/** 国外からの接続の制限は、大学の案内による。応答の形は確かめていない。 */
const CONNECTION_ADVICE = 'ネットワークを確かめ、少し待ってやり直す。UNIPA は毎日 3:00〜5:30 (日本時間) に止まる。2026-12-25 からは、日本の外 (国外の VPN やクラウドも) からはつながらない。';

/** student はログインした本人の画面、guest はログインの要らないシラバスの検索。 */
export type UnipaKind = 'student' | 'guest';

class ConnectionFailed extends UnwcError {
  constructor(cause: unknown) {
    super('HTTP_ERROR', 'UNIPA に接続できなかったか、応答が途中で切れた。', CONNECTION_ADVICE, { cause });
  }
}

/** 画面が使えなくなった。ログインし直せば続けられる。 */
class ScreenLost extends Error {}

/** パスワードを送ったのに入れなかった。 */
interface LoginFailure {
  /** 認証情報を拒まれたとみなすか。false なら、知らせの画面や一時的な制限など、パスワードのほかの理由かもしれない。 */
  isRefused: boolean;
  reason: string;
}

/**
 * UNIPA (UNIVERSAL PASSPORT RX) の 1 つのログイン。
 * 画面ごとに使い捨ての値 (rx-token) があり、最後に開いた画面からしか操作できないので、画面を 1 つだけ持つ。
 */
export class UnipaClient {
  readonly #kind: UnipaKind;
  readonly #dependencies: ClientDependencies;
  #screen: Screen | undefined;
  /** 入れなかった認証情報と、その理由。同じ認証情報を UNIPA に送り直さない。 */
  #stuck: { username: string; password: string; reason: string } | undefined;

  constructor(kind: UnipaKind, dependencies: ClientDependencies) {
    this.#kind = kind;
    this.#dependencies = dependencies;
  }

  /**
   * 画面をたどる一続きの処理。切れていたらログインし直し、最初から 1 回だけやり直す。
   * どの画面から始まるか分からないので、処理の始めに openMenu か openHome を呼ぶ。
   */
  async run<T>(flow: (screen: Screen) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        this.#screen ??= await this.#login();
        return await flow(this.#screen);
      } catch (error) {
        // 途中で止まった画面は、サーバーの側の画面と食い違っているおそれがある。
        // 読めない画面を持ち続けると、次の呼び出しも同じ所で止まる。
        if (this.#screen?.interrupted || error instanceof ScreenLost || (error instanceof UnwcError && error.code === 'LAYOUT_CHANGED')) this.#forget();
        if (!(error instanceof ScreenLost)) throw error;
        if (attempt === 1) {
          throw new UnwcError('SESSION_EXPIRED', `UNIPA の画面を続けて使えなかった (${error.message})。`, '少し待ってやり直す。続くときは、ブラウザーで UNIPA を開けるかを確かめる。');
        }
      }
    }
  }

  #forget(): void {
    this.#screen?.close();
    this.#screen = undefined;
  }

  async #login(): Promise<Screen> {
    const screen = new Screen(this.#kind, this.#dependencies);
    if (this.#kind === 'guest') {
      await screen.enterAsGuest();
      return screen;
    }
    const { credentials } = this.#dependencies;
    const { username, password, ...account } = await credentials.forLogin();
    if (this.#stuck?.username === username && this.#stuck.password === password) throw couldNotEnter(this.#stuck.reason);
    const failure = await screen.logIn(username, password);
    if (!failure) return screen;
    screen.close();
    if (failure.isRefused) throw credentials.reject({ username, password, ...account }, 'UNIPA', failure.reason);
    this.#stuck = { username, password, reason: failure.reason };
    throw couldNotEnter(failure.reason);
  }
}

/** 今開いている画面。操作のたびに中身が置き換わるので、要素は操作の後に取り直す。 */
export class Screen {
  readonly #kind: UnipaKind;
  readonly #dependencies: ClientDependencies;
  readonly #config: Config;
  readonly #jar = new CookieJar();
  #dom: JSDOM | undefined;
  #url: URL;
  #secret = '';
  /** ログインが済んだか。済んだ後にログイン画面が出たら、切れている。 */
  #entered = false;
  /** 最後の応答の状態コード。要求を送っていないか、応答が無ければ 0。 */
  #status = 0;
  /** 要求を送ったまま、応答を反映できていない。 */
  interrupted = false;

  constructor(kind: UnipaKind, dependencies: ClientDependencies) {
    this.#kind = kind;
    this.#dependencies = dependencies;
    this.#config = dependencies.config;
    this.#url = new URL(LOGIN_PATH, this.#config.unipaBaseUrl);
  }

  get document(): Document {
    if (!this.#dom) throw new Error('画面を開く前に使っている');
    return this.#dom.window.document;
  }

  byId(id: string): HTMLElement | null {
    return this.document.getElementById(id);
  }

  close(): void {
    this.#dom?.window.close();
  }

  async enterAsGuest(): Promise<void> {
    await this.#open('GET', new URL(LOGIN_PATH + GUEST_QUERY, this.#config.unipaBaseUrl));
    // 本物の画面は、開くとすぐに見えないボタンを自分で押す。
    await this.ajax({ source: 'loginForm:autoLogin', form: 'loginForm', process: 'loginForm:autoLogin' });
    if (!this.byId('funcForm')) throw layoutChanged('UNIPA のシラバスの検索画面');
    this.#entered = true;
  }

  /**
   * 入れなかったら、その理由を返す。拒まれたときとロックされたときの画面は確かめていないので、
   * パスワードを送った後に入れなければ、どれも送り直させない。通信の失敗と 5xx だけは、サイトの障害とみなして投げる。
   */
  async logIn(username: string, password: string): Promise<LoginFailure | undefined> {
    this.#secret = password;
    await this.#open('GET', this.#url);
    const form = this.#form('loginForm');
    const pairs = formPairs(form).map(([name, value]): Pairs[number] =>
      name === 'loginForm:userId' ? [name, username] : name === 'loginForm:password' ? [name, password] : [name, value]
    );
    if (!pairs.some(([name]) => name === 'loginForm:userId') || !pairs.some(([name]) => name === 'loginForm:password')) {
      throw layoutChanged('UNIPA のログインのフォーム');
    }
    try {
      await this.#open('POST', this.#actionOf(form), [...pairs, ['loginForm:loginButton', '']]);
    } catch (error) {
      // 送る前に 3:00 を過ぎて止めたときも、入れなかったと覚えない。
      if (error instanceof ConnectionFailed || this.#status === 0 || this.#status >= 500) throw error;
      return { isRefused: this.#status === 401 || this.#status === 403, reason: (error as Error).message };
    }
    if (this.byId('loginForm')) return { isRefused: true, reason: [...this.document.querySelectorAll('.ui-messages')].map(textOf).filter(Boolean).join(' ') };
    if (!this.byId('menuForm')) return { isRefused: false, reason: `知らない画面「${this.document.title.slice(0, 60)}」が出た` };
    this.#entered = true;
    return undefined;
  }

  /** 上のメニューから画面を開く。 */
  async openMenu(label: MenuLabel): Promise<void> {
    const item = [...this.document.querySelectorAll('[id="menuForm"] a')].find(link => link.textContent.trim() === label);
    const id = /'menuForm:mainMenu_menuid':'([^']+)'/.exec(item?.getAttribute('data-pfconfirmcommand') ?? '')?.[1]?.replace(/\\/g, '');
    if (id === undefined) throw layoutChanged(`UNIPA のメニューの「${label}」`);
    const form = this.#form('menuForm');
    await this.#open('POST', this.#actionOf(form), [...formPairs(form), ['menuForm:mainMenu', 'menuForm:mainMenu'], ['menuForm:mainMenu_menuid', id]]);
  }

  /** ログインの後の最初の画面 (連絡、今日の授業、履修中の授業) を開く。 */
  async openHome(): Promise<void> {
    const form = this.#form('headerForm');
    await this.#open('POST', this.#actionOf(form), [...formPairs(form), ['headerForm:logo', '']]);
  }

  /** onclick の PrimeFaces.ab を読んで送る。書き込むボタンは押さない。 */
  async click(element: Element, extra: Pairs = []): Promise<void> {
    assertReading(element);
    const call = readAjaxCall(element.getAttribute('onclick'));
    if (!call) throw layoutChanged('UNIPA のボタンの動き');
    await this.ajax(call, extra);
  }

  /** 値を入れるだけで、まだ送らない。 */
  fill(id: string, value: string): void {
    const control = this.byId(id) as HTMLInputElement | HTMLSelectElement | null;
    if (!control) throw layoutChanged(`UNIPA の入力欄 (${id})`);
    control.value = value;
    if (control.value !== value) throw new UnwcError('VALIDATION', `UNIPA の入力欄 (${id}) で選べない値: ${value}`);
  }

  /** 同じ name のチェックボックスのうち、values のものだけを選ぶ。 */
  check(name: string, values: readonly string[]): void {
    const boxes = [...this.document.getElementsByName(name)] as HTMLInputElement[];
    if (boxes.length === 0) throw layoutChanged(`UNIPA のチェックボックス (${name})`);
    for (const box of boxes) box.checked = values.includes(box.value);
  }

  /** 日付の欄に入れて、画面を切り替える。 */
  async pickDate(inputId: string, date: string): Promise<void> {
    this.fill(inputId, date);
    const source = inputId.replace(/_input$/, '');
    await this.ajax({ source, form: 'funcForm', process: source, update: '@(.portalMain)', event: 'dateSelect', resetValues: true });
  }

  /** タブを切り替える。切り替えずに中のボタンを押しても、サーバーは何もしない。 */
  async selectTab(tabsId: string, index: number): Promise<void> {
    const panel = this.byId(tabsId)?.querySelectorAll<HTMLElement>(':scope > .ui-tabs-panels > div')[index];
    const active = this.byId(`${tabsId}_activeIndex`) as HTMLInputElement | null;
    if (!panel || !active) throw layoutChanged('UNIPA のタブ');
    active.value = String(index);
    await this.ajax({ source: tabsId, form: 'funcForm', process: tabsId, update: tabsId, event: 'tabChange', resetValues: true }, [
      [`${tabsId}_newTab`, panel.id],
      [`${tabsId}_tabindex`, String(index)]
    ]);
  }

  /** 表のページを送る。first は 0 から数えた先頭の行。 */
  async turnTablePage(tableId: string, first: number, rows: number): Promise<void> {
    await this.ajax({ source: tableId, form: 'funcForm', process: tableId, update: tableId }, [
      [`${tableId}_pagination`, 'true'],
      [`${tableId}_first`, String(first)],
      [`${tableId}_rows`, String(rows)],
      [`${tableId}_skipChildren`, 'true'],
      [`${tableId}_encodeFeature`, 'true']
    ]);
  }

  async ajax(call: AjaxCall, extra: Pairs = []): Promise<void> {
    const form = this.#form(call.form ?? '');
    const pairs = [...ajaxPairs(this.document, call), ...extra, ...formPairs(form)];
    const response = await this.#request('POST', this.#actionOf(form), pairs, true);
    const text = await readText(response);
    await this.#record('POST', this.#url, text);
    if (!mediaType(response.headers).includes('xml')) {
      throw new ScreenLost('部分更新のかわりに画面が返った');
    }
    const result = applyPartial(this.#dom!, text);
    if (result.error !== undefined) throw new ScreenLost(`サーバーの誤り ${result.error}`);
    this.interrupted = false;
    if (result.redirect !== undefined) await this.#open('GET', new URL(result.redirect, this.#url));
  }

  /** 押すとファイルが返るボタン。画面は変わらない。 */
  async download(button: Element, target: SaveTarget): Promise<SavedFile> {
    assertReading(button);
    const form = button.closest('form');
    if (!form) throw layoutChanged('UNIPA のダウンロードのボタン');
    const url = this.#actionOf(form);
    const response = await this.#request('POST', url, [...formPairs(form), [button.getAttribute('name') ?? '', '']], false);
    if (response.status !== 200 || mediaType(response.headers).includes('html')) {
      await response.body?.cancel();
      throw new ScreenLost('ファイルのかわりに画面が返った');
    }
    const saved = await saveResponse(response, url, { ...target, fileName: target.fileName ?? encodedFileName(response) }).catch((error: unknown) => {
      throw error instanceof UnwcError ? error : new ConnectionFailed(error);
    });
    this.interrupted = false;
    return saved;
  }

  #form(id: string): HTMLFormElement {
    const form = this.byId(id);
    if (form?.tagName !== 'FORM') throw layoutChanged(`UNIPA のフォーム (${id})`);
    return form as HTMLFormElement;
  }

  #actionOf(form: HTMLFormElement): URL {
    return new URL(form.getAttribute('action') ?? '', this.#url);
  }

  /** 画面ごと置き換える。 */
  async #open(method: 'GET' | 'POST', url: URL, pairs?: Pairs): Promise<void> {
    let target = url;
    let response = await this.#request(method, target, pairs, false);
    for (let count = 0; response.status >= 300; count++) {
      if (count === MAX_REDIRECTS) throw new UnwcError('HTTP_ERROR', 'UNIPA のリダイレクトが多すぎる。');
      await response.body?.cancel();
      target = new URL(response.headers.get('location') ?? '', target);
      response = await this.#request('GET', target, undefined, false);
    }
    const text = await readText(response);
    await this.#record(method, target, text);
    this.close();
    this.#url = target;
    this.#dom = await openDocument(text, target.href);
    this.interrupted = false;
    // 別の画面で操作したときと、長く使わなかったとき。
    if (text === '') throw new ScreenLost('空の画面が返った');
    if (this.document.title === 'Error Page') throw new ScreenLost(textOf(this.document.querySelector('.innerInfo')).slice(0, 60) || 'Error Page');
    if (this.#entered && this.byId('loginForm')) throw new ScreenLost('ログイン画面に戻った');
  }

  async #request(method: 'GET' | 'POST', url: URL, pairs: Pairs | undefined, partial: boolean): Promise<Response> {
    const { gate } = this.#dependencies;
    if (url.origin !== this.#config.unipaBaseUrl) throw new UnwcError('BLOCKED_URL', `UNIPA の外へは通信しない: ${url.origin}`);
    this.#status = 0;
    if (!isLoopback(url.hostname)) assertOpen(new Date());
    this.interrupted = true;
    return gate.run(async () => {
      const headers: Record<string, string> = {
        'user-agent': USER_AGENT,
        'accept-language': 'ja',
        cookie: await this.#jar.getCookieString(url.href),
        ...(pairs && { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', origin: url.origin, referer: this.#url.href }),
        ...(partial && { 'faces-request': 'partial/ajax', 'x-requested-with': 'XMLHttpRequest' })
      };
      const body = pairs && new URLSearchParams(pairs).toString();
      const response = await fetch(url, { method, headers, body: body ?? null, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(
        (error: unknown) => {
          throw new ConnectionFailed(error);
        }
      );
      this.#status = response.status;
      for (const cookie of response.headers.getSetCookie()) await this.#jar.setCookie(cookie, url.href, { ignoreError: true });
      if (response.status >= 400) {
        await response.body?.cancel();
        throw new UnwcError('HTTP_ERROR', `UNIPA が誤りを返した (${response.status})。`, CONNECTION_ADVICE);
      }
      return response;
    });
  }

  async #record(method: string, url: URL, text: string): Promise<void> {
    const cookies = (await this.#jar.getCookies(url.href)).map(({ value }) => value);
    await this.#dependencies.debug.save(`unipa-${this.#kind}`, method, url, text, [this.#secret, ...cookies.filter(value => value.length >= 8)]);
  }
}

/** 書き込むボタンと、他人の書いた文の中のボタンは押さない。 */
function assertReading(element: Element): void {
  if (element.closest(WRITTEN_BY_OTHERS)) throw layoutChanged('UNIPA のボタン (本文の中にある)');
  if (element.matches('a')) {
    if (!element.matches(OPENING_LINK)) throw new UnwcError('NOT_AVAILABLE', 'UNIPA の、件名とシラバスのほかのリンクは押さない。');
    return;
  }
  const label = [element.textContent, ...['title', 'aria-label', 'value'].map(name => element.getAttribute(name) ?? '')].join(' ').trim();
  if (WRITING.test(label)) throw new UnwcError('NOT_AVAILABLE', `UNIPA の「${label.slice(0, 40)}」は、書き込みなので押さない。`);
}

async function readText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > MAX_PAGE_BYTES) throw new UnwcError('UNSUPPORTED_PAGE', 'UNIPA の画面が大きすぎる。');
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof UnwcError ? error : new ConnectionFailed(error);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** UNIPA は、ふつうの filename にも % で書いた名前を入れる。 */
function encodedFileName(response: Response): string | undefined {
  const name = fileNameFromHeader(response.headers.get('content-disposition'));
  try {
    return name && decodeURIComponent(name);
  } catch {
    return name;
  }
}

function couldNotEnter(reason: string): UnwcError {
  return new UnwcError(
    'NOT_AVAILABLE',
    `ログインを送ったが、UNIPA に入れなかった (${reason})。アカウントのロックを避けるため、同じ認証情報では UNIPA を試し直さない。WebClass は使える。`,
    '利用者に、ブラウザーで UNIPA に入れるかを確かめてもらう。知らせの画面が出ていたら、そこで済ませてもらう。その後、サーバーを起動し直す。'
  );
}

/** 毎日 3:00〜5:30 (日本時間) は、UNIPA が止まる。 */
export function assertOpen(now: Date): void {
  const minutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 9 * 60) % (24 * 60);
  if (minutes >= 180 && minutes < 330) {
    throw new UnwcError('NOT_AVAILABLE', 'UNIPA は毎日 3:00〜5:30 (日本時間) に止まるので、つながない。', '5:30 を過ぎてからやり直す。');
  }
}
