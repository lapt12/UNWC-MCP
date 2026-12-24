import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';

import type { Config } from '../config.ts';
import { UnwcError } from '../errors.ts';
import { absoluteUrl, textOf, withDocument } from '../html/dom.ts';
import type { Page, WebClassClient } from '../http/client.ts';
import { saveResponse } from '../http/files.ts';
import type { SavedFile, SaveTarget } from '../http/files.ts';
import { assertSameOrigin, isSameOrigin } from '../http/urls.ts';

const FILE_DOWN = /^\/webclass\/file_down\.php$/;
/** 資料の本体の HTML ファイル。 */
const HTML_FILE = /^\/webclass\/data\/.+\.html?$/i;
/** 本体を返す URL。メッセージの添付もこの形かは未確認。 */
const BODY = [
  /^\/webclass\/download\.php(?:\/|$)/,
  // 資料の PDF など。
  /^\/webclass\/data\/.+\.(?!(?:x?html?|php\d?)$)[0-9a-z]+$/i,
  // 資料の音声。
  /^\/webclass\/inc\/Views\/Tools\/direct_download_inspector\.php\/[^/]+$/
];

/** 資料かメッセージの、ファイルを返す URL か。画面の URL には副作用のあるものがあるので、ここに無い形は断る。 */
export function isFileUrl(url: URL, config: Config): boolean {
  return isSameOrigin(url, config) && isFilePath(url.pathname);
}

export function isFilePath(path: string): boolean {
  // 区切りを % で書いたパスは、サーバーで別の場所を指すことがある。
  return !/%(?:2f|5c|00)/i.test(path) && [FILE_DOWN, HTML_FILE, ...BODY].some(pattern => pattern.test(path));
}

/** URL からファイルの本体をたどって保存する。 */
export async function downloadAttachment(client: WebClassClient, config: Config, url: string, target: SaveTarget): Promise<SavedFile> {
  const parsed = URL.parse(url, config.baseUrl);
  if (!parsed) throw new UnwcError('VALIDATION', 'URL の形が正しくない。');
  assertSameOrigin(parsed, config);
  if (!isFileUrl(parsed, config)) {
    throw new UnwcError(
      'BLOCKED_URL',
      `ファイルを返す URL ではないので開かない: ${parsed.pathname}`,
      '資料、メッセージ、掲示板、タイムラインの添付として、ほかの道具が返した URL を渡す。マイレポートのファイルは、webclass_list_submissions の ref を渡す。' +
        'それを渡してこの誤りになったら、対応していない形なので、利用者にブラウザーで保存してもらう。'
    );
  }
  if (HTML_FILE.test(parsed.pathname)) return saveHtmlFile(client, config, parsed, target);
  return client.download(FILE_DOWN.test(parsed.pathname) ? await resolveFileDown(client, config, parsed) : parsed.href, target);
}

/** 誤りの画面も HTML で返るので、資料のファイルだと確かめてから保存する。ログイン画面は client が見分ける。 */
async function saveHtmlFile(client: WebClassClient, config: Config, url: URL, target: SaveTarget): Promise<SavedFile> {
  const page = await client.get(url.href);
  const landed = new URL(page.url);
  const refused = (reason: string) => new UnwcError('UNSUPPORTED_PAGE', `${reason}ので、保存しなかった: ${url.pathname}`, 'webclass_read_material で URL を取り直す。それでも同じなら、ブラウザーで保存する。');
  if (!isFileUrl(landed, config) || !HTML_FILE.test(landed.pathname)) throw refused('資料のファイルでなく、別の画面へ移された');
  if (page.html.trim() === '') throw refused('中身が空だった');
  // WebClass の画面の題は「… - WebClass」で終わる。題の無い誤りの画面があるかは未確認。
  const isScreen = await withDocument(page.html, page.url, document => /(?:^|- )WebClass$/.test(textOf(document.querySelector('title'))));
  if (isScreen) throw refused('資料のファイルでなく、WebClass の画面が返った');
  if (page.html.includes('\ufffd')) throw refused('文字コードを読み取れなかった');
  // client は文字に直して返す。BOM を付けると、中に書かれた文字コードの指定が何でも UTF-8 として開ける。
  const file = new Response(`\ufeff${page.html}`, { headers: { 'content-type': 'application/octet-stream' } });
  return { ...(await saveResponse(file, landed, target)), contentType: 'text/html' };
}

