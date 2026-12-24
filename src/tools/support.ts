import { inspect } from 'node:util';

import { isInputRequiredResult } from '@modelcontextprotocol/server';
import type { CallToolResult, ContentBlock, InputRequiredResult, McpServer, ServerContext, ToolAnnotations } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { ConfirmRequest } from '../confirm.ts';
import type { AppContext } from '../context.ts';
import { APP_NAME, UnwcError } from '../errors.ts';

/** 道具 1 回の結果の上限 (文字)。 */
export const MAX_RESULT_LENGTH = 40_000;
/** 一覧や長い文に使ってよい長さ。残りは、ほかの項目のためにあけておく。 */
const PAYLOAD_LENGTH = 32_000;

export const courseIdSchema = z
  .string()
  .regex(/^[0-9A-Za-z]{8,64}$/)
  .describe('授業 ID。webclass_list_courses の course_id。');
export const contentsIdSchema = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .describe('教材 ID (32 桁の 16 進数)。webclass_get_course の contents_id。');
export const offsetSchema = z.number().int().min(0).default(0).describe('続きを読む位置。前の結果の next_offset を渡す。');
export const confirmationTokenSchema = z
  .string()
  .optional()
  .describe('前の呼び出しが返した値。利用者が内容を見て承諾したときだけ渡す。');

/**
 * read: WebClass に跡を残さない。
 * trace: 利用回数や既読の印が付く。
 * write: 提出や受験など、取り消せない書き込み。
 */
export type ToolEffect = 'read' | 'trace' | 'write';

const ANNOTATIONS: Record<ToolEffect, ToolAnnotations> = {
  read: { readOnlyHint: true, openWorldHint: true },
  trace: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  write: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
};

export interface ToolDefinition<Input extends z.ZodObject, Output extends z.ZodObject> {
  title: string;
  description: string;
  /** z.strictObject で作る。名前を間違えた引数を黙って捨てないため。 */
  input: Input;
  output: Output;
  effect: ToolEffect;
  /** 受験中にも使えるか。webclass_get_status、受験の道具、webclass_submit_report だけ true にする。 */
  duringAttempt?: boolean;
}

export interface ToolCall {
  /** 取り消せない操作の前に呼ぶ。値が返ったら、それをそのまま道具の結果にする。undefined なら承諾済み。 */
  confirm(request: Omit<ConfirmRequest, 'tool'>): InputRequiredResult | undefined;
  /**
   * 呼び出しが取り消されていたら NOT_AVAILABLE を投げる。承諾の後にも GET が続くので、書き込みの POST の直前で毎回呼ぶ。
   * 送り始めた後は、届いたかどうかを記録に残せるよう、止めずに最後まで進める。
   */
  assertWanted(): void;
}

export interface ToolAnswer<Output extends z.ZodObject> {
  data: z.output<Output>;
  /** 画像など、JSON の文字に加えて返すもの。 */
  media?: ContentBlock[];
}

/**
 * 道具を登録する。呼び出しを 1 つずつにし、受験中は断り、UnwcError を isError の結果に直す。
 * 確認の答えが届くと、handler は最初からもう一度呼ばれる。
 */
export function registerTool<Input extends z.ZodObject, Output extends z.ZodObject>(
  server: McpServer,
  ctx: AppContext,
  name: string,
  definition: ToolDefinition<Input, Output>,
  handler: (args: z.output<Input>, call: ToolCall) => Promise<ToolAnswer<Output> | InputRequiredResult>
): void {
  const { title, description, input, output, effect, duringAttempt = false } = definition;

  const run = (args: z.output<Input>, mcp: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
    // 取り消しの後は、結果を返しても届かない。
    const assertWanted = () => {
      if (mcp.mcpReq.signal.aborted) throw new UnwcError('NOT_AVAILABLE', '呼び出しが取り消されたので、実行していない。');
    };
    return ctx.exclusive(async () => {
      try {
        assertWanted();
        if (ctx.activeAttempt && !duringAttempt) throw attemptActive(ctx.activeAttempt.contentsName);
        const answer = await handler(args, {
          confirm: request => {
            assertWanted();
            return ctx.confirmations.require({ ...request, tool: name }, server, mcp);
          },
          assertWanted
        });
        return isInputRequiredResult(answer) ? answer : toResult(answer as ToolAnswer<Output>, effect);
      } catch (error) {
        return toErrorResult(name, error, effect);
      }
    });
  };

  const config = { title, description, inputSchema: input as z.ZodObject, outputSchema: output as z.ZodObject, annotations: ANNOTATIONS[effect] };
  server.registerTool(name, config, async (args, mcp) => run(args as z.output<Input>, mcp) as Promise<CallToolResult>);
}

