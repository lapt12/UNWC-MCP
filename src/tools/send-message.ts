import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { AppContext } from '../context.ts';
import { isNotSent } from '../oplog.ts';
import type { Operation } from '../oplog.ts';
import { readUploadFile, UNSAFE_CHARACTERS } from '../webclass/attachments.ts';
import type { UploadFile } from '../webclass/attachments.ts';
import { fetchOutbox, findSent, prepareMessage, readResponse } from '../webclass/compose.ts';
import type { SentMessage } from '../webclass/compose.ts';
import { toJapanIso } from '../webclass/contents.ts';
import { confirmationTokenSchema, courseIdSchema, registerTool } from './support.ts';

const MAX_RECIPIENTS = 10;
// 確認の文に全文を出せる長さにする。
const MAX_MESSAGE_LENGTH = 3000;

// 学生は「99AA999」の形。教員など、ほかの形もあるので、氏名やコンマを除く程度にする。
const userIdSchema = z
  .string()
  .regex(/^[0-9A-Za-z]{4,16}$/, 'ユーザ ID は 4〜16 文字の英数字')
  .refine(id => /\d/.test(id), 'ユーザ ID は数字を含む');
// \p は u の印が無いと別の意味になり、道具の定義の pattern では印が伝わらないので、regex でなく refine で使う。
const isLine = (text: string) => !UNSAFE_CHARACTERS.test(text);
const isText = (text: string) => isLine(text.replace(/\r?\n|\t/g, ''));

interface LastSent {
  to: readonly string[];
  subject: string;
  at: number;
  verified: boolean;
}

/** 最後に送ったもの。送る途中で呼び出しが取り消されると、結果が届かず、もう一度頼まれることがある。McpServer を作り直しても覚えておく。 */
const lastSent = new WeakMap<AppContext, LastSent>();

/** 続けて、同じ人に同じ件名で送ろうとしていれば、その前の送信。 */
function findRepeated(ctx: AppContext, to: readonly string[], subject: string): LastSent | undefined {
  const last = lastSent.get(ctx);
  const known = new Set(last?.to.map(id => id.toLowerCase()));
  return last?.subject === subject && to.some(id => known.has(id.toLowerCase())) ? last : undefined;
}

