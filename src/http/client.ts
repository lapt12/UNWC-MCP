import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { CookieJar } from 'tough-cookie';

import { VERSION } from '../config.ts';
import type { Config } from '../config.ts';
import type { CredentialStore } from '../credentials.ts';
import { layoutChanged, UnwcError } from '../errors.ts';
import { withDocument } from '../html/dom.ts';
import { collectForm } from '../html/form.ts';
import type { DebugRecorder } from './debug.ts';
import { mediaType, saveResponse } from './files.ts';
import type { SavedFile, SaveTarget } from './files.ts';
import {
  assertAssetAllowed,
  assertGetAllowed,
  assertPostAllowed,
  assertSameOrigin,
  contentsIdOf,
  isContentOpening,
  isInfoScreen,
  isLoginUrl,
  isLogoutUrl,
  isSameOrigin,
  paths
} from './urls.ts';
import type { GetPolicy, SessionName } from './urls.ts';

export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 ' +
  `unwc-mcp/${VERSION}`;

const MAX_REDIRECTS = 8;
const GET_RETRIES = 2;
const JS_REDIRECT_MAX_LENGTH = 3000;
const PAGE_TIMEOUT_MS = 120_000;
// 大きなファイルの提出には時間がかかる。
const POST_TIMEOUT_MS = 10 * 60_000;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
// 手元の実物は、ほとんどが 400 KB まで。ファイルの中身を直に埋め込んだ 15 MB ほどの資料もあるが、
// jsdom は HTML の 150 倍ほどのメモリーを使うので、読まずに断る。
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

export interface Page {
  /** リダイレクトを追った後の URL。相対リンクの基準になる。 */
  url: string;
  html: string;
  /** JavaScript で先へ移された、途中の短い画面。alert の文など、着いた先に出ない知らせが残っていることがある。 */
  passed?: Page[];
}

export interface Media {
  url: string;
  contentType: string;
  data: Buffer;
}

export interface GetOptions {
  /** do_contents.php を開いてよいか。種類を確かめた資料と掲示板か、確認を取った受験のときだけ true にする。 */
  openContent?: boolean;
  /** 「採点・終了」か中断を送るときだけ true にする。応答が移す do_contents.php のうち、開き直す印も始める印も無いものを追う。 */
  leaveContent?: boolean;
}

export interface PostJsonOptions {
  /** 既定は、大きなファイルの提出に合わせた 10 分。 */
  timeoutMs?: number;
}

/** プロセス全体で要求を 1 つずつにし、前の応答から間をあける。全部のセッションで 1 つを共有する。 */
export class RequestGate {
  readonly #intervalMs: number;
  #last: Promise<unknown> = Promise.resolve();
  #lastEnd = -Infinity;

  constructor(intervalMs: number) {
    this.#intervalMs = intervalMs;
  }

  run<T>(request: () => Promise<T>): Promise<T> {
    const turn = this.#last.then(async () => {
      const wait = this.#lastEnd + this.#intervalMs - performance.now();
      if (wait > 0) await sleep(wait);
      try {
        return await request();
      } finally {
        this.#lastEnd = performance.now();
      }
    });
    this.#last = turn.catch(() => undefined);
    return turn;
  }
}

export interface ClientDependencies {
  config: Config;
  credentials: CredentialStore;
  gate: RequestGate;
  debug: DebugRecorder;
}

/** 応答 1 つ。HTML は text に、ほかは読み手 (BodyReader) が body に入れる。 */
interface Reply<T> {
  url: URL;
  status: number;
  contentType: string;
  /** 次に移る先。HTTP のリダイレクトか、短いページの location への代入。 */
  next: URL | undefined;
  html: { bytes: Buffer; text: string } | undefined;
  body: T | undefined;
  passed?: Page[];
}

type BodyReader<T> = (response: Response, url: URL) => Promise<T>;

/** ログイン画面へ移された。まだログインし直していない。 */
class LoginRequired {
  /** ログイン画面か、そこへの移動を返した URL。 */
  readonly from: URL;

  constructor(from: URL) {
    this.from = from;
  }
}

/** 1 つの Cookie の入れ物と、1 回のログインを持つ。最初に使うときにログインする。 */
export class WebClassClient {
  readonly #session: SessionName;
  readonly #config: Config;
  readonly #credentials: CredentialStore;
  readonly #gate: RequestGate;
  readonly #debug: DebugRecorder;
  #jar = new CookieJar();
  #loggedIn = false;
  /** 今いる授業。ほかの授業のページを開くと、本物はログアウトへ移す。 */
  #courseId: string | undefined;
  #loggingIn: Promise<void> | undefined;
  #held = false;
  #secret: string | undefined;

