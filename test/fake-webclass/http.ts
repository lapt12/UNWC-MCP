import type { IncomingHttpHeaders } from 'node:http';

import type { FakeState } from './state.ts';

export interface UploadedFile {
  fileName: string;
  contentType: string;
  data: Buffer;
}

/** 届いた要求 1 つ。試験は、これで「送っていない」「1 回だけ送った」を確かめる。 */
export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** フォームの項目を、届いた順に並べたもの。 */
  fields: [name: string, value: string | UploadedFile][];
  session: FakeSession;
}

export interface FakeSession {
  id: string;
  loggedIn: boolean;
  /** 最後に入った授業。入った後は、受信箱と未読の数がその授業の分だけになる (実物の癖)。 */
  courseId?: string;
  /** 最後に開いた資料か掲示板の教材 ID。あると show_info.php がこれを出す (資料での実物の癖)。 */
  lastMaterialId?: string;
}

export interface FakeReply {
  status?: number;
  headers?: Record<string, string | string[]>;
  body?: string | Buffer;
}

/** 自分の担当でない要求には undefined を返す。 */
export type FakeRoute = (request: FakeRequest, state: FakeState) => FakeReply | undefined;

export const html = (body: string, status = 200): FakeReply => ({ status, headers: { 'content-type': 'text/html; charset=UTF-8' }, body });

export const json = (value: unknown, status = 200): FakeReply => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value)
});

export const redirect = (location: string, status = 302): FakeReply => ({ status, headers: { location }, body: '' });

/** 実物と同じ、JavaScript での移動。/ は \/ と書かれる。 */
export const jsRedirect = (location: string): FakeReply =>
  html(`<html><head><title>PageJump - WebClass</title></head><body>
<script type="text/javascript">
window.top.location.href=${JSON.stringify(location).replaceAll('/', '\\/')};
</script></body></html>`);

/** 受験の開始の途中の移動。jsRedirect と違い、& は &amp; と書かれ、script が戻す (実物と同じ形)。 */
export const jumpTo = (location: string): FakeReply =>
  html(`<script type="text/javascript">
	window.top.location.href="${escapeHtml(location)}".replace(/&amp;/g,"&");
</script>
	<title>PageJump - WebClass</title>`);

/** ログインしていないときの応答。状態コードは 200。 */
export const pageJump = (): FakeReply =>
  html(`<!DOCTYPE html>
<html><head><title>PageJump - WebClass</title></head><body>
<script type="text/javascript">
window.top.location.href="/webclass/login.php".replace(/&amp;/g,"&");
</script></body></html>`);

/** ページを開くたびに変わるトークン。 */
export const acs = (): string => Math.floor(Math.random() * 0x1_0000_0000).toString(16).padStart(8, '0');

export const escapeHtml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** 教材を開く GET か。説明画面で止まらない教材は、これだけで受験が始まる。 */
export const isOpening = ({ method, path, query }: FakeRequest): boolean => method === 'GET' && path === '/webclass/do_contents.php' && query.has('reset_status');

/** 説明画面の「開始」か。 */
export const isStart = (request: FakeRequest): boolean =>
  request.method === 'POST' && request.path === '/webclass/show_info.php' && field(request, 'next') !== undefined;

export function field(request: FakeRequest, name: string): string | undefined {
  const value = request.fields.find(([candidate]) => candidate === name)?.[1];
  return typeof value === 'string' ? value : undefined;
}