export function registerSendMessageTools(server: McpServer, ctx: AppContext): void {
  registerTool(
    server,
    ctx,
    'webclass_send_message',
    {
      title: 'メッセージを送る',
      description:
        'WebClass のメッセージを、授業の先生や学生に送る。取り消せないので、利用者に頼まれたときだけ使い、送る前に利用者の確認を取る。' +
        '宛先のユーザ ID を推測しない (受信箱の差出人のユーザ ID か、利用者に聞いたものを使う)。' +
        '送った後に送信済箱で確かめる。verified が false でも送り直さず、利用者にブラウザーで確かめてもらう。',
      input: z.strictObject({
        course_id: courseIdSchema,
        to: z
          .array(userIdSchema)
          .min(1)
          .max(MAX_RECIPIENTS)
          .refine(ids => new Set(ids.map(id => id.toLowerCase())).size === ids.length, '同じ宛先が 2 回ある')
          .describe(`宛先のユーザ ID。${MAX_RECIPIENTS} 人まで。1 人ずつ別々に届き、ほかの宛先は相手に見えない。`),
        subject: z.string().trim().min(1).max(200).refine(isLine, '件名に改行や制御文字を使えない'),
        message: z
          .string()
          .trim()
          .min(1)
          .max(MAX_MESSAGE_LENGTH)
          .refine(isText, '本文に、改行とタブのほかの制御文字を使えない')
          .describe('本文。文字だけ (HTML は使えない)。'),
        attachment_path: z.string().min(1).refine(isLine, 'パスに制御文字を使えない').optional().describe('添付するファイルの絶対パスか、~/ で始まるパス。1 つだけ。'),
        confirmation_token: confirmationTokenSchema
      }),
      output: z.object({
        course_id: z.string(),
        course_name: z.string(),
        to: z.array(z.string()),
        subject: z.string(),
        attachment: z.object({ name: z.string(), size: z.number() }).nullable(),
        verified: z.boolean().describe('送信済箱に、送った後に増えた同じ件名のメッセージがあったか'),
        outbox: z.array(z.object({ to: z.string(), date: z.string().nullable() })).describe('見つかった行。宛先は画面の表記 (氏名)'),
        note: z.string().optional().describe('利用者に伝えること'),
        response_text: z.string().optional().describe('確かめられなかったときの、送信の後の画面の文')
      }),
      effect: 'write'
    },
    async ({ course_id, to, subject, message, attachment_path, confirmation_token }, call) => {
      const attachment = attachment_path === undefined ? undefined : await readUploadFile(attachment_path);
      const { courseName } = await ctx.coursePages.get(course_id);

      const repeated = findRepeated(ctx, to, subject);
      const pending = call.confirm({
        // repeated も入れる。直前の送信を知らせていない承諾では、2 通目を送らない。
        operation: { course_id, to, subject, message, attachment: attachment && { name: attachment.name, sha256: attachment.sha256 }, repeated: repeated?.at },
        message: confirmationText({ courseName, to, subject, message, attachment, repeated }),
        label: '送信する',
        token: confirmation_token
      });
      if (pending) return pending;

      // 作成の画面は、今いる授業のものになる。URL に授業が無く、client は自動で入らないので、必ず入り直す。
      await ctx.coursePages.get(course_id, { refresh: true });
      const before = await fetchOutbox(ctx.info);
      const form = await prepareMessage(ctx.info, { courseId: course_id, to, subject, message, ...(attachment && { attachment }) });
      const sentAt = Date.now();
      const operation: Operation = {
        operation: 'webclass_send_message',
        courseId: course_id,
        courseName,
        ...(attachment && { files: [{ name: attachment.name, sha256: attachment.sha256 }] })
      };
      const sent: LastSent = { to, subject, at: sentAt, verified: false };
      call.assertWanted();
      const response = await ctx.operations.record(operation, () => ctx.info.post(form.url, form.body)).catch((error: unknown) => {
        if (!isNotSent(error)) lastSent.set(ctx, sent);
        throw error;
      });
      lastSent.set(ctx, sent);

      // ここからは送信が済んでいるので、読めなくても誤りにせず、確かめられなかったと伝える。
      const found: SentMessage[] = await fetchOutbox(ctx.info).then(
        after => findSent(before, after, subject, sentAt),
        () => []
      );
      const verified = found.length > 0;
      sent.verified = verified;
      // 断られたときも応答は 200 のおそれがある。記録を「済み」のままで終えない。
      if (!verified) await ctx.operations.append(operation, 'uncertain').catch(() => console.error('unwc-mcp: 操作の記録に失敗した (webclass_send_message: uncertain)'));
      const note = verified
        ? found.length < to.length
          ? `宛先は ${to.length} 人だが、送信済箱で見つかったのは ${found.length} 行。全員に届いたかは、ブラウザーの送信済箱で確かめる。`
          : undefined
        : '送信はしたが、送信済箱で確かめられなかった。送り直さずに、ブラウザーの送信済箱で確かめる。';
      const responseText = verified ? '' : await readResponse(response.html, response.url).catch(() => '');
      return {
        data: {
          course_id,
          course_name: courseName,
          to,
          subject,
          attachment: attachment ? { name: attachment.name, size: attachment.size } : null,
          verified,
          outbox: found.map(({ to: name, date }) => ({ to: name, date })),
          ...(note !== undefined && { note }),
          ...(responseText !== '' && { response_text: responseText })
        }
      };
    }
  );
}

interface Confirmed {
  courseName: string;
  to: readonly string[];
  subject: string;
  message: string;
  attachment: UploadFile | undefined;
  repeated: LastSent | undefined;
}

function confirmationText({ courseName, to, subject, message, attachment, repeated }: Confirmed): string {
  return [
    'WebClass のメッセージを送る。送ると取り消せない。',
    ...(repeated
      ? [
          `注意: 同じ宛先と件名のメッセージを、直前に送っている (${toJapanIso(new Date(repeated.at)).slice(5, 16).replace('T', ' ')}${repeated.verified ? '' : '、届いたかは確かめられていない'})。` +
            '2 通目を送ってよいか、送信済箱で確かめる。'
        ]
      : []),
    `授業: ${courseName}`,
    `宛先 (${to.length} 人): ${to.join(', ')}`,
    `件名: ${subject}`,
    `添付: ${attachment ? `${attachment.name} (${attachment.size.toLocaleString('ja-JP')} バイト、${attachment.path})` : 'なし'}`,
    '本文 (ここから最後まで):',
    message
  ].join('\n');
}
