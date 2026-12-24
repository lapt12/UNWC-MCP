import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { isInputRequiredResult } from '@modelcontextprotocol/server';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Confirmations } from '../src/confirm.ts';
import type { ConfirmMode } from '../src/config.ts';
import { UnwcError } from '../src/errors.ts';
import { OperationLog } from '../src/oplog.ts';
import { createConfirmServer } from './fixtures/confirm-server.ts';
import { ACCEPT, textOfResult } from './helpers.ts';
import type { ElicitAnswer } from './helpers.ts';

type ElicitParams = { message: string; requestedSchema?: unknown };
type Answer = ElicitAnswer | ((params: ElicitParams) => ElicitAnswer);

function makeClient(answer?: Answer, mode?: 'auto', name = 'test') {
  const asked: string[] = [];
  const client = new Client(
    { name, version: '0' },
    { ...(answer && { capabilities: { elicitation: { form: {} } } }), ...(mode && { versionNegotiation: { mode } }) }
  );
  if (answer) {
    client.setRequestHandler('elicitation/create', async request => {
      asked.push(request.params.message);
      return typeof answer === 'function' ? answer(request.params) : answer;
    });
  }
  return { client, asked };
}

async function connect(t: TestContext, confirmMode: ConfirmMode, answer?: Answer, name?: string) {
  const operation = { contents: '教材', sent: 0 };
  const { client, asked } = makeClient(answer, undefined, name);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createConfirmServer(confirmMode, operation).connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  const call = (args: Record<string, string> = {}) => client.callTool({ name: 'send', arguments: args });
  return { call, asked, operation };
}

const tokenOf = (result: CallToolResult) => /confirmation_token="([^"]+)"/.exec(textOfResult(result))?.[1] ?? '';

test('elicitation: 承諾したら 1 回だけ実行する', async t => {
  const { call, asked, operation } = await connect(t, 'auto', ACCEPT);
  const result = await call();
  assert.deepEqual(result.structuredContent, { sent: 1 });
  assert.deepEqual(asked, ['「教材」を送る。取り消せない。']);
  assert.equal(operation.sent, 1);
});

test('elicitation: 拒否、cancel、印の無い承諾では実行しない', async t => {
  const cases: [ElicitAnswer, RegExp][] = [
    [{ action: 'decline' }, /承諾しなかった/],
    [{ action: 'cancel' }, /答えが無かった/],
    [{ action: 'accept' }, /欄が選ばれていない/],
    [{ action: 'accept', content: {} }, /欄が選ばれていない/],
    [{ action: 'accept', content: { confirm: false } }, /欄が選ばれていない/],
    [{ action: 'accept', content: { confirm: 'true' } }, /欄が選ばれていない/],
    [{ action: 'accept', content: { confirm: 'approve' } }, /欄が選ばれていない/]
  ];
  for (const [answer, message] of cases) {
    const { call, operation } = await connect(t, 'auto', answer);
    const result = await call();
    assert.equal(result.isError, true);
    assert.match(textOfResult(result), /^\[CONFIRMATION_REQUIRED\]/);
    assert.match(textOfResult(result), message);
    assert.equal(operation.sent, 0);
  }
});

/**
 * T3 Code 0.1.17 が、承認の画面の Approve から作る答え。欄は見せず、フォームの形だけから決める。
 * Claude Code では利用者が押したときだけ、Codex のすべてを許す設定では見せずに、これを返す。
 */
function t3Approve({ requestedSchema }: ElicitParams): ElicitAnswer {
  const { properties, required = [] } = requestedSchema as {
    properties: Record<string, { oneOf?: { const: string }[]; enum?: string[]; default?: string | boolean }>;
    required?: string[];
  };
  const content: Record<string, string | boolean> = {};
  for (const [name, field] of Object.entries(properties)) {
    const values = field.oneOf?.map(option => option.const) ?? field.enum ?? [];
    const value = values.find(option => /^(?:once|accept|approve|allow)$/i.test(option)) ?? field.default;
    if (value !== undefined) content[name] = value;
  }
  return required.every(name => name in content) ? { action: 'accept', content } : { action: 'cancel' };
}

test('T3 Code の Claude Code: Approve を押したら 1 回だけ実行する', async t => {
  const { call, asked, operation } = await connect(t, 'auto', t3Approve, 'claude-code');
  assert.deepEqual((await call()).structuredContent, { sent: 1 });
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /^「教材」を送る。取り消せない。\n確認の番号: [0-9a-f]{8}$/);
  assert.equal(operation.sent, 1);
});

