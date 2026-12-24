#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { allChecks } from './checks/all.ts';
import { runChecks } from './checks/run.ts';
import { loadConfig } from './config.ts';
import { createContext } from './context.ts';
import { cliCommand } from './credentials.ts';
import { UnwcError } from './errors.ts';
import { createServer } from './server.ts';
import { setup } from './setup.ts';

const USAGE = `使い方: ${cliCommand('[setup | check]')}
  引数なし  MCP サーバーを標準入出力で動かす
  setup     UNIPA と WebClass の認証情報を保存し、WebClass へのログインを試す
  check     本物の UNIPA と WebClass にログインして読み取りだけを試し、読めたかどうかを表示する`;

function serve(): void {
  const ctx = createContext(loadConfig());
  // クライアントは接続を確かめるだけのために起動することがあるので、ここではログインしない。
  const handle = serveStdio(() => createServer(ctx));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void handle.close().finally(() => process.exit(0)));
  }
  // 受験の保持や通信の途中でも、クライアントがいなくなったらすぐに終わる。
  process.stdin.once('close', () => setTimeout(() => process.exit(0), 300).unref());
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (rest.length === 0 && command === undefined) return serve();
  if (rest.length === 0 && command === 'setup') return setup(createContext(loadConfig()));
  if (rest.length === 0 && command === 'check') {
    const succeeded = await runChecks(allChecks, createContext(loadConfig()), console.log);
    process.exitCode = succeeded ? 0 : 1;
    return;
  }
  console.error(USAGE);
  process.exitCode = 2;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof UnwcError ? `[${error.code}] ${error.message}\n${error.next ?? ''}`.trimEnd() : error);
  process.exitCode = 1;
}
