import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';

import { envValue } from './config.ts';
import type { Env } from './config.ts';
import { APP_NAME, UnwcError } from './errors.ts';

export type CredentialOrigin = 'env' | 'file' | 'keychain';

export interface Credentials {
  username: string;
  password: string;
  origin: CredentialOrigin;
}

export interface CredentialReaders {
  env: Env;
  readKeychain: () => Promise<{ username: string; password: string } | undefined>;
}

// 名前を変えると、前の名前で保存した項目は見つからなくなる。
const KEYCHAIN_SERVICE = APP_NAME;
const run = promisify(execFile);
const SECURITY = '/usr/bin/security';

const defaultReaders: CredentialReaders = { env: process.env, readKeychain };

/**
 * すべてのセッションで共有する、認証情報の入口。
 * 拒まれた組を覚え、自動で試し直さない (アカウントのロックを避ける)。
 */
export class CredentialStore {
  readonly #readers: CredentialReaders;
  #rejected: (Credentials & { message: string }) | undefined;

  constructor(readers: CredentialReaders = defaultReaders) {
    this.#readers = readers;
  }

  /** 拒まれたかどうかを問わずに探す。値を表示しないこと。 */
  async find(): Promise<Credentials | undefined> {
    const { env, readKeychain: fromKeychain } = this.#readers;
    const username = envValue(env, 'UNWC_USERNAME');
    const password = envValue(env, 'UNWC_PASSWORD');
    if (username !== undefined && password !== undefined) return { username, password, origin: 'env' };

    const fromFile = await readEnvFile(envFilePath(env));
    if (fromFile) return { ...fromFile, origin: 'file' };

    const stored = await fromKeychain();
    return stored && { ...stored, origin: 'keychain' };
  }

  isRejected(credentials: Credentials): boolean {
    return this.#rejected?.username === credentials.username && this.#rejected.password === credentials.password;
  }

  async forLogin(): Promise<Credentials> {
    const credentials = await this.find();
    if (!credentials) {
      throw new UnwcError(
        'NO_CREDENTIALS',
        'UNIPA と WebClass の認証情報が見つからない。',
        `利用者に、端末で次を実行してもらう: ${cliCommand('setup')}\n会話でパスワードを聞かない。`
      );
    }
    if (this.#rejected && this.isRejected(credentials)) throw this.#loginRejected(credentials.origin, this.#rejected.message);
    return credentials;
  }

  /** 2 つのサイトは同じ認証情報を使うので、片方で拒まれたら、もう片方でも試さない。screenText は、画面に出た理由。 */
  reject(credentials: Credentials, site: 'UNIPA' | 'WebClass', screenText = ''): UnwcError {
    this.#rejected = { ...credentials, message: `${site} にログインできなかった${screenText && ` (画面の文: ${screenText.slice(0, 200)})`}。` };
    return this.#loginRejected(credentials.origin, this.#rejected.message);
  }

  /** 環境変数やファイルはキーチェーンより先に使われるので、置き場所を直さずに setup をしても、古い値で失敗を重ねる。 */
  #loginRejected(origin: CredentialOrigin, message: string): UnwcError {
    const repair = {
      env: '環境変数 UNWC_USERNAME と UNWC_PASSWORD (MCP クライアントの設定など) を直して、サーバーを起動し直してもらう。',
      file: `${envFilePath(this.#readers.env)} の値を直してもらう。`,
      keychain: `端末で次を実行して保存し直してもらう: ${cliCommand('setup')}`
    }[origin];
    return new UnwcError(
      'AUTH_FAILED',
      `${message}アカウントのロックを避けるため、同じ認証情報では UNIPA も WebClass も試し直さない。`,
      `利用者に、ブラウザーでログインできるかを確かめてから、${repair}\n同じ認証情報で試すときはサーバーを起動し直す。`
    );
  }
}

/** PATH に入れていなくても、どのフォルダーからでも動く形にする。src では cli.ts、dist では cli.js を指す。 */
export function cliCommand(argument: string): string {
  const path = fileURLToPath(new URL(`./cli${extname(import.meta.url)}`, import.meta.url));
  return `node "${path}" ${argument}`;
}