  constructor(session: SessionName, { config, credentials, gate, debug }: ClientDependencies) {
    this.#session = session;
    this.#config = config;
    this.#credentials = credentials;
    this.#gate = gate;
    this.#debug = debug;
  }

  get loggedIn(): boolean {
    return this.#loggedIn;
  }

  /** 受験を始めたら呼ぶ。黙ってログインし直すと、次の POST が新しいセッションから古い画面を送るので、切れたら SESSION_EXPIRED で止める。 */
  holdSession(): void {
    this.#held = true;
  }

  /** 受験が終わったら呼ぶ。切れていれば、次に使うときにログインし直す。 */
  releaseSession(): void {
    this.#held = false;
  }

  /** ページを取る。リダイレクトを追い、セッションが切れていたら 1 回だけログインし直して取り直す。 */
  async get(url: string, options: GetOptions = {}): Promise<Page> {
    const reply = await this.#getAuthenticated(url, options, readText);
    return toPage(reply);
  }

  async getJson(url: string): Promise<unknown> {
    const reply = await this.#getAuthenticated(url, {}, readText, { 'x-requested-with': 'XMLHttpRequest' });
    return parseJson(reply.body ?? reply.html?.text ?? '', () => layoutChanged(`JSON の応答 (${reply.url.pathname})`));
  }

  /**
   * 教材の素材 (画像や音声など) を、64 MiB までメモリーに読む。
   * WebClass の外なら、許したホストだけから Cookie なしで取る。
   */
  async getMedia(url: string): Promise<Media> {
    const target = this.#resolve(url);
    const reply = isSameOrigin(target, this.#config)
      ? await this.#getAuthenticated(url, {}, readLimited)
      : await this.#getAsset(target, readLimited);
    if (!reply.body) throw new UnwcError('UNSUPPORTED_PAGE', `画像や音声でなく、HTML が返った: ${reply.url.pathname}`);
    return { url: reply.url.href, contentType: reply.contentType, data: reply.body };
  }

  /** ファイルを流しながら保存する。HTML の画面が返ったら、保存せずに UNSUPPORTED_PAGE で止める (file_down.php は先にリンクを読むこと)。 */
  async download(url: string, target: SaveTarget): Promise<SavedFile> {
    const from = this.#resolve(url);
    const save: BodyReader<SavedFile> = (response, responseUrl) => saveResponse(response, responseUrl, target);
    const reply = isSameOrigin(from, this.#config) ? await this.#getAuthenticated(url, {}, save) : await this.#getAsset(from, save);
    if (reply.body) return reply.body;
    // HTML か、形式の指定が無い応答。HTML かどうかは saveResponse が見分けて断る。
    const html = new Response(new Uint8Array(reply.html?.bytes ?? []), { headers: { 'content-type': reply.contentType } });
    return saveResponse(html, reply.url, target);
  }

  /**
   * フォームを 1 回だけ送る。何があっても送り直さない。
   * FormData なら multipart/form-data、URLSearchParams なら application/x-www-form-urlencoded になる。
   */
  async post(url: string, body: FormData | URLSearchParams, options: GetOptions = {}): Promise<Page> {
    const first = await this.#postOnce(url, body, {});
    if (!first.next) return toPage(first);
    let last: Reply<string> | LoginRequired;
    try {
      last = await this.#follow(first, this.#policy(options), readText, {});
    } catch (error) {
      if (isUncertain(error) && !options.leaveContent) throw error;
      // 送った後に通る do_contents.php で失敗したのを、教材を開けなかったと伝えない。
      throw uncertain(`送った後の画面を開けなかった (${messageOf(error).replace(OPENING_UNCERTAIN, '')})`, error);
    }
    if (last instanceof LoginRequired) {
      this.#loggedIn = false;
      // 「開始」が受け付けられないと、教材を開く URL の応答が、そのままログイン画面へ移す (実物)。まだ何も始まっていない。
      if (options.openContent && (isContentOpening(last.from) || isInfoScreen(last.from))) {
        throw new UnwcError('SESSION_EXPIRED', '教材を開けずに、ログイン画面へ移された。', 'もう一度開く。');
      }
      throw uncertain('送った後の画面でセッションが切れた');
    }
    return toPage(last);
  }

  /** 画面の JavaScript が使う API へ 1 回だけ送り、JSON を読む。 */
  async postJson(url: string, body: FormData | URLSearchParams, { timeoutMs }: PostJsonOptions = {}): Promise<unknown> {
    const reply = await this.#postOnce(url, body, { 'x-requested-with': 'XMLHttpRequest' }, timeoutMs);
    return parseJson(reply.body ?? reply.html?.text ?? '', () => uncertain(`JSON でない応答が返った (${reply.url.pathname})`));
  }

  /** ログインする。setup が、保存した認証情報を試すときにも使う。 */
  login(): Promise<void> {
    this.#loggingIn ??= this.#login().finally(() => {
      this.#loggingIn = undefined;
    });
    return this.#loggingIn;
  }

