import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.ts';
import { CredentialStore, parseKeychainItem, saveToEnvFile } from '../src/credentials.ts';
import { UnwcError } from '../src/errors.ts';
import { OperationLog } from '../src/oplog.ts';
import { temporaryDirectory } from './helpers.ts';

const keychain = async () => ({ username: 'key', password: 'key-pass' });

test('環境変数、.env 形式のファイル、キーチェーンの順に探す', async t => {
  const file = join(await temporaryDirectory(t), 'test.env');
  const find = (env: Record<string, string>) => new CredentialStore({ env: { UNWC_ENV_FILE: file, ...env }, readKeychain: keychain }).find();
  assert.deepEqual(await find({}), { username: 'key', password: 'key-pass', origin: 'keychain' });

  await writeFile(file, "STUDENT_ID=file\nPASSWORD='file # pass'\n");
  assert.deepEqual(await find({}), { username: 'file', password: 'file # pass', origin: 'file' });
  await writeFile(file, 'STUDENT_ID=old\nPASSWORD=old\nUNWC_USERNAME=file\nUNWC_PASSWORD=file-pass\n');
  assert.deepEqual(await find({}), { username: 'file', password: 'file-pass', origin: 'file' });

  assert.deepEqual(await find({ UNWC_USERNAME: 'env', UNWC_PASSWORD: 'env-pass' }), { username: 'env', password: 'env-pass', origin: 'env' });
  // 片方だけ、または ${VAR} のままなら、未設定とみなす。
  assert.equal((await find({ UNWC_USERNAME: 'env' }))?.origin, 'file');
  assert.equal((await find({ UNWC_USERNAME: '${UNWC_USERNAME}', UNWC_PASSWORD: '${UNWC_PASSWORD}' }))?.origin, 'file');
});

test('拒まれた組だけを試し直さない。保存し直せば、また使える', async t => {
  const file = join(await temporaryDirectory(t), 'test.env');
  const store = new CredentialStore({ env: { UNWC_ENV_FILE: file }, readKeychain: async () => undefined });
  await assert.rejects(store.forLogin(), error => error instanceof UnwcError && error.code === 'NO_CREDENTIALS');
  await saveToEnvFile(file, 'user', 'wrong');
  const error = store.reject(await store.forLogin(), 'WebClass');
  assert.ok(!`${error.message}${error.next}`.includes('wrong'));
  await assert.rejects(store.forLogin(), rejected => rejected instanceof UnwcError && rejected.code === 'AUTH_FAILED');
  await saveToEnvFile(file, 'user', 'right');
  assert.equal((await store.forLogin()).password, 'right');
});

test('拒まれたときは、認証情報の置き場所に合う直し方を案内する', async t => {
  const file = join(await temporaryDirectory(t), 'test.env');
  const keychain = { username: 'user', password: 'old' };
  const next = async (env: Record<string, string>) => {
    const store = new CredentialStore({ env: { UNWC_ENV_FILE: file, ...env }, readKeychain: async () => keychain });
    const first = store.reject(await store.forLogin(), 'UNIPA').next ?? '';
    const again = await store.forLogin().then(() => assert.fail(), (error: UnwcError) => error.next);
    assert.equal(again, first);
    return first;
  };
  assert.match(await next({}), /setup/);
  // 先に使われる場所が古いままなら、setup で保存し直しても効かない。
  const fromEnv = await next({ UNWC_USERNAME: 'user', UNWC_PASSWORD: 'old' });
  assert.ok(fromEnv.includes('環境変数 UNWC_USERNAME') && !fromEnv.includes('setup'));
  await saveToEnvFile(file, 'user', 'old');
  const fromFile = await next({});
  assert.ok(fromFile.includes(file) && !fromFile.includes('setup'));
});