export function envFilePath(env: Env): string {
  const path = envValue(env, 'UNWC_ENV_FILE');
  if (path !== undefined) return resolve(path.replace(/^~(?=\/|$)/, homedir()));
  return fileURLToPath(new URL('../.env', import.meta.url));
}

async function readEnvFile(path: string): Promise<{ username: string; password: string } | undefined> {
  const content = await readIfExists(path);
  if (content === undefined) return undefined;
  const values = parseEnv(content);
  for (const [userKey, passwordKey] of [
    ['UNWC_USERNAME', 'UNWC_PASSWORD'],
    ['STUDENT_ID', 'PASSWORD']
  ] as const) {
    const username = envValue(values, userKey);
    const password = envValue(values, passwordKey);
    if (username !== undefined && password !== undefined) return { username, password };
  }
  return undefined;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** ほかの行を残して、認証情報の 2 行だけを入れ替える。 */
export async function saveToEnvFile(path: string, username: string, password: string): Promise<void> {
  const kept = ((await readIfExists(path)) ?? '')
    .split('\n')
    .filter(line => !/^\s*(?:export\s+)?UNWC_(?:USERNAME|PASSWORD)\s*=/.test(line))
    .join('\n')
    .trimEnd();
  const added = `UNWC_USERNAME=${quoteEnv(username)}\nUNWC_PASSWORD=${quoteEnv(password)}\n`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, kept === '' ? added : `${kept}\n${added}`, { mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    // パスワードの入った書きかけを残さない。
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function quoteEnv(value: string): string {
  for (const quote of ["'", '`', '"']) {
    const line = `${quote}${value}${quote}`;
    if (parseEnv(`V=${line}\nW=1\n`)['V'] === value) return line;
  }
  throw new UnwcError('VALIDATION', 'この値は .env 形式のファイルに保存できない。環境変数 UNWC_USERNAME と UNWC_PASSWORD を使う。');
}

async function readKeychain(): Promise<{ username: string; password: string } | undefined> {
  if (process.platform !== 'darwin') return undefined;
  try {
    const { stdout, stderr } = await run(SECURITY, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-g']);
    return parseKeychainItem(stdout, stderr);
  } catch (error) {
    const exitCode = (error as { code?: unknown }).code;
    if (exitCode === 44) return undefined; // 項目が無い
    // 例外をそのまま投げると、stderr にあるパスワードが文に混ざるおそれがある。
    throw new UnwcError('NO_CREDENTIALS', `キーチェーンを読めなかった (security の終了コード ${String(exitCode)})。`, 'キーチェーンのロックを解く。');
  }
}

/** `security -g` は、属性を stdout に、パスワードを stderr に書く。記号や日本語を含む値は 16 進数になる。 */
export function parseKeychainItem(attributes: string, secret: string): { username: string; password: string } | undefined {
  const username = /^\s*"acct"<blob>="(.*)"$/m.exec(attributes)?.[1];
  const hex = /^password: 0x([0-9A-F]+)/m.exec(secret)?.[1];
  const password = hex === undefined ? /^password: "(.*)"$/m.exec(secret)?.[1] : Buffer.from(hex, 'hex').toString('utf8');
  return username && password ? { username, password } : undefined;
}

/**
 * パスワードは security 自身が端末で尋ねる。このプロセスもコマンドの引数も値を持たない。
 * 学籍番号を変えたときに古い項目が先に見つからないよう、前の項目を消す。
 */
export async function saveToKeychain(username: string): Promise<void> {
  const previous = await readKeychain();
  const child = spawn(SECURITY, ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', username, '-w'], { stdio: 'inherit' });
  const exitCode = await new Promise<number | null>((done, fail) => child.once('error', fail).once('close', done));
  if (exitCode !== 0) throw new UnwcError('NO_CREDENTIALS', 'キーチェーンに保存できなかった。', 'もう一度 setup を実行する。');
  if (previous && previous.username !== username) {
    await run(SECURITY, ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', previous.username]);
  }
}
