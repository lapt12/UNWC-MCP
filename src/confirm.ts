import { createHash, randomUUID } from 'node:crypto';

import { acceptedContent, CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, inputRequired, inputResponse } from '@modelcontextprotocol/server';
import type { ClientCapabilities, Implementation, InputRequiredResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { ConfirmMode } from './config.ts';
import { UnwcError } from './errors.ts';

export interface ConfirmRequest {
  /** 道具の名前。 */
  tool: string;
  /**
   * 操作の中身 (教材 ID、ファイルの SHA-256、回答)。承諾の後に変わったら実行しない。
   * 残り時間のように、同じ操作でも呼ぶたびに変わる値を入れない。
   */
  operation: unknown;
  /** 利用者に見せる文。授業名、教材名、期限、取り消せないことなど。 */
  message: string;
  /** 承諾の欄や選択肢の名前。例: 「提出する」。 */
  label: string;
  /** 道具の引数 confirmation_token。 */
  token: string | undefined;
}

const TTL_MS = 10 * 60_000;
const ANSWER_KEY = 'confirm';
/** 確認の番号を足しても、クライアントの上限の目安 (4,000 文字) を超えない長さ。 */
const MAX_MESSAGE_LENGTH = 3950;

/** 確認の画面に置く欄。どれも、承諾を表す値が届いたときだけ実行する。 */
interface AnswerForm {
  request(message: string, label: string): ReturnType<typeof inputRequired.elicit>;
  accepted: z.ZodType<Record<string, unknown>>;
}

const checkbox: AnswerForm = {
  request: (message, label) =>
    inputRequired.elicit({
      message,
      // 欄の無いフォームは、設定によっては利用者に見せずに承諾される。
      requestedSchema: z.object({ confirm: z.boolean().optional().meta({ title: label }) })
    }),
  accepted: z.object({ confirm: z.literal(true) })
};

/**
 * Claude Code のための欄。T3 Code は Claude Code の確認を、欄の無い承認の画面に置き換える。
 * 承認が押されると、真偽値の欄は空のまま、選択肢の欄は approve という値を選んで返す。
 */
const choice: AnswerForm = {
  request: (message, label) =>
    inputRequired.elicit({
      // T3 Code で「Always allow this session」を選ぶと、次から同じ文の確認は見せずに承諾される。毎回違う文にして防ぐ。
      message: `${message}\n確認の番号: ${randomUUID().slice(0, 8)}`,
      requestedSchema: {
        type: 'object',
        properties: {
          confirm: {
            type: 'string',
            title: '実行するか',
            oneOf: [
              { const: 'approve', title: label },
              { const: 'reject', title: 'やめる' }
            ]
          }
        }
      }
    }),
  accepted: z.object({ confirm: z.literal('approve') })
};

/** 確認待ちの操作。プロセスで 1 つを共有する。 */
export class Confirmations {
  readonly #mode: ConfirmMode;
  readonly #pending = new Map<string, { digest: string; expires: number }>();

  constructor(mode: ConfirmMode) {
    this.#mode = mode;
  }

  /**
   * 取り消せない操作の前に呼ぶ。承諾が済んでいれば undefined を返す。
   * 結果を返したら、道具はそれをそのまま返す。断られたときや 2 段階のトークンのときは UnwcError を投げる。
   */
  require(request: ConfirmRequest, server: McpServer, mcp: ServerContext): InputRequiredResult | undefined {
    if (request.message.length > MAX_MESSAGE_LENGTH) {
      throw new UnwcError('VALIDATION', `確認の文が長すぎる (${request.message.length} 文字)。内容を分けて実行する。`);
    }
    if (this.#mode !== 'token' && canElicitForm(server, mcp)) {
      return this.#requireElicitation(request, digestOf('elicit', request), formFor(server, mcp), mcp);
    }
    if (this.#mode !== 'elicit') return this.#requireToken(request, digestOf('token', request));
    throw new UnwcError(
      'CONFIRMATION_REQUIRED',
      'このクライアントは確認の画面に対応していないので、実行していない。',
      '利用者が、対応するクライアントを使うか、UNWC_CONFIRM=auto に変える。'
    );
  }

  #requireElicitation(request: ConfirmRequest, digest: string, form: AnswerForm, mcp: ServerContext): InputRequiredResult | undefined {
    const responses = mcp.mcpReq.inputResponses;
    const answer = inputResponse(responses, ANSWER_KEY);
    if (answer.kind === 'missing') {
      return inputRequired({
        inputRequests: { [ANSWER_KEY]: form.request(request.message, request.label) },
        requestState: this.#issue(digest)
      });
    }
    const valid = this.#redeem(mcp.mcpReq.requestState<string>(), digest);
    if (answer.kind === 'elicit' && answer.action === 'cancel') {
      throw new UnwcError(
        'CONFIRMATION_REQUIRED',
        '利用者の答えが無かった (確認の画面が出なかった場合を含む) ので、実行していない。',
        '利用者に、確認の画面が出たかを尋ねる。出ないクライアントでは、利用者が UNWC_CONFIRM=token を設定できる。'
      );
    }
    if (acceptedContent(responses, ANSWER_KEY, form.accepted) === undefined) {
      if (answer.kind === 'elicit' && answer.action === 'accept') {
        throw new UnwcError(
          'CONFIRMATION_REQUIRED',
          '確認の画面の答えは届いたが、承諾の欄が選ばれていないので、実行していない。',
          '勝手に呼び直さず、利用者に伝えて指示を待つ。承諾の欄が画面に出ないクライアントでは、利用者が UNWC_CONFIRM=token を設定できる。'
        );
      }
      throw new UnwcError('CONFIRMATION_REQUIRED', '利用者が承諾しなかったので、実行していない。', '勝手に呼び直さず、利用者の指示を待つ。');
    }
    if (!valid) throw invalid();
    return undefined;
  }

  #requireToken(request: ConfirmRequest, digest: string): undefined {
    if (request.token === undefined) {
      const token = this.#issue(digest);
      throw new UnwcError(
        'CONFIRMATION_REQUIRED',
        `まだ実行していない。次の内容の確認が要る。\n${request.message}`,
        '利用者にこの内容を見せ、承諾を得るまで 2 回目を呼ばない。承諾を得たら、同じ引数に ' +
          `confirmation_token="${token}" を足して、10 分以内に呼ぶ。`
      );
    }
    if (!this.#redeem(request.token, digest)) throw invalid();
    return undefined;
  }

  #issue(digest: string): string {
    const now = Date.now();
    for (const [token, { expires }] of this.#pending) if (expires <= now) this.#pending.delete(token);
    const token = randomUUID();
    this.#pending.set(token, { digest, expires: now + TTL_MS });
    return token;
  }

  /** 合わなかったときも含めて、1 回で無効にする。 */
  #redeem(token: string | undefined, digest: string): boolean {
    const entry = token === undefined ? undefined : this.#pending.get(token);
    if (token === undefined || !entry) return false;
    this.#pending.delete(token);
    return entry.digest === digest && entry.expires > Date.now();
  }
}

