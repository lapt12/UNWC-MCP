import { isLoopback } from '../config.ts';
import type { Config } from '../config.ts';
import { UnwcError } from '../errors.ts';

export type SessionName = 'top' | 'info' | 'material' | 'attempt';

export const paths = {
  login: '/webclass/login.php',
  top: '/webclass/index.php',
  topOf: (year: string, semester: string) => `/webclass/index.php?${new URLSearchParams({ year, semester })}`,
  course: (courseId: string) => `/webclass/course.php/${encodeURIComponent(courseId)}/`,
  courseLogin: (courseId: string) => `/webclass/course.php/${encodeURIComponent(courseId)}/login`,
  contentInfo: (contentsId: string) =>
    `/webclass/show_info.php?${new URLSearchParams({ language: 'JAPANESE', content_mode: 'i', mbl: '1', set_contents_id: contentsId })}`,
  /** 資料と掲示板のほかは、開くだけで受験が始まることがある。 */
  openContent: (contentsId: string) => `/webclass/do_contents.php?${new URLSearchParams({ reset_status: '1', set_contents_id: contentsId })}`
};

/** acs_ はページを開くたびに変わるトークン。道具の結果、記録、比較に使う URL からは外す。 */
export function stripToken(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('acs_');
  return parsed.href;
}

export function isSameOrigin(url: URL, config: Config): boolean {
  // blob: の URL の origin は、中の URL のものになる。
  return url.origin === config.baseUrl && url.protocol === new URL(config.baseUrl).protocol;
}

/** ログインへ戻す URL か。セッション切れの印に使う。 */
export function isLoginUrl(url: URL): boolean {
  return scriptPath(url) === paths.login;
}

const LOGOUT = /^\/webclass\/(?:.*\/)?logout\b/;

export function isLogoutUrl(url: URL): boolean {
  return LOGOUT.test(scriptPath(url));
}

/** どのセッションでも GET しない。 */
const ALWAYS_BLOCKED = [
  LOGOUT,
  /\/contents\/[^/]+\/exec\b/,
  /^\/webclass\/user(?:\.php)?\/switchlanguage\b/
];

/**
 * 教材の中身の画面。info が 1 度でも開くと、その後の show_info.php に別の資料が出る。
 * 設計の禁止の一覧に足したもの: show_info.php から先へ移されたときに止める (実際に移されるかは未確認)。
 */
const CONTENT_SCREENS = [
  /^\/webclass\/(?:d?qstn_|textbook\b|txtbk|loadit\b)/,
  /^\/webclass\/mbl(?:\.php)?\/(?:bbs|questions|textbooks)(?:\/|$)/
];

/** top が 1 度でも授業に入ると、受信箱と未読の数がその授業の分だけになる。 */
const COURSE_SCREENS = /^\/webclass\/(?:course|show_info)\b/;

/** 受験の画面と、回答の送り先。 */
const ANSWER_SCREENS = /^\/webclass\/(?:d?qstn_|mbl(?:\.php)?\/questions(?:\/|$))/;
/** 説明画面の「開始」の送り先と、教材を開く URL。 */
const OPENING_SCREENS = /^\/webclass\/(?:show_info|do_contents)\b/;

/** GET するだけで、利用回数を使うか、受験が始まる URL か。 */
export function isContentOpening(url: URL): boolean {
  return /^\/webclass\/do_contents\b/.test(scriptPath(url));
}

/** 開く前に止まる説明画面か。ここでは、まだ利用回数を使っていない。 */
export function isInfoScreen(url: URL): boolean {
  return /^\/webclass\/show_(?:frame|info)\b/.test(scriptPath(url));
}

/** 同じ名前が 2 つあるときは、PHP と同じく後ろを使う。 */
export function contentsIdOf(url: URL): string | undefined {
  return url.searchParams.getAll('set_contents_id').at(-1);
}

export interface GetPolicy {
  session: SessionName;
  /** do_contents.php を開いてよいか。種類を確かめた資料と掲示板か、確認を取った受験のときだけ true にする。 */
  openContent: boolean;
  /** 「採点・終了」か中断を送った後に、WebClass が次の画面へ移すために通す do_contents.php を追ってよいか。attempt だけで効く。 */
  leaveContent?: boolean;
}

/** 開き直すか始める印が付いた do_contents.php か。教材一覧のリンクには reset_status、説明画面の「開始」の後には start_from_show_info が付く。 */
const hasStartMark = (url: URL): boolean => url.searchParams.has('reset_status') || url.searchParams.has('start_from_show_info');

/** 値を見せてよいクエリー。ほかは、個人や受験に結び付く値や、一時的な値が入りうるので、名前だけにする。 */
const SHOWN_VALUES = new Set(['reset_status', 'start_from_show_info', 'content_mode', 'language', 'mbl']);

