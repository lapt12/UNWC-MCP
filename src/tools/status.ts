import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

import { leftNote } from '../attempt/state.ts';
import type { AppContext } from '../context.ts';
import { UnwcError } from '../errors.ts';
import { fetchUnreadCounts } from '../webclass/messages.ts';
import { registerTool } from './support.ts';

/** webclass_get_status */
export function registerStatusTools(server: McpServer, ctx: AppContext): void {
  registerTool(
    server,
    ctx,
    'webclass_get_status',
    {
      title: '接続の状態',
      description:
        '認証情報の有無と取り出し元、WebClass にログインできるか、未読のメッセージとお知らせの数、受験中の教材、起動し直す前から開いたままかもしれない受験を返す。' +
        '受験中に呼ぶと、WebClass へは何も送らず、ログインと未読の数は null になる。',
      input: z.strictObject({}),
      output: z.object({
        credentials: z.object({
          found: z.boolean(),
          source: z.enum(['env', 'file', 'keychain']).nullable().describe('env = 環境変数、file = .env ファイル、keychain = macOS のキーチェーン')
        }),
        logged_in: z.boolean().nullable().describe('確かめられなければ null'),
        problem: z.string().nullable().describe('ログインできないか、未読の数を読めなかった理由と、次にすること'),
        unread_messages: z.number().nullable().describe('読めなければ null'),
        unread_announcements: z.number().nullable().describe('読めなければ null'),
        active_attempt: z.object({ course_id: z.string(), contents_id: z.string(), name: z.string() }).nullable().describe('受験中の教材'),
        left_attempt_note: z
          .string()
          .nullable()
          .describe(
            'サーバーが起動し直される前に始めて、開いたままかもしれない受験の知らせ。無ければ null。あれば利用者に伝える。利用者が確かめた後、受験中でないときに webclass_suspend_attempt に discard: true を渡すと消える'
          )
      }),
      effect: 'read',
      duringAttempt: true
    },
    async () => {
      const { activeAttempt, credentials, top } = ctx;
      let source: 'env' | 'file' | 'keychain' | null = null;
      let loggedIn: boolean | null = null;
      let problem: string | null = null;
      let unread: { messages: number | null; announcements: number | null } = { messages: null, announcements: null };
      try {
        source = (await credentials.find())?.origin ?? null;
        if (!activeAttempt) {
          loggedIn = false;
          const alreadyLoggedIn = top.loggedIn;
          if (!alreadyLoggedIn) await top.login();
          unread = await fetchUnreadCounts(top);
          loggedIn = top.loggedIn;
          if (!loggedIn) problem = 'ログインが保たれなかった。ほかの端末で同時にログインしていないかを確かめる。';
          else if (unread.messages === null || unread.announcements === null) {
            problem = '未読の数を読めなかった。通信の失敗か、画面の変化のおそれがある。時間をおいて試す。';
            // どちらも読めなければ、前からのログインが今も有効かは分からない。
            if (alreadyLoggedIn && unread.messages === null && unread.announcements === null) loggedIn = null;
          }
        }
      } catch (error) {
        if (!(error instanceof UnwcError)) throw error;
        problem = [`[${error.code}] ${error.message}`, error.next].filter(Boolean).join(' ');
      }
      return {
        data: {
          credentials: { found: source !== null, source },
          logged_in: loggedIn,
          problem,
          unread_messages: unread.messages,
          unread_announcements: unread.announcements,
          active_attempt: activeAttempt && {
            course_id: activeAttempt.courseId,
            contents_id: activeAttempt.contentsId,
            name: activeAttempt.contentsName
          },
          left_attempt_note: leftNote(ctx) || null
        }
      };
    }
  );
}
