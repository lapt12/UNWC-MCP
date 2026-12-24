import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';

import { loadConfig } from '../../src/config.ts';
import type { ConfirmMode } from '../../src/config.ts';
import { createContext } from '../../src/context.ts';
import { confirmationTokenSchema, registerTool } from '../../src/tools/support.ts';

/** 確認だけを試す道具 send を持つサーバー。operation を書き換えると、確認の後に中身が変わった場面になる。 */
export function createConfirmServer(mode: ConfirmMode, operation = { contents: '教材', sent: 0 }): McpServer {
  const server = new McpServer({ name: 'confirm-test', version: '0' });
  const ctx = createContext(loadConfig({ UNWC_CONFIRM: mode }));
  registerTool(
    server,
    ctx,
    'send',
    {
      title: '送る',
      description: '確認の試験',
      input: z.strictObject({ confirmation_token: confirmationTokenSchema }),
      output: z.object({ sent: z.number() }),
      effect: 'write'
    },
    async ({ confirmation_token }, call) => {
      const { contents } = operation;
      const question = call.confirm({
        operation: [contents],
        message: `「${contents}」を送る。取り消せない。`,
        label: '送る',
        token: confirmation_token
      });
      if (question) return question;
      return { data: { sent: ++operation.sent } };
    }
  );
  return server;
}

if (process.argv[2] === 'serve') serveStdio(() => createConfirmServer('auto'));