test('.env 形式のファイルは、所有者だけが読める権限で、ほかの行を残して書く', async t => {
  const file = join(await temporaryDirectory(t), 'sub', 'test.env');
  const store = new CredentialStore({ env: { UNWC_ENV_FILE: file }, readKeychain: async () => undefined });
  for (const password of ['plain', 'a b#c', `it's`, `'"mix`, '日本語', 'back\\nslash', '$HOME']) {
    await saveToEnvFile(file, '99zz999', password);
    assert.equal((await store.find())?.password, password);
  }
  await writeFile(file, '# メモ\nOTHER=1\nUNWC_USERNAME=old\nUNWC_PASSWORD=old\n', { mode: 0o644 });
  await saveToEnvFile(file, 'new', 'new');
  assert.equal(await readFile(file, 'utf8'), "# メモ\nOTHER=1\nUNWC_USERNAME='new'\nUNWC_PASSWORD='new'\n");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('security コマンドの出力から、記号や日本語を含むパスワードを読む', () => {
  const attributes = 'keychain: "x"\nattributes:\n    "acct"<blob>="99zz999"\n    "svce"<blob>="unwc-mcp"\n';
  const read = (secret: string) => parseKeychainItem(attributes, secret)?.password;
  assert.equal(read('password: "ab"c$1"\n'), 'ab"c$1');
  assert.equal(read('password: 0x61625C63  "ab\\134c"\n'), 'ab\\c');
  assert.equal(read('password: 0xE697A5E69CACE8AA9E  "\\346"\n'), '日本語');
  assert.equal(read('password: \n'), undefined);
  assert.equal(parseKeychainItem(attributes, 'password: "x"\n')?.username, '99zz999');
});

test('設定の誤りを、起動のときに見つける', () => {
  assert.equal(loadConfig({}).baseUrl, 'https://els.sa.dendai.ac.jp');
  assert.equal(loadConfig({ UNWC_CONFIRM: '${UNWC_CONFIRM}' }).confirmMode, 'auto');
  for (const env of [
    { UNWC_BASE_URL: 'http://els.sa.dendai.ac.jp' },
    { UNWC_BASE_URL: 'https://example.test/webclass' },
    { UNWC_CONFIRM: 'none' },
    { UNWC_REQUEST_INTERVAL_MS: '-1' }
  ]) {
    assert.throws(() => loadConfig(env), error => error instanceof UnwcError && error.code === 'VALIDATION');
  }
});

test('書き込みの操作を、前後に 1 行ずつ記録する', async t => {
  const directory = join(await temporaryDirectory(t), 'state');
  const log = new OperationLog(directory);
  const operation = { operation: 'webclass_submit_report', contentsId: 'c', contentsName: '架空のレポート', files: [{ name: 'a.pdf', sha256: '00' }] };
  assert.equal(await log.record(operation, async () => 'ok'), 'ok');
  const fail = (error: Error) => assert.rejects(log.record(operation, () => Promise.reject(error)), error);
  await fail(new UnwcError('SESSION_EXPIRED', 'x'));
  await fail(new UnwcError('OPERATION_UNCERTAIN', 'x'));
  await fail(new UnwcError('LAYOUT_CHANGED', 'x'));
  const path = join(directory, 'operations.jsonl');
  const lines = (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    lines.map(line => line['result']),
    ['pending', 'done', 'pending', 'failed', 'pending', 'uncertain', 'pending', 'uncertain']
  );
  assert.deepEqual({ ...lines[0], time: '' }, { time: '', ...operation, result: 'pending' });
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  // 教材の無い操作では、授業だけを残す。
  const message = { operation: 'webclass_send_message', courseId: 'x', courseName: '架空の授業' };
  await log.append(message, 'done');
  const { time: _, ...last } = JSON.parse((await readFile(path, 'utf8')).trimEnd().split('\n').at(-1)!) as Record<string, unknown>;
  assert.deepEqual(last, { ...message, result: 'done' });

  // 記録できないときは送らない。
  let sent = false;
  await writeFile(join(directory, 'file'), '');
  await assert.rejects(new OperationLog(join(directory, 'file')).record(operation, async () => (sent = true)));
  assert.equal(sent, false);
});