  async #ensureLoggedIn(): Promise<void> {
    if (this.#loggedIn) return;
    if (this.#held) {
      throw new UnwcError(
        'SESSION_EXPIRED',
        '受験中のセッションが切れている。ログインし直すと、開いていた画面が古くなるので、自動ではログインし直していない。',
        '受験の今の状態を確かめてから、続けるかを決める。'
      );
    }
    await this.login();
  }

  async #login(): Promise<void> {
    const credentials = await this.#credentials.forLogin();
    this.#secret = credentials.password;
    this.#jar = new CookieJar();
    this.#loggedIn = false;
    this.#courseId = undefined;

    const policy = this.#policy({});
    const opened = await this.#getFollowing(this.#resolve(paths.login), policy, readText, {}, false);
    const loginPage = expectPage(opened);
    // 毎回変わる token があるので、フォームを取り直して隠し項目ごと送る。
    const submission = await withDocument(loginPage.html?.text ?? '', loginPage.url.href, document => {
      const form = document.querySelector<HTMLFormElement>('form[name="login"]');
      const username = form?.querySelector<HTMLInputElement>('input[name="username"]');
      const password = form?.querySelector<HTMLInputElement>('input[name="val"]');
      if (!form || !username || !password) throw layoutChanged('ログインのフォーム');
      username.value = credentials.username;
      password.value = credentials.password;
      const userAgent = form.querySelector<HTMLInputElement>('input[name="useragent"]');
      if (userAgent) userAgent.value = USER_AGENT;
      return collectForm(form);
    });
    submission.body.set('login', 'ログイン');

