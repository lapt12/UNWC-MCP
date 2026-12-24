import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

import { loadConfig } from '../src/config.ts';
import type { Env } from '../src/config.ts';
import { createContext } from '../src/context.ts';
import type { AppContext } from '../src/context.ts';
import { CredentialStore } from '../src/credentials.ts';
import { createServer } from '../src/server.ts';
import { startFakeUnipa } from './fake-unipa/index.ts';
import type { FakeUnipa } from './fake-unipa/index.ts';
import { startFakeWebClass } from './fake-webclass/index.ts';
import type { FakeWebClass } from './fake-webclass/index.ts';

export async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'unwc-mcp-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export interface World {
  fake: FakeWebClass;
  unipa: FakeUnipa;
  ctx: AppContext;
  /** 保存先、記録、設定が指す一時フォルダー。 */
  directory: string;
  env: Record<string, string>;
}

/** 架空の WebClass と UNIPA と、それを指す AppContext を作る。試験が終わると片付ける。 */
export async function createWorld(t: TestContext, env: Env = {}): Promise<World> {
  const fake = await startFakeWebClass();
  t.after(() => fake.close());
  const unipa = await startFakeUnipa();
  t.after(() => unipa.close());
  // 本物では、同じ ID とパスワードで両方に入る。
  Object.assign(unipa.state, { username: fake.state.username, password: fake.state.password });
  const directory = await temporaryDirectory(t);
  const all = {
    UNWC_BASE_URL: fake.baseUrl,
    UNWC_UNIPA_BASE_URL: unipa.baseUrl,
    UNWC_REQUEST_INTERVAL_MS: '0',
    UNWC_USERNAME: fake.state.username,
    UNWC_PASSWORD: fake.state.password,
    UNWC_STATE_DIR: join(directory, 'state'),
    UNWC_DOWNLOAD_DIR: join(directory, 'downloads'),
    UNWC_ENV_FILE: join(directory, 'none.env'),
    ...env
  } as Record<string, string>;
  const credentials = new CredentialStore({ env: all, readKeychain: async () => undefined });
  return { fake, unipa, ctx: createContext(loadConfig(all), credentials), directory, env: all };
}

export type ElicitAnswer = {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, boolean | string>;
};

export const ACCEPT: ElicitAnswer = { action: 'accept', content: { confirm: true } };

/** MCP のクライアントをつなぐ。answer を渡すと、elicitation に対応したクライアントになる。 */
export async function connectClient(
  t: TestContext,
  ctx: AppContext,
  answer?: ElicitAnswer | (() => ElicitAnswer | Promise<ElicitAnswer>)
): Promise<{ client: Client; asked: string[] }> {
  const asked: string[] = [];
  const client = new Client({ name: 'test', version: '0' }, answer ? { capabilities: { elicitation: { form: {} } } } : {});
  if (answer) {
    client.setRequestHandler('elicitation/create', async request => {
      asked.push(request.params.message);
      return typeof answer === 'function' ? answer() : answer;
    });
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(ctx).connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  return { client, asked };
}

export const textOfResult = (result: CallToolResult): string =>
  result.content.map(block => (block.type === 'text' ? block.text : '')).join('\n');

/** 成功した結果の中身。誤りなら、その文で試験を落とす。 */
export function dataOf<T = Record<string, unknown>>(result: CallToolResult): T {
  if (result.isError) throw new Error(`道具が誤りを返した: ${textOfResult(result)}`);
  return result.structuredContent as T;
}
