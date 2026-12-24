import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

import { registerTool } from '../src/tools/support.ts';
import type { ToolEffect } from '../src/tools/support.ts';
import { createWorld, textOfResult } from './helpers.ts';

test('道具の結果から acs_ を外し、書き込みの後の誤りでは、やり直さないよう伝える', async t => {
  const { ctx } = await createWorld(t);
  const server = new McpServer({ name: 'test', version: '0' });
  const add = (name: string, effect: ToolEffect, run: () => string) =>
    registerTool(server, ctx, name, { title: name, description: name, input: z.strictObject({}), output: z.object({ value: z.string() }), effect }, async () => ({
      data: { value: run() }
    }));
  add('links', 'read', () => '/a?acs_=0a1b&file=1 /b?file=1&acs_=0a1b /c?acs_=0a1b /d?x=1&amp;acs_=0a1b&amp;y=2');
  add('nested', 'read', () => '/a?to=%2Fb%3Facs_%3D0a1b%26c%3D1 /a?to=acs_%253D0a1b%2526c');
  add('long_write', 'write', () => 'x'.repeat(50_000));
  add('long_read', 'read', () => 'x'.repeat(50_000));
  add('broken_write', 'write', () => {
    throw new Error('壊れた ?acs_=0a1b');
  });

  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  const logged = t.mock.method(console, 'error', () => undefined);

  const links = await client.callTool({ name: 'links', arguments: {} });
  assert.deepEqual(links.structuredContent, { value: '/a?file=1 /b?file=1 /c /d?x=1&amp;y=2' });
  assert.doesNotMatch(textOfResult(links), /acs_/);
  assert.match(textOfResult(await client.callTool({ name: 'long_write', arguments: {} })), /^\[OPERATION_UNCERTAIN\].*\n.*やり直さず/);
  assert.match(textOfResult(await client.callTool({ name: 'long_read', arguments: {} })), /^\[VALIDATION\]/);
  const broken = textOfResult(await client.callTool({ name: 'broken_write', arguments: {} }));
  assert.match(broken, /やり直さず/);
  assert.doesNotMatch(broken, /acs_/);
  const nested = await client.callTool({ name: 'nested', arguments: {} });
  assert.deepEqual(nested.structuredContent, { value: '/a?to=%2Fb%3F%26c%3D1 /a?to=%2526c' });
  // クライアントが残す stderr にも書かない。
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /壊れた/);
  assert.doesNotMatch(String(logged.mock.calls.map(call => call.arguments)), /acs_/);
});

test('順番を待つ間か、確認の前に取り消された呼び出しは、実行しない', async t => {
  const { ctx } = await createWorld(t, { UNWC_CONFIRM: 'token' });
  const server = new McpServer({ name: 'test', version: '0' });
  const sent: string[] = [];
  let release = () => {};
  let entered = () => {};
  const input = z.strictObject({ name: z.string(), wait: z.boolean().default(false), token: z.string().optional() });
  registerTool(server, ctx, 'send', { title: 's', description: 's', input, output: z.object({}), effect: 'write' }, async ({ name, wait, token }, call) => {
    if (wait) {
      entered();
      await new Promise<void>(done => (release = done));
    }
    const asked = call.confirm({ operation: name, message: 'm', label: '送る', token });
    if (asked) return asked;
    sent.push(name);
    return { data: {} };
  });
  registerTool(server, ctx, 'save', { title: 's', description: 's', input: z.strictObject({}), output: z.object({}), effect: 'write' }, async () => {
    sent.push('確認の要らない書き込み');
    return { data: {} };
  });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  const tokenFor = async (name: string) =>
    /confirmation_token="([^"]+)"/.exec(textOfResult(await client.callTool({ name: 'send', arguments: { name } })))![1]!;

  const [running, queued] = [await tokenFor('running'), await tokenFor('queued')];
  const started = new Promise<void>(done => (entered = done));
  const cancel = new AbortController();
  const calls = [
    client.callTool({ name: 'send', arguments: { name: 'running', wait: true, token: running } }, { signal: cancel.signal }),
    client.callTool({ name: 'send', arguments: { name: 'queued', token: queued } }, { signal: cancel.signal }),
    client.callTool({ name: 'save', arguments: {} }, { signal: cancel.signal })
  ].map(call => assert.rejects(call));
  await started;
  cancel.abort();
  await Promise.all(calls);
  release();
  // 列の最後まで待つ。
  await ctx.exclusive(async () => undefined);
  assert.deepEqual(sent, []);
  // 取り消された呼び出しは、承諾を使っていない。
  await client.callTool({ name: 'send', arguments: { name: 'queued', token: queued } });
  assert.deepEqual(sent, ['queued']);
});