    const target = this.#resolve(submission.url);
    assertSameOrigin(target, this.#config);
    const answer = await this.#exchange('POST', target, readText, {}, submission.body).catch((error: unknown) => {
      throw networkError('POST', target, error);
    });
    // ロックなどの知らせかもしれないので、4xx では同じ認証情報を試し直さない。
    if (answer.status >= 400 && answer.status < 500) throw this.#credentials.reject(credentials, 'WebClass', `HTTP ${answer.status}`);
    if (answer.status >= 500) throw httpError('POST', target, answer.status);
    // 失敗したときの画面は未確認。移動の指示が無いか、着いた先がログイン画面なら、失敗とみなす。
    if (!answer.next) throw this.#credentials.reject(credentials, 'WebClass');
    const landed = expectPage(await this.#follow(answer, policy, readText, {}, false));
    if (isLoginPage(landed.html?.text)) throw this.#credentials.reject(credentials, 'WebClass');
    this.#loggedIn = true;
  }

  #policy({ openContent = false, leaveContent = false }: GetOptions): GetPolicy {
    return { session: this.#session, openContent, leaveContent };
  }

  #resolve(url: string): URL {
    const resolved = URL.parse(url, this.#config.baseUrl);
    if (!resolved) throw new UnwcError('VALIDATION', 'URL の形が正しくない。');
    return resolved;
  }

  async #getAuthenticated<T>(
    url: string,
    options: GetOptions,
    read: BodyReader<T>,
    headers: Record<string, string> = {}
  ): Promise<Reply<T>> {
    const target = this.#resolve(url);
    const policy = this.#policy(options);
    // 拒む URL のためにログインしない。
    assertGetAllowed(target, this.#config, policy);
    const open = async () => {
      await this.#ensureLoggedIn();
      return (await this.#enterCourseOf(target)) ?? this.#getFollowing(target, policy, read, headers);
    };
    let reply = await open();
    if (reply instanceof LoginRequired) {
      this.#loggedIn = false;
      reply = await open();
    }
    if (reply instanceof LoginRequired) {
      this.#loggedIn = false;
      throw new UnwcError(
        'SESSION_EXPIRED',
        `ログインし直しても、ページを開けなかった: ${target.pathname}`,
        '開く権限があるかと、ほかの端末で同時にログインしていないかを確かめる。'
      );
    }
    return reply;
  }

  /** 授業の中のページなら、先にその授業へ入る。ログインし直した後にも要る。 */
  async #enterCourseOf(target: URL): Promise<LoginRequired | undefined> {
    const course = coursePathOf(target);
    if (!course || course.rest === 'login' || course.id === this.#courseId) return undefined;
    const entered = await this.#getFollowing(this.#resolve(paths.courseLogin(course.id)), this.#policy({}), readText, {});
    if (entered instanceof LoginRequired) return entered;
    if (this.#courseId !== course.id) {
      throw new UnwcError('NOT_FOUND', '授業のページを開けず、別のページへ移された。', 'webclass_list_courses で course_id を確かめる。');
    }
    return undefined;
  }

  async #getFollowing<T>(url: URL, policy: GetPolicy, read: BodyReader<T>, headers: Record<string, string>, stopAtLogin = true) {
    assertGetAllowed(url, this.#config, policy);
    return this.#follow(await this.#getOnce(url, read, headers), policy, read, headers, stopAtLogin);
  }

  /** HTTP と JavaScript のリダイレクトを、合わせて 8 回まで GET で追う。 */
  async #follow<T>(
    first: Reply<T>,
    policy: GetPolicy,
    read: BodyReader<T>,
    headers: Record<string, string>,
    stopAtLogin = true
  ): Promise<Reply<T> | LoginRequired> {
    let reply = first;
    const passed: Page[] = [];
    // この要求の中で開いた教材。説明画面などから移されて開いたものも入る。
    const opened = new Set<string>();
    // 説明画面へ移されたのなら、まだ始まっていない。ほかの画面なら、もう利用回数を使っている。
    const isUsed = (url: URL): boolean => opened.size > 0 && !isInfoScreen(url);
    const loginRequired = (from: URL): LoginRequired => {
      // 開いた後で切れたのなら、ログインし直して開くと 2 回目になる。
      if (isUsed(from)) throw openingUncertain(first.url, '開いた後でセッションが切れた');
      return new LoginRequired(from);
    };
    let count = 0;
    for (; reply.next; count++) {
      const { next } = reply;
      if (stopAtLogin && isLoginUrl(next)) return loginRequired(reply.url);
      if (isContentOpening(reply.url)) opened.add(openingKey(reply.url));
      // 教材を開く URL へ戻され続けると、そのたびに利用回数を使う。
      if (opened.has(openingKey(next))) throw openingUncertain(next, '同じ教材をもう一度開くよう求められた');
      if (count === MAX_REDIRECTS) {
        if (isUsed(next)) throw openingUncertain(next, '開いた後のリダイレクトが多すぎる');
        throw new UnwcError('HTTP_ERROR', `リダイレクトが多すぎる: ${first.url.pathname}`);
      }
      try {
        assertGetAllowed(next, this.#config, policy);
        assertSameContents(first.url, next, policy);
      } catch (error) {
        // 始まった後に、外のサーバーなどへ移されたのかもしれない。開く GET か説明画面がログアウトへ移したのなら、断られている。
        const isRefused = isLogoutUrl(next) && (isContentOpening(reply.url) || isInfoScreen(reply.url));
        if (policy.session === 'attempt' && isUsed(next) && !isRefused) throw openingUncertain(next, messageOf(error), error);
        throw error;
      }
      if (reply.html) passed.push({ url: reply.url.href, html: reply.html.text });
      reply = await this.#getOnce(next, read, headers).catch((error: unknown) => {
        if (!isUsed(next) || isUncertain(error)) throw error;
        throw openingUncertain(next, `開いた後の画面を取れなかった (${messageOf(error)})`, error);
      });
    }
    if (stopAtLogin && isLoginPage(reply.html?.text)) return loginRequired(reply.url);
    return passed.length === 0 ? reply : { ...reply, passed };
  }

  #getOnce<T>(url: URL, read: BodyReader<T>, headers: Record<string, string>): Promise<Reply<T>> {
    if (isContentOpening(url)) return this.#openOnce(url, read, headers);
    return this.#withRetries(url, () => this.#exchange('GET', url, read, headers));
  }

  /** 教材を開く GET は、利用回数を使い、受験を始めることがある。POST と同じく、やり直さない。 */
  async #openOnce<T>(url: URL, read: BodyReader<T>, headers: Record<string, string>): Promise<Reply<T>> {
    const reply = await this.#exchange('GET', url, read, headers).catch((error: unknown) => {
      if (wasNotSent(error)) throw networkError('GET', url, error);
      // UnwcError は、届いた応答を読めなかったときのもの。
      throw openingUncertain(url, error instanceof UnwcError ? error.message : `途中で通信が切れた (${reasonOf(error)})`, error);
    });
    if (reply.status >= 500) throw openingUncertain(url, `サーバーの誤りが返った (${reply.status})`);
    if (reply.status >= 400) throw httpError('GET', url, reply.status);
    return reply;
  }

  /** Cookie を付けずに取る。リダイレクトの先も、許したホストだけにする。 */
  async #getAsset<T>(url: URL, read: BodyReader<T>): Promise<Reply<T>> {
    let target = url;
    for (let count = 0; count <= MAX_REDIRECTS; count++) {
      assertAssetAllowed(target, this.#config);
      const reply = await this.#withRetries(target, () => this.#exchangeAnonymous(target, read));
      if (!reply.next) return reply;
      target = reply.next;
    }
    throw new UnwcError('HTTP_ERROR', `リダイレクトが多すぎる: ${url.origin}`);
  }

  /** 通信の失敗と 5xx だけを、2 回までやり直す。GET だけに使う。 */
  async #withRetries<T>(url: URL, exchange: () => Promise<Reply<T>>): Promise<Reply<T>> {
    for (let attempt = 0; ; attempt++) {
      let failure: UnwcError;
      try {
        const reply = await exchange();
        if (reply.status < 400) return reply;
        failure = httpError('GET', url, reply.status);
        if (reply.status < 500) throw failure;
      } catch (error) {
        if (error instanceof UnwcError) throw error;
        failure = networkError('GET', url, error);
      }
      if (attempt === GET_RETRIES) throw failure;
      await sleep(this.#config.requestIntervalMs * 2 ** attempt);
    }
  }

  async #postOnce(
    url: string,
    body: FormData | URLSearchParams,
    headers: Record<string, string>,
    timeoutMs = POST_TIMEOUT_MS
  ): Promise<Reply<string>> {
    const target = this.#resolve(url);
    assertPostAllowed(target, this.#config, this.#session);
    await this.#ensureLoggedIn();
    const reply = await this.#exchange('POST', target, readText, headers, body, timeoutMs).catch((error: unknown) => {
      if (wasNotSent(error)) throw networkError('POST', target, error);
      throw uncertain(error instanceof UnwcError ? error.message : `送信の途中で通信が切れた (${reasonOf(error)})`, error);
    });
    if ((reply.next && isLoginUrl(reply.next)) || isLoginPage(reply.html?.text)) {
      this.#loggedIn = false;
      throw new UnwcError(
        'SESSION_EXPIRED',
        'セッションが切れていたので、送信は届いていない。自動では送り直していない。',
        '画面の今の状態を読み直してから、もう一度操作する。'
      );
    }
    if (reply.status === 307 || reply.status === 308) throw uncertain(`同じ内容を別の場所へ送り直すよう求められた (${reply.status})`);
    if (reply.status >= 500) throw uncertain(`サーバーの誤りが返った (${reply.status})`);
    if (reply.status >= 400) throw httpError('POST', target, reply.status);
    return reply;
  }

  /** Cookie つきの要求 1 つ。ここより外で、同じオリジンかどうかを確かめておく。 */
  async #exchange<T>(
    method: 'GET' | 'POST',
    url: URL,
    read: BodyReader<T>,
    headers: Record<string, string>,
    body?: FormData | URLSearchParams,
    postTimeoutMs = POST_TIMEOUT_MS
  ): Promise<Reply<T>> {
    assertSameOrigin(url, this.#config);
    const jar = this.#jar;
    const payload = body && (await toPayload(body));
    return this.#gate.run(async () => {
      const cookie = await jar.getCookieString(url.href);
      const response = await fetch(url, {
        method,
        redirect: 'manual',
        headers: {
          ...COMMON_HEADERS,
          ...headers,
          ...payload?.headers,
          ...(cookie !== '' && { cookie }),
          // 今あるフォームは、どれも自分を表示したページへ送る。
          ...(method === 'POST' && { origin: this.#config.baseUrl, referer: url.href })
        },
        ...payload?.init,
        ...(method === 'POST' ? { signal: AbortSignal.timeout(postTimeoutMs) } : read === readText && { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) })
      } as RequestInit);
      for (const header of response.headers.getSetCookie()) await jar.setCookie(header, url.href, { ignoreError: true });
      const reply = await toReply(response, url, read);
      const course = method === 'GET' ? coursePathOf(url) : undefined;
      if (course?.rest === 'login') this.#courseId = undefined;
      else if (course?.rest === '' && reply.status < 400 && reply.html && !reply.next) this.#courseId = course.id;
      if (reply.html) {
        const cookies = (await jar.getCookies(url.href)).map(({ value }) => value);
        await this.#debug.save(this.#session, method, url, reply.html.text, [this.#secret ?? '', ...cookies.filter(value => value.length >= 8)]);
      }
      return reply;
    });
  }

  #exchangeAnonymous<T>(url: URL, read: BodyReader<T>): Promise<Reply<T>> {
    return this.#gate.run(async () => {
      const response = await fetch(url, { redirect: 'manual', headers: COMMON_HEADERS });
      const next = httpRedirect(response, url);
      const failed = next !== undefined || response.status >= 400;
      if (failed) await response.body?.cancel();
      const body = failed ? undefined : await read(response, url);
      return { url, status: response.status, contentType: mediaType(response.headers), next, html: undefined, body };
    });
  }
}

