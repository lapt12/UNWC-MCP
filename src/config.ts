import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { UnwcError } from './errors.ts';

export type ConfirmMode = 'auto' | 'elicit' | 'token';

export interface Config {
  /** WebClass のオリジン。末尾に / を付けない。 */
  baseUrl: string;
  /** UNIPA のオリジン。 */
  unipaBaseUrl: string;
  requestIntervalMs: number;
  confirmMode: ConfirmMode;
  stateDir: string;
  downloadDir: string;
  debugDir: string | undefined;
  /** Cookie なしで取りに行ってよい外のホスト。 */
  assetHosts: readonly string[];
}

export type Env = Readonly<Record<string, string | undefined>>;

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
export const VERSION = packageJson.version;

/** `.mcp.json` の `${VAR}` は、変数が無いと文字のまま届く。未設定とみなす。 */
export function envValue(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' || value.startsWith('${') ? undefined : value;
}

export function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

export function loadConfig(env: Env = process.env): Config {
  const directory = (name: string) => {
    const value = envValue(env, name);
    return value === undefined ? undefined : resolve(value.replace(/^~(?=\/|$)/, homedir()));
  };
  return {
    baseUrl: readBaseUrl(env, 'UNWC_BASE_URL', 'https://els.sa.dendai.ac.jp'),
    unipaBaseUrl: readBaseUrl(env, 'UNWC_UNIPA_BASE_URL', 'https://portal.sa.dendai.ac.jp'),
    requestIntervalMs: readInterval(envValue(env, 'UNWC_REQUEST_INTERVAL_MS') ?? '500'),
    confirmMode: readConfirmMode(envValue(env, 'UNWC_CONFIRM') ?? 'auto'),
    stateDir: directory('UNWC_STATE_DIR') ?? join(homedir(), '.local', 'state', 'unwc-mcp'),
    downloadDir: directory('UNWC_DOWNLOAD_DIR') ?? join(homedir(), 'Downloads', 'unwc-mcp'),
    debugDir: directory('UNWC_DEBUG_DIR'),
    assetHosts: (envValue(env, 'UNWC_ASSET_HOSTS') ?? '')
      .split(',')
      .map(host => host.trim().toLowerCase())
      .filter(host => host !== '')
  };
}

function readBaseUrl(env: Env, name: string, fallback: string): string {
  const url = URL.parse(envValue(env, name) ?? fallback);
  // パスワードを平文で流さないよう、http は手元の試験用のサーバーだけにする。
  const secure = url !== null && (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname)));
  if (!secure || url.pathname !== '/' || url.search !== '' || url.username !== '') {
    throw new UnwcError('VALIDATION', `${name} は https:// で始まるオリジンだけにする (例: ${fallback})。`);
  }
  return url.origin;
}

function readInterval(value: string): number {
  if (!/^\d{1,6}$/.test(value)) throw new UnwcError('VALIDATION', 'UNWC_REQUEST_INTERVAL_MS は 0 以上の整数 (ミリ秒) にする。');
  return Number(value);
}

function readConfirmMode(value: string): ConfirmMode {
  if (value === 'auto' || value === 'elicit' || value === 'token') return value;
  throw new UnwcError('VALIDATION', 'UNWC_CONFIRM は auto、elicit、token のどれかにする。');
}