test('T3 Code の Claude Code: 「Always allow this session」でも、次の確認を必ず見せる', async t => {
  const allowed = new Set<string>();
  let shown = 0;
  const { call } = await connect(
    t,
    'auto',
    params => {
      if (!allowed.has(params.message)) shown++;
      allowed.add(params.message);
      return t3Approve(params);
    },
    'claude-code'
  );
  await call();
  await call();
  assert.equal(shown, 2);
});

test('Claude Code: 拒否、cancel、承諾を選んでいない答えでは実行しない', async t => {
  const cases: [ElicitAnswer, RegExp][] = [
    [{ action: 'decline' }, /承諾しなかった/],
    [{ action: 'cancel' }, /答えが無かった/],
    [{ action: 'accept' }, /欄が選ばれていない/],
    // 直す前の真偽値の欄に、T3 Code が返した答え。
    [{ action: 'accept', content: {} }, /欄が選ばれていない/],
    [{ action: 'accept', content: { confirm: 'reject' } }, /欄が選ばれていない/],
    [{ action: 'accept', content: { confirm: true } }, /欄が選ばれていない/],
    [{ action: 'decline', content: { confirm: 'approve' } }, /承諾しなかった/]
  ];
  for (const [answer, message] of cases) {
    const { call, operation } = await connect(t, 'auto', answer, 'claude-code');
    const result = await call();
    assert.match(textOfResult(result), /^\[CONFIRMATION_REQUIRED\]/);
    assert.match(textOfResult(result), message);
    assert.equal(operation.sent, 0);
  }
});

test('T3 Code の Codex: 確認を見せずに作られた答えでは実行しない', async t => {
  for (const name of ['codex-mcp-client', 'test']) {
    const { call, operation } = await connect(t, 'auto', t3Approve, name);
    assert.match(textOfResult(await call()), /欄が選ばれていない/);
    assert.equal(operation.sent, 0);
  }
});

test('elicitation: 答えを待つ間に中身が変わるか、期限が切れたら実行しない', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const changed = await connect(t, 'auto', () => {
    changed.operation.contents = '別の教材';
    return ACCEPT;
  });
  const expired = await connect(t, 'auto', () => {
    t.mock.timers.tick(10 * 60_000);
    return ACCEPT;
  });
  for (const { call, operation } of [changed, expired]) {
    assert.match(textOfResult(await call()), /^\[CONFIRMATION_INVALID\]/);
    assert.equal(operation.sent, 0);
  }
});

test('elicitation: 同じ承諾を 2 度使えず、作った requestState も通らない', () => {
  const confirmations = new Confirmations('elicit');
  const server = { server: { getClientCapabilities: () => ({ elicitation: {} }), getClientVersion: () => undefined } } as unknown as McpServer;
  const ask = (requestState?: string, accepted = true) => {
    const inputResponses = requestState === undefined ? undefined : { confirm: { action: 'accept', content: { confirm: accepted } } };
    const mcp = { mcpReq: { envelope: undefined, inputResponses, requestState: () => requestState } } as unknown as ServerContext;
    return confirmations.require({ tool: 'send', operation: 1, message: 'm', label: '送る', token: undefined }, server, mcp);
  };
  const first = ask();
  assert.ok(isInputRequiredResult(first));
  const state = first.requestState!;
  assert.equal(ask(state), undefined);
  for (const reused of [state, 'forged']) {
    assert.throws(() => ask(reused), error => error instanceof UnwcError && error.code === 'CONFIRMATION_INVALID');
  }
});

test('確認の画面のための値を confirmation_token に使えず、比べられない中身は断る', () => {
  const confirmations = new Confirmations('auto');
  const server = (elicitation?: object) => ({ server: { getClientCapabilities: () => ({ elicitation }), getClientVersion: () => undefined } }) as unknown as McpServer;
  const mcp = { mcpReq: { envelope: undefined, inputResponses: undefined, requestState: () => undefined } } as unknown as ServerContext;
  const request = { tool: 'send', operation: { a: [1, null, 'x'] } as unknown, message: 'm', label: '送る', token: undefined };
  const asked = confirmations.require(request, server({}), mcp);
  assert.ok(isInputRequiredResult(asked));
  assert.throws(() => confirmations.require({ ...request, token: asked.requestState! }, server(), mcp), { code: 'CONFIRMATION_INVALID' });
  // どれも JSON では {} になり、中身の違いに気づけない。
  for (const value of [new Map([[1, 2]]), new Set([1]), new File(['x'], 'a')]) {
    assert.throws(() => confirmations.require({ ...request, operation: { value } }, server(), mcp), TypeError);
  }
});