function coursePathOf(url: URL): { id: string; rest: string } | undefined {
  const [, id, rest] = /^\/webclass\/course\.php\/([^/]+)\/(.*)$/.exec(url.pathname) ?? [];
  return id === undefined || rest === undefined ? undefined : { id: decodeURIComponent(id), rest };
}

const COMMON_HEADERS = {
  'user-agent': USER_AGENT,
  accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'accept-language': 'ja,en;q=0.5',
  // つなぎ直さずに使い回すと、サーバーが閉じた接続に POST して、届いたか分からなくなることがある。
  connection: 'close'
};

/**
 * 本文をストリームで渡す。fetch は、送り直せる形の本文だと、421 の応答のときに自分で POST をもう 1 回送る。
 * 長さを付けないと chunked になり、受け取れないサーバーがある。
 */
async function toPayload(body: FormData | URLSearchParams): Promise<{ init: object; headers: Record<string, string> }> {
  const bytes = body instanceof FormData ? encodeMultipart(body) : new Blob([body.toString()], { type: 'application/x-www-form-urlencoded;charset=UTF-8' });
  return {
    init: { body: bytes.stream(), duplex: 'half' },
    headers: { 'content-type': bytes.type, 'content-length': String(bytes.size) }
  };
}

/** Node の FormData は、選んでいないファイル欄 (名前が空の File) の filename を落とす。ブラウザーは filename="" を付けるので、自分で組み立てる。 */
function encodeMultipart(form: FormData): Blob {
  const boundary = `----unwcmcp${randomUUID().replaceAll('-', '')}`;
  const quote = (text: string) => `"${text.replaceAll('\n', '%0A').replaceAll('\r', '%0D').replaceAll('"', '%22')}"`;
  const crlf = (text: string) => text.replace(/\r\n?|\n/g, '\r\n');
  const parts: (string | Blob)[] = [];
  for (const [name, value] of form) {
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name=${quote(crlf(name))}`);
    if (typeof value === 'string') parts.push(`\r\n\r\n${crlf(value)}\r\n`);
    else parts.push(`; filename=${quote(value.name)}\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`, value, '\r\n');
  }
  // Blob の type は小文字になるので、区切りに大文字を使わない。
  return new Blob([...parts, `--${boundary}--\r\n`], { type: `multipart/form-data; boundary=${boundary}` });
}

function toPage(reply: Reply<string>): Page {
  const page: Page = { url: reply.url.href, html: reply.html?.text ?? reply.body ?? '' };
  return reply.passed ? { ...page, passed: reply.passed } : page;
}

/** 確認を取った教材から、別の教材へ移されて受験を始めないようにする。(link) 付きのテストがこう動くかは未確認。 */
function assertSameContents(from: URL, next: URL, { session }: GetPolicy): void {
  const expected = contentsIdOf(from);
  if (session !== 'attempt' || !isContentOpening(next) || expected === undefined || contentsIdOf(next) === expected) return;
  throw new UnwcError('BLOCKED_URL', '確認したものと別の教材へ移されたので、開かずに止めた。', 'ブラウザーで操作する。');
}

async function toReply<T>(response: Response, url: URL, read: BodyReader<T>): Promise<Reply<T>> {
  const contentType = mediaType(response.headers);
  const reply = { url, status: response.status, contentType, html: undefined, body: undefined };
  const next = httpRedirect(response, url);
  if (next) {
    await response.body?.cancel();
    return { ...reply, next };
  }
  if (contentType === '' || contentType.includes('html') || response.status >= 400) {
    const bytes = await readBytes(response, url, MAX_PAGE_BYTES);
    const text = decodeText(bytes, response.headers);
    return { ...reply, next: response.status < 400 ? findJsRedirect(text, url) : undefined, html: { bytes, text } };
  }
  return { ...reply, next: undefined, body: await read(response, url) };
}

function httpRedirect(response: Response, url: URL): URL | undefined {
  if (![301, 302, 303, 307, 308].includes(response.status)) return undefined;
  const location = response.headers.get('location');
  // fetch はヘッダーを 1 バイト 1 文字で渡す。日本語の名前が生の UTF-8 で来たら戻す。
  const next = location === null ? null : URL.parse(Buffer.from(location, 'latin1').toString('utf8'), url);
  if (!next) throw new UnwcError('HTTP_ERROR', `移動の先が分からない応答が返った (${response.status}): ${url.pathname}`);
  return next;
}

const JS_STRING = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|<!--[^\n]*|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|[\s\S]/g;
const JS_REDIRECT =
  /(?:^|;|(?<!\b(?:if|else|for|while)\b[^;\n]*\s*)\n)\s*(?:window\.)?(?:top\.|parent\.|self\.|document\.)?location(?:\.href)?\s*=\s*"(\d+)"(?!\s*\+)/;

/**
 * WebClass は、画面の移動の多くを script の中の location への代入で行う。
 * 短いページの、読み込むとすぐに必ず動く代入だけを追う。関数や if の中は追わない。
 * 実物の短いページでは、受験の画面 (qstn_frame.php) が、幅の狭い端末のときだけスマートフォン用の画面へ移す if を持つ。
 * location.replace は、実物の短いページに無いので追わない。
 */
export function findJsRedirect(html: string, url: URL): URL | undefined {
  // frameset は、枠の中が本体なので、それ自体が着いた先である。
  if (html.length > JS_REDIRECT_MAX_LENGTH || /<frameset\b/i.test(html)) return undefined;
  // HTML のコメントの中の script は動かない。
  for (const [, script] of html.matchAll(/<!--[\s\S]*?-->|<script\b[^>]*>([\s\S]*?)<\/script/gi)) {
    const target = script === undefined ? undefined : unconditionalJump(script);
    if (target === undefined) continue;
    const decoded = target
      .replace(/\\u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
      .replaceAll('\\/', '/')
      .replaceAll('&amp;', '&');
    const next = URL.parse(decoded, url);
    // javascript:history.back() や #top は、別のページへの移動ではない。
    const moves = next !== null && /^https?:$/.test(next.protocol) && !(next.hash !== '' && withoutHash(next) === withoutHash(url));
    return moves ? next : undefined;
  }
  return undefined;
}

const withoutHash = (url: URL): string => url.href.replace(/#.*/, '');

/** 教材を開く URL を比べる形。acs_ と rnd は、応答ごとに変わる。 */
function openingKey(url: URL): string {
  const key = new URL(url);
  key.searchParams.delete('acs_');
  key.searchParams.delete('rnd');
  return withoutHash(key);
}

/** コメントと { } の中を除き、文字列を番号に置き換えてから、文の頭の代入を探す。 */
function unconditionalJump(script: string): string | undefined {
  const strings: string[] = [];
  let depth = 0;
  const code = script.replace(JS_STRING, (token: string, double?: string, single?: string) => {
    if (token === '{') depth++;
    if (token === '}') {
      depth = Math.max(0, depth - 1);
      return depth === 0 ? ';' : ' ';
    }
    if (depth > 0) return ' ';
    const text = double ?? single;
    if (text !== undefined) return `"${strings.push(text) - 1}"`;
    return token.length > 1 ? ' ' : token;
  });
  const index = JS_REDIRECT.exec(code)?.[1];
  return index === undefined ? undefined : strings[Number(index)];
}

export function isLoginPage(html: string | undefined): boolean {
  // 要素の名前まで見る。送った回答の写しなどに name="login" の文字があっても、ログイン画面とみなさない。
  // 閉じていないタグが並ぶ大きな HTML で遅くならないよう、次の < で止める。
  return html !== undefined && /<form\b[^<>]*\sname=["']?login["'\s>]/i.test(html) && /<input\b[^<>]*\sname=["']?val["'\s/>]/i.test(html);
}

function expectPage<T>(reply: Reply<T> | LoginRequired): Reply<T> {
  if (reply instanceof LoginRequired) throw new UnwcError('SESSION_EXPIRED', 'ログイン画面へ戻された。');
  return reply;
}

function decodeText(bytes: Buffer, headers: Headers): string {
  const charset = /charset\s*=\s*"?([\w-]+)/i.exec(headers.get('content-type') ?? '')?.[1] ?? metaCharset(bytes, headers) ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** ブラウザーと同じく、先頭の 1024 バイトだけを見る。meta を読めた時点で、UTF-16 ではありえない。 */
function metaCharset(bytes: Buffer, headers: Headers): string | undefined {
  if (!/^$|html/.test(mediaType(headers))) return undefined;
  const head = bytes.subarray(0, 1024).toString('latin1').replace(/<!--[\s\S]*?-->/g, '');
  return /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*(?!utf-16)([\w-]+)/i.exec(head)?.[1];
}

const readText: BodyReader<string> = async (response, url) => {
  const type = mediaType(response.headers);
  if (!/^text\/|json|xml|javascript/.test(type)) {
    await response.body?.cancel();
    throw new UnwcError('UNSUPPORTED_PAGE', `ページでなくファイル (${type}) が返った: ${url.pathname}`);
  }
  return decodeText(await readBytes(response, url, MAX_PAGE_BYTES), response.headers);
};

const readLimited: BodyReader<Buffer> = (response, url) => readBytes(response, url, MAX_MEDIA_BYTES);

async function readBytes(response: Response, url: URL, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > limit) throw new UnwcError('UNSUPPORTED_PAGE', `${limit / 1024 / 1024} MiB を超えるので読み込まない: ${url.pathname}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(text: string, failure: () => UnwcError): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw failure();
  }
}