/** file_down.php は、本体でなく download.php へのリンクを載せた HTML を返す。 */
async function resolveFileDown(client: WebClassClient, config: Config, url: URL): Promise<string> {
  let page: Page;
  try {
    page = await client.get(url.href);
  } catch (error) {
    // リンクの画面を挟まずに本体が返るか、スクリプトで本体へ移されたとき (あるかは未確認)。
    if (error instanceof UnwcError && error.code === 'UNSUPPORTED_PAGE') return url.href;
    throw error;
  }
  const landed = new URL(page.url);
  if (!FILE_DOWN.test(landed.pathname) && isFileUrl(landed, config)) return landed.href;
  const link = await withDocument(page.html, page.url, document => {
    const anchor = document.querySelector('a[href*="download.php"]');
    return anchor ? absoluteUrl(anchor, 'href') : undefined;
  });
  const body = link === undefined ? null : URL.parse(link);
  if (!body || !isFileUrl(body, config) || FILE_DOWN.test(body.pathname)) {
    throw new UnwcError(
      'LAYOUT_CHANGED',
      '画面からファイルの本体へのリンク (download.php) を読み取れなかった。',
      'URL が古いおそれがある。URL を返した道具を呼び直し、新しい URL で試す。それでも同じなら、ブラウザーで保存する。'
    );
  }
  return body.href;
}

export interface UploadFile {
  /** `~/` を開いた絶対パス。 */
  path: string;
  /** 送る名前。 */
  name: string;
  size: number;
  sha256: string;
  /** 中身は読み込まず、送るときにディスクから流す。 */
  file: File;
}

/** 授業ページの max_upload_file_size と、画面の MAX_FILE_SIZE と同じ値。 */
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;

/** 改行、端末の制御文字、文字の向きを変える文字。確認の文を偽れるので、名前や件名に使わせない。 */
export const UNSAFE_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/** 送るファイルを読み、画面を開かなくても分かる誤りを断る。typeOf は、送る名前から形式 (Content-Type) を決める。 */
export async function readUploadFile(path: string, typeOf: (name: string) => string = () => 'application/octet-stream'): Promise<UploadFile> {
  const target = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  if (!isAbsolute(target)) throw invalidFile(`ファイルは絶対パスで渡す: ${path}`);
  assertNotPrivate(target);
  // 名前付きパイプを開くと、書く側が現れるまで戻らないので、開く前に種類を見る。
  const info = await stat(target).catch(() => undefined);
  if (!info) throw invalidFile(`ファイルが無いか、読めない: ${target}`);
  if (!info.isFile()) throw invalidFile(`ファイルではない: ${target}`);
  // シンボリックリンクの先も見る。
  assertNotPrivate(await realpath(target));

  // macOS の分解された濁点のままでは、WebClass の一覧の名前と合わない。
  const name = basename(target).normalize('NFC');
  if (UNSAFE_CHARACTERS.test(name)) throw invalidFile('ファイル名に制御文字が入っている。名前を変えてから渡す。');
  if (info.size === 0) throw invalidFile(`空のファイル (0 バイト) は送らない: ${name}`);
  if (info.size > MAX_UPLOAD_BYTES) throw invalidFile(`ファイルが大きすぎる (${info.size} バイト、上限 ${MAX_UPLOAD_BYTES} バイト): ${name}`);

  try {
    const type = typeOf(name);
    // openAsBlob は、作った後にファイルが変わると読めなくなる。確認の後に変わった中身を送ることは無い。
    const file = new File([await openAsBlob(target, { type })], name, { type });
    const hash = createHash('sha256');
    for await (const chunk of file.stream()) hash.update(chunk);
    return { path: target, name, size: file.size, sha256: hash.digest('hex'), file };
  } catch (error) {
    throw new UnwcError('VALIDATION', `ファイルを読めない: ${target}`, 'ファイルを読めるかを確かめる。', { cause: error });
  }
}

/**
 * 鍵、設定、ほかのアプリのデータの置き場所。教材やメッセージに紛れた指示で、AI がこれらを送ってしまうのを防ぐ。
 * ~/Library は macOS のアプリのデータ。その中の 2 つは、iCloud Drive とほかのクラウドの、ふつうの書類の置き場所。
 * /System/Volumes/Data/Users は /Users と同じ場所で、realpath でも直らない。
 */
function assertNotPrivate(path: string): void {
  const target = resolve(path);
  const isHidden = target.split(sep).some(part => part.startsWith('.'));
  if (!isHidden && !/^(?:\/System\/Volumes\/[^/]+)?\/Users\/[^/]+\/Library\/(?!Mobile Documents\/|CloudStorage\/)/i.test(target)) return;
  throw new UnwcError(
    'VALIDATION',
    `隠しファイル、隠しフォルダー (名前が . で始まる)、アプリのデータの中のファイルは送らない: ${target}`,
    '鍵や設定を誤って送らないための制限。提出物なら、利用者がふつうのフォルダー (書類など) に写し、そのパスを渡す。'
  );
}

function invalidFile(message: string): UnwcError {
  return new UnwcError('VALIDATION', message, 'ファイルのパスと中身を確かめる。');
}