/** 止めた理由を後から調べられるように、クエリーの項目の名前を並べる。acs_ はどの URL にも付くので省く。 */
function describeQuery(url: URL): string {
  const items = [...url.searchParams].filter(([name]) => name !== 'acs_').slice(0, 20).map(([name, value]) => {
    if (!/^\w{1,30}$/.test(name)) return '(読めない名前)';
    return SHOWN_VALUES.has(name) && /^\w{0,12}$/.test(value) ? `${name}=${value}` : name;
  });
  return `クエリーの項目: ${items.join('、') || 'なし'}`;
}

export function assertSameOrigin(url: URL, config: Config): void {
  if (!isSameOrigin(url, config) || url.username !== '' || url.password !== '') {
    throw new UnwcError('BLOCKED_URL', `WebClass の外の URL は開かない: ${url.origin}`);
  }
}

/** Cookie を付けて GET してよいかを確かめる。リダイレクトの先にも毎回使う。 */
export function assertGetAllowed(url: URL, config: Config, policy: GetPolicy): void {
  assertSameOrigin(url, config);
  const path = scriptPath(url);
  const blocked = (reason: string) => new UnwcError('BLOCKED_URL', `${reason}: ${path}`);

  if (ALWAYS_BLOCKED.some(pattern => pattern.test(path))) throw blocked('副作用のある URL なので開かない');
  if (policy.session === 'top' && COURSE_SCREENS.test(path)) {
    throw blocked('授業に入る URL なので、授業をまたいで読むセッションでは開かない');
  }
  if (policy.session !== 'material' && policy.session !== 'attempt' && CONTENT_SCREENS.some(pattern => pattern.test(path))) {
    throw blocked('教材の中身の画面なので、説明を読むだけの操作では開かない');
  }
  // リンク教材から別の教材の受験へ移されても、始めない。
  if (policy.session === 'material' && ANSWER_SCREENS.test(path)) throw blocked('受験の画面なので、資料を読む操作では開かない');
  if (isContentOpening(url)) {
    const isLeaving = policy.session === 'attempt' && policy.leaveContent === true && !hasStartMark(url);
    if (!isLeaving && (policy.session === 'top' || policy.session === 'info' || !policy.openContent)) {
      throw new UnwcError('BLOCKED_URL', `開くと利用や受験が始まるおそれがある: ${path} (${describeQuery(url)})`);
    }
    // 開き直す印も始める印も無いのは、「終了」のリンク。
    if (policy.session === 'material' && !hasStartMark(url)) throw blocked('教材を終える動きをする URL なので開かない');
  }
}

/** Cookie を付けて POST してよいかを確かめる。提出や受験の開始を、確認の要らない読み取りのセッションから送らせない。 */
export function assertPostAllowed(url: URL, config: Config, session: SessionName): void {
  assertSameOrigin(url, config);
  const path = scriptPath(url);
  const blocked =
    ALWAYS_BLOCKED.some(pattern => pattern.test(path)) ||
    (session === 'top' && COURSE_SCREENS.test(path)) ||
    (session !== 'attempt' && ANSWER_SCREENS.test(path)) ||
    ((session === 'top' || session === 'info') && OPENING_SCREENS.test(path));
  if (blocked) throw new UnwcError('BLOCKED_URL', `このセッションでは送らない URL なので、送らずに止めた: ${path}`);
}

/** 外のサーバーの、教材の画像や音声として許したものか。Cookie は付けないこと。 */
export function assertAssetAllowed(url: URL, config: Config): void {
  // http を許すのは、WebClass も手元の試験用のサーバーのときだけ。
  const testServer = url.protocol === 'http:' && isLoopback(url.hostname) && config.baseUrl.startsWith('http://');
  const secure = url.protocol === 'https:' && url.port === '';
  if (!(secure || testServer) || !config.assetHosts.includes(url.hostname.toLowerCase()) || url.username !== '' || url.password !== '') {
    throw new UnwcError('BLOCKED_URL', `許していない外の URL なので取らない: ${url.origin}`, '利用者が信頼するホストなら UNWC_ASSET_HOSTS に足す。');
  }
}

/** `//`、%2e、`;x=1` で検査を抜けないよう、サーバーが見る形に近づける。大文字と小文字も区別しない。 */
function scriptPath(url: URL): string {
  const path = url.pathname
    // 壊れた % が 1 つあっても、ほかを戻す。decodeURIComponent は全体をあきらめる。
    .replace(/%([0-7][0-9a-f])/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/;[^/\\]*/g, '')
    .replace(/[\\/]+/g, '/')
    .replace(/[?#]/g, '_');
  return new URL(path, 'http://x').pathname.toLowerCase();
}