function httpError(method: string, url: URL, status: number): UnwcError {
  if (status === 404) return new UnwcError('NOT_FOUND', `ページが見つからない: ${url.pathname}`);
  return new UnwcError('HTTP_ERROR', `WebClass が誤りを返した (${status}): ${method} ${url.pathname}`);
}

function networkError(method: string, url: URL, error: unknown): UnwcError {
  if (error instanceof UnwcError) return error;
  return new UnwcError('HTTP_ERROR', `WebClass と通信できなかった (${reasonOf(error)}): ${method} ${url.pathname}`, '通信の状態を確かめて、時間をおいて試す。', {
    cause: error
  });
}

const isUncertain = (error: unknown): boolean => error instanceof UnwcError && error.code === 'OPERATION_UNCERTAIN';

function uncertain(reason: string, cause?: unknown): UnwcError {
  return new UnwcError(
    'OPERATION_UNCERTAIN',
    `送信の結果が分からない: ${reason.replace(/。$/, '')}。`,
    '送り直さない。利用者に、ブラウザーの画面で届いているかを確かめてもらう。',
    { cause }
  );
}

function reasonOf(error: unknown): string {
  const { name, cause } = error as Error & { cause?: { code?: unknown } };
  return typeof cause?.code === 'string' ? cause.code : name;
}

const messageOf = (error: unknown): string => (error as Error).message.replace(/。$/, '');

const OPENING_UNCERTAIN = '教材を開けたか分からない: ';

/** 教材を開く要求を送った後で、始まったかどうかを確かめられないとき。 */
export function openingUncertain(url: URL, reason: string, cause?: unknown): UnwcError {
  return new UnwcError(
    'OPERATION_UNCERTAIN',
    `${OPENING_UNCERTAIN}${reason}${reason.includes(url.pathname) ? '' : `: ${url.pathname}`}`,
    '利用回数を使ったか、受験が始まったおそれがある。開き直す前に、教材の利用回数と回答の履歴を確かめる。',
    { cause }
  );
}

/** 接続の前に失敗したと言えるものだけ。 */
function wasNotSent(error: unknown): boolean {
  // EHOSTUNREACH などは、つながった後の読み書きでも、経路が切れると出る。
  const syscall = (error as { cause?: { syscall?: unknown } }).cause?.syscall;
  if (syscall === 'read' || syscall === 'write') return false;
  return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(reasonOf(error));
}