/** 方式も入れる。確認の画面のために作った値を、confirmation_token として使わせない。 */
function digestOf(method: 'elicit' | 'token', { tool, operation }: ConfirmRequest): string {
  const text = JSON.stringify([method, tool, operation], (_key, value: unknown) => {
    // Map や File は {} になり、中身が変わっても同じ値になる。
    const prototype: unknown = typeof value === 'object' && value !== null ? Object.getPrototypeOf(value) : null;
    if (prototype !== null && prototype !== Object.prototype && !Array.isArray(value)) throw new TypeError('確認の operation には、JSON にできる値だけを入れる');
    return value;
  });
  return createHash('sha256').update(text).digest('hex');
}

function invalid(): UnwcError {
  return new UnwcError(
    'CONFIRMATION_INVALID',
    '確認の期限が切れたか、使用済みか、確認の後に内容が変わったので、実行していない。',
    'confirmation_token を付けずに呼び直し、確認を取り直す。'
  );
}

/** 要求ごとに届く、クライアントの情報。2026-07-28 より前では undefined。 */
function envelopeOf(mcp: ServerContext): Record<string, unknown> | undefined {
  // SDK 2.6.0 の型定義では envelope が空の型なので、読み替える。
  return mcp.mcpReq.envelope;
}

/**
 * 選択肢の欄は、Claude Code だけに出す。T3 Code は、Codex のすべてを許す設定では、確認を見せずに
 * 同じ approve を返す。見せたときと区別できないので、Codex などには、そのとき空で届く真偽値の欄を出す。
 */
function formFor(server: McpServer, mcp: ServerContext): AnswerForm {
  const perRequest = envelopeOf(mcp)?.[CLIENT_INFO_META_KEY] as Implementation | undefined;
  return (perRequest ?? server.server.getClientVersion())?.name === 'claude-code' ? choice : checkbox;
}

/** この要求を送ったクライアントが、フォームでの確認に対応しているか。 */
function canElicitForm(server: McpServer, mcp: ServerContext): boolean {
  const perRequest = envelopeOf(mcp)?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  // 2025-11-25 以前では、接続のときに 1 度だけ届く。
  const elicitation = (perRequest ?? server.server.getClientCapabilities())?.elicitation;
  // 空の {} は「フォームだけに対応」を表す。
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}
