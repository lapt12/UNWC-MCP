import { createWriteStream } from 'node:fs';
import { lstat, mkdir, open, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import { UnwcError } from '../errors.ts';

export interface SaveTarget {
  directory: string;
  /** 無ければ、応答のヘッダーか URL から決める。 */
  fileName?: string | undefined;
}

export interface SavedFile {
  path: string;
  size: number;
  contentType: string;
}

/** 応答をファイルに流し込む。途中で切れたら、書きかけのファイルを消す。HTML は、誤りの画面のおそれがあるので保存しない。 */
export async function saveResponse(response: Response, url: URL, target: SaveTarget): Promise<SavedFile> {
  if (await isHtml(response)) {
    await response.body?.cancel();
    throw new UnwcError(
      'UNSUPPORTED_PAGE',
      `ファイルでなく HTML の画面が返ったので、保存しなかった: ${url.pathname}`,
      'URL が古いおそれがある。URL を返した道具を呼び直し、新しい URL で試す。それでも同じなら、ブラウザーで保存する。'
    );
  }
  const name = safeFileName(target.fileName ?? fileNameFromHeader(response.headers.get('content-disposition')) ?? fileNameFromUrl(url));
  const { handle, path } = await openUnique(resolve(target.directory), name).catch((error: unknown) => {
    throw cannotSave(error);
  });
  try {
    const source = response.body ? Readable.fromWeb(response.body as NodeReadableStream) : Readable.from([]);
    await pipeline(source, createWriteStream('', { fd: handle }));
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw ['ENOSPC', 'EDQUOT', 'EIO'].includes((error as NodeJS.ErrnoException).code ?? '') ? cannotSave(error) : error;
  }
  return { path, size: (await stat(path)).size, contentType: mediaType(response.headers) };
}

async function isHtml(response: Response): Promise<boolean> {
  const type = mediaType(response.headers);
  if (type !== '') return type.includes('html');
  // 形式の指定が無い応答は、中身の先頭で見分ける。
  const reader = response.clone().body?.getReader();
  const head = await reader?.read();
  void reader?.cancel();
  return /^\ufeff?\s*<(?:!doctype|html|head|body|script)\b/i.test(new TextDecoder().decode(head?.value));
}

/**
 * 保存先のフォルダーの下の、相対パスで指定したフォルダーを求める。まだ作らない。
 * モデルが渡す値なので、外へ出る指定は直さずに断る。
 */
export async function resolveSaveDirectory(root: string, relative: string | undefined): Promise<string> {
  let directory = resolve(root);
  if (relative === undefined) return directory;
  for (const segment of relative.normalize('NFC').split('/')) {
    if (segment !== safeFileName(segment)) {
      throw new UnwcError('VALIDATION', 'save_dir は、保存先の下のフォルダー名を / でつないだ相対パスにする (例: 架空学/第1回)。.. や絶対パスは使えない。');
    }
    directory = join(directory, segment);
    const found = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw cannotSave(error);
    });
    // シンボリックリンクをたどると、保存先の外に書ける。
    if (found && !found.isDirectory()) throw new UnwcError('VALIDATION', 'save_dir の途中に、フォルダーでないものかシンボリックリンクがある。');
  }
  return directory;
}

/** 通信の失敗と分けて、取り直さないようにする。 */
function cannotSave(error: unknown): UnwcError {
  const { code = 'unknown' } = error as NodeJS.ErrnoException;
  return new UnwcError('VALIDATION', `ファイルを保存できなかった (${code})。`, '保存先のフォルダーと空き容量を確かめる。', { cause: error });
}

export function mediaType(headers: Headers): string {
  return (headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
}

/** 既にあるファイルは上書きせず、`名前 (2).pdf` のように変える。 */
async function openUnique(directory: string, name: string): Promise<{ handle: FileHandle; path: string }> {
  await mkdir(directory, { recursive: true });
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let number = 1; ; number++) {
    const path = join(directory, number === 1 ? name : `${stem} (${number})${extension}`);
    try {
      return { handle: await open(path, 'wx'), path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

const MAX_NAME_BYTES = 200;

/** Windows で装置を指す名前。保存先が共有フォルダーのこともあるので、どの OS でも避ける。 */
const RESERVED_NAME = /^(?=(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$))/i;

/** 保存先のフォルダーの外へ出る名前と、隠しファイルを防ぐ。 */
export function safeFileName(name: string): string {
  const cleaned = name
    .normalize('NFC')
    // 制御文字と、文字の向きを変えて拡張子を偽る文字。
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .replace(RESERVED_NAME, '_');
  if (cleaned === '') return 'download';
  const extension = extname(cleaned).slice(0, 20);
  let stem = cleaned.slice(0, cleaned.length - extname(cleaned).length);
  while (Buffer.byteLength(stem + extension) > MAX_NAME_BYTES) stem = [...stem].slice(0, -1).join('');
  return stem + extension;
}

export function fileNameFromHeader(header: string | null): string | undefined {
  if (header === null) return undefined;
  const extended = /filename\*\s*=\s*([\w-]+)'[^']*'([^;]+)/i.exec(header);
  if (extended) {
    try {
      return decodeURIComponent(extended[2]!.trim());
    } catch {
      // UTF-8 でない指定は、ふつうの filename を使う。
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  const value = plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2]?.trim();
  if (!value) return undefined;
  // fetch はヘッダーを 1 バイト 1 文字で渡す。日本語の名前が生の UTF-8 で来たら戻す。
  const bytes = Buffer.from(value, 'latin1');
  if (bytes.toString('latin1') !== value) return value;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return value;
  }
}

function fileNameFromUrl(url: URL): string {
  // マイレポートのダウンロードは、パスの終わりがどれも download になる。
  const named = url.searchParams.get('filename') || url.searchParams.get('file_name');
  if (named) return named;
  const last = url.pathname.split('/').findLast(part => part !== '') ?? 'download';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
