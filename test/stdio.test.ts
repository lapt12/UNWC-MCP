import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { createWorld, dataOf } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

for (const [era, mode] of [['legacy', undefined], ['modern', 'auto']] as const) {
  test(`stdio (${era}): つなぐだけではログインせず、道具を呼ぶと読む`, async t => {
    const { fake, env } = await createWorld(t);
    const client = new Client({ name: 'test', version: '0' }, mode ? { versionNegotiation: { mode } } : {});
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI], env, stderr: 'inherit' }));
    t.after(() => client.close());
    assert.equal(client.getProtocolEra(), era);
    const { tools } = await client.listTools();
    for (const name of ['webclass_list_courses', 'webclass_get_course', 'webclass_get_content_info']) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.equal(tool?.annotations?.readOnlyHint, true, name);
      assert.ok(tool.outputSchema);
    }
    assert.match(client.getInstructions() ?? '', /取り消せない/);
    assert.equal(fake.requests.length, 0);

    const data = dataOf<{ timetable: unknown[] }>(await client.callTool({ name: 'webclass_list_courses', arguments: {} }));
    assert.equal(data.timetable.length, 3);
  });
}

const start = (args: string[], env: Record<string, string>) =>
  spawn(process.execPath, [CLI, ...args], { env: { ...env, PATH: process.env['PATH'] ?? '' }, stdio: ['pipe', 'pipe', 'pipe'] });

test('標準入力が閉じたら、すぐに終わる', async t => {
  const { env } = await createWorld(t);
  const child = start([], env);
  child.stdin.end();
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});

test('check は読み取りだけを試し、setup は端末でないと断る', async t => {
  const { fake, env } = await createWorld(t);
  const check = start(['check'], env);
  let output = '';
  check.stdout.on('data', chunk => (output += String(chunk)));
  const [code] = await once(check, 'close');
  assert.equal(code, 0, output);
  assert.match(output, /OK {4}授業の一覧/);
  assert.doesNotMatch(output, /架空/);
  // ログインと、画面と同じ未読の数の問い合わせのほかは、POST しない。
  const posts = fake.requests.filter(request => request.method === 'POST').map(request => request.path);
  assert.deepEqual(posts.filter(path => !/\/login\.php$|\/api\/count$/.test(path)), []);

  for (const [args, expected] of [[['setup'], 1], [['unknown'], 2]] as const) {
    const child = start([...args], env);
    let message = '';
    child.stderr.on('data', chunk => (message += String(chunk)));
    child.stdin.end('99zz999\npassword\n');
    assert.equal((await once(child, 'close'))[0], expected);
    if (args[0] === 'unknown') assert.ok(message.includes(`node "${CLI}" [setup | check]`), message);
  }
});
