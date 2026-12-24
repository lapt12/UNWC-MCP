import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import type { AppContext } from './context.ts';
import { envFilePath, saveToEnvFile, saveToKeychain } from './credentials.ts';
import type { CredentialOrigin } from './credentials.ts';
import { UnwcError } from './errors.ts';

/** 認証情報を端末で受け取って保存し、ログインを試す。 */
export async function setup(ctx: AppContext): Promise<void> {
  if (!process.stdin.isTTY) throw new UnwcError('VALIDATION', 'setup は端末で実行する。パスワードを標準入力から渡さない。');
  const username = (await ask('学籍番号 (英字は小文字。UNIPA と WebClass のユーザー ID): ')).trim();
  if (username === '') throw new UnwcError('VALIDATION', 'ユーザー ID が空なので、保存していない。');

  let saved: CredentialOrigin;
  if (process.platform === 'darwin') {
    console.log('キーチェーンに保存する。次の 2 つの問い (password data、retype password) に、UNIPA と WebClass のパスワードを入れる。文字は表示されない。');
    await saveToKeychain(username);
    saved = 'keychain';
    console.log('キーチェーン (サービス名 unwc-mcp) に保存した。');
  } else {
    const password = await ask('パスワード (表示されない): ', { hidden: true });
    if (password === '') throw new UnwcError('VALIDATION', 'パスワードが空なので、保存していない。');
    const path = envFilePath(process.env);
    await saveToEnvFile(path, username, password);
    saved = 'file';
    console.log(`${path} に保存した。パスワードは平文で入っている。`);
  }

  const found = await ctx.credentials.find();
  if (found?.origin !== saved || found.username !== username) {
    // ここでログインすると、先に使われる古い認証情報で失敗を重ねるおそれがある。
    const places = { env: '環境変数 UNWC_USERNAME と UNWC_PASSWORD', file: envFilePath(process.env), keychain: 'キーチェーン' };
    throw new UnwcError(
      'VALIDATION',
      `保存したが、${found ? places[found.origin] : 'ほかの場所'} の認証情報が先に使われる。ログインは試していない。`,
      '今保存したものを使うには、そちらの値を消してから、もう一度 setup を実行する。'
    );
  }
  await ctx.info.login();
  console.log('WebClass にログインできた。UNIPA でも同じ認証情報を使う。');
}

async function ask(question: string, { hidden = false } = {}): Promise<string> {
  // readline は、output に渡した先へ入力を写す。隠すときは捨てる。
  const output = hidden ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stdout;
  const readline = createInterface({ input: process.stdin, output, terminal: true });
  // 端末が入力を写さなくなった (raw モード) 後に問いを出す。先に出すと、すぐに打った文字が画面に残る。
  if (hidden) process.stdout.write(question);
  try {
    return await readline.question(hidden ? '' : question);
  } finally {
    readline.close();
    if (hidden) process.stdout.write('\n');
  }
}