test('別の道具のために出したトークンは使えない', () => {
  const confirmations = new Confirmations('token');
  const mcp = { mcpReq: {} } as unknown as ServerContext;
  const require = (tool: string, token?: string) =>
    confirmations.require({ tool, operation: 1, message: 'm', label: '送る', token }, {} as McpServer, mcp);
  const issue = () => {
    try {
      require('send');
    } catch (error) {
      return /confirmation_token="([^"]+)"/.exec((error as UnwcError).next ?? '')![1]!;
    }
    return assert.fail('確認なしで通った');
  };
  assert.throws(() => require('other', issue()), { code: 'CONFIRMATION_INVALID' });
  assert.equal(require('send', issue()), undefined);
});

test('対応しないクライアントでは、auto は 2 段階のトークンにし、elicit は断る', async t => {
  const { call, operation } = await connect(t, 'auto');
  const first = await call();
  assert.equal(first.isError, true);
  assert.match(textOfResult(first), /「教材」を送る。取り消せない。/);
  assert.match(textOfResult(first), /承諾を得るまで 2 回目を呼ばない/);
  assert.equal(operation.sent, 0);
  assert.deepEqual((await call({ confirmation_token: tokenOf(first) })).structuredContent, { sent: 1 });

  const strict = await connect(t, 'elicit');
  const refused = textOfResult(await strict.call());
  assert.match(refused, /^\[CONFIRMATION_REQUIRED\]/);
  assert.doesNotMatch(refused, /confirmation_token/);
  assert.equal(strict.operation.sent, 0);
});

test('トークン: 2 度目、中身の変更、別の道具、期限切れ、でたらめな値を断る', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // token は、elicitation に対応したクライアントでもトークンを使う。
  const { call, asked, operation } = await connect(t, 'token', ACCEPT);
  const isInvalid = async (args: Record<string, string>) =>
    assert.match(textOfResult(await call(args)), /^\[CONFIRMATION_INVALID\]/);

  const used = tokenOf(await call());
  assert.equal((await call({ confirmation_token: used })).isError, undefined);
  await isInvalid({ confirmation_token: used });

  const changed = tokenOf(await call());
  operation.contents = '別の教材';
  await isInvalid({ confirmation_token: changed });
  operation.contents = '教材';
  await isInvalid({ confirmation_token: changed }); // 合わなかったトークンも、もう使えない

  const other = tokenOf(await call());
  const result = await call({ confirmation_token: other, tool: 'x' });
  assert.equal(result.isError, true); // 知らない引数は、黙って捨てずに断る

  const expired = tokenOf(await call());
  t.mock.timers.tick(10 * 60_000);
  await isInvalid({ confirmation_token: expired });
  await isInvalid({ confirmation_token: 'x' });
  assert.equal(operation.sent, 1);
  assert.deepEqual(asked, []);
});

for (const [era, mode] of [['legacy', undefined], ['modern', 'auto']] as const) {
  test(`stdio (${era}) でも、T3 Code の Claude Code の承認で実行する`, async t => {
    const path = fileURLToPath(new URL('./fixtures/confirm-server.ts', import.meta.url));
    const { client } = makeClient(t3Approve, mode, 'claude-code');
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path, 'serve'], stderr: 'inherit' }));
    t.after(() => client.close());
    assert.equal(client.getProtocolEra(), era);
    assert.match(textOfResult(await client.callTool({ name: 'send', arguments: {} })), /"sent":1/);
  });
}

for (const [era, mode] of [['legacy', undefined], ['modern', 'auto']] as const) {
  test(`stdio (${era}) でも、承諾したときだけ実行する`, async t => {
    const path = fileURLToPath(new URL('./fixtures/confirm-server.ts', import.meta.url));
    for (const [answer, expected] of [[ACCEPT, /"sent":1/], [{ action: 'decline' }, /承諾しなかった/], [undefined, /confirmation_token=/]] as const) {
      const { client, asked } = makeClient(answer, mode);
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [path, 'serve'], stderr: 'inherit' }));
      t.after(() => client.close());
      assert.equal(client.getProtocolEra(), era);
      assert.match(textOfResult(await client.callTool({ name: 'send', arguments: {} })), expected);
      assert.equal(asked.length, answer ? 1 : 0);
    }
  });
}

test('送る前の記録を書けなければ、送らずに、送っていないと伝える', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'unwc-mcp-'));
  t.after(() => rm(directory, { recursive: true }));
  await writeFile(join(directory, 'file'), '');
  let sent = 0;
  const operation = { operation: 'send', contentsId: '1', contentsName: '教材' };
  await assert.rejects(
    new OperationLog(join(directory, 'file')).record(operation, async () => sent++),
    error => error instanceof UnwcError && error.code === 'NOT_AVAILABLE' && /送っていない/.test(error.message)
  );
  assert.equal(sent, 0);
});