function toResult<Output extends z.ZodObject>(answer: ToolAnswer<Output>, effect: ToolEffect): CallToolResult {
  const { media = [] } = answer;
  const text = withoutToken(JSON.stringify(answer.data));
  const data = JSON.parse(text) as Record<string, unknown>;
  if (text.length > MAX_RESULT_LENGTH) {
    // 書き込みは済んでいる。失敗と読んで、やり直させない。
    if (effect === 'write') throw new UnwcError('OPERATION_UNCERTAIN', '操作は最後まで進んだが、結果が長すぎて返せない。', 'やり直さず、画面で結果を確かめる。');
    throw new UnwcError('VALIDATION', `結果が長すぎる (${text.length} 文字)。`, '範囲を絞って呼び直す。');
  }
  return { content: [{ type: 'text', text }, ...media], structuredContent: data };
}

/** 各道具が外し忘れても、acs_ を外へ出さない。 */
function withoutToken(text: string): string {
  return (
    text
      .replace(/\?acs_=[\w%-]*(?:&amp;|&)/g, '?')
      .replace(/(?:\?|&amp;|&)acs_=[\w%-]*/g, '')
      // ほかの URL の中に、% で書かれて入っているものなど。
      .replace(/acs_(?:=|%(?:25)*3D)[\w-]*/gi, '')
  );
}

function toErrorResult(tool: string, error: unknown, effect: ToolEffect = 'read'): CallToolResult {
  if (!(error instanceof UnwcError)) console.error(withoutToken(`${APP_NAME}: ${tool} で予期しない誤り ${inspect(error)}`));
  const text =
    error instanceof UnwcError
      ? `[${error.code}] ${error.message}${error.next === undefined ? '' : `\n次にすること: ${error.next}`}`
      : `予期しない誤りで止まった: ${error instanceof Error ? error.message : String(error)}` +
        (effect === 'write' ? '\n次にすること: 操作が済んだおそれがある。やり直さず、画面で結果を確かめる。' : '');
  return { content: [{ type: 'text', text: withoutToken(text) }], isError: true };
}

function attemptActive(contentsName: string): UnwcError {
  return new UnwcError(
    'ATTEMPT_ACTIVE',
    `「${contentsName}」を受験中なので、ほかの操作をしない。授業を開くと、受験中の画面が切れるおそれがある。`,
    'webclass_get_attempt で今の状態を確かめる。続けるなら受験の道具か、レポートなら webclass_submit_report を使う。やめるなら webclass_suspend_attempt で中断する。' +
      'webclass_finish_attempt は採点・終了で取り消せず、空の問もそのまま提出になるので、利用者が終えると決めたときだけ使う。'
  );
}

/** 長い文を offset から切り出す。 */
export function sliceText(text: string, offset: number): { text: string; next_offset: number | null; total_length: number } {
  if (offset > text.length) throw new UnwcError('VALIDATION', `offset は ${text.length} 以下にする。`);
  let end = Math.min(text.length, offset + PAYLOAD_LENGTH);
  // 改行や引用符は JSON で長くなる。
  while (JSON.stringify(text.slice(offset, end)).length > PAYLOAD_LENGTH) end -= Math.ceil((end - offset) / 10);
  // 絵文字などの 2 つ組の途中で切らない。
  if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1] ?? '')) end--;
  return { text: text.slice(offset, end), next_offset: end < text.length ? end : null, total_length: text.length };
}

/** 一覧を offset から、上限に収まる件数だけ取る。 */
export function sliceItems<T>(items: readonly T[], offset: number): { items: T[]; next_offset: number | null; total: number } {
  const taken: T[] = [];
  let length = 0;
  for (const item of items.slice(offset)) {
    length += JSON.stringify(item).length + 1;
    if (length > PAYLOAD_LENGTH && taken.length > 0) break;
    taken.push(item);
  }
  const end = offset + taken.length;
  return { items: taken, next_offset: end < items.length ? end : null, total: items.length };
}

export const pageShape = {
  next_offset: z.number().nullable().describe('続きがあれば、次に渡す offset'),
  total: z.number()
};
