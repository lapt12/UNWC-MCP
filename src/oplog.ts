import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { UnwcError } from './errors.ts';
import type { UnwcErrorCode } from './errors.ts';

export type OperationResult = 'pending' | 'done' | 'failed' | 'uncertain';

export interface Operation {
  /** 道具の名前。 */
  operation: string;
  courseId?: string;
  courseName?: string;
  contentsId?: string;
  contentsName?: string;
  files?: readonly { name: string; sha256: string }[];
}

/** 届いていない、または断られたと言える誤り。ほか (応答を読めないなど) は、届いたおそれがある。 */
const NOT_SENT: ReadonlySet<UnwcErrorCode> = new Set<UnwcErrorCode>([
  'NO_CREDENTIALS',
  'AUTH_FAILED',
  'SESSION_EXPIRED',
  'HTTP_ERROR',
  'BLOCKED_URL',
  'NOT_FOUND',
  'NOT_AVAILABLE',
  'VALIDATION'
]);

export const isNotSent = (error: unknown): boolean => error instanceof UnwcError && NOT_SENT.has(error.code);

/** 外への書き込みの記録。回答の中身は書かない。 */
export class OperationLog {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  async append(operation: Operation, result: OperationResult): Promise<void> {
    const { operation: name, courseId, courseName, contentsId, contentsName, files } = operation;
    const line = JSON.stringify({ time: new Date().toISOString(), operation: name, courseId, courseName, contentsId, contentsName, files, result });
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await appendFile(join(this.#directory, 'operations.jsonl'), `${line}\n`, { mode: 0o600 });
  }

  /**
   * send の前後に記録を残す。前の記録に失敗したら送らない。
   * 結果を正しく分けられるよう、send には POST を 1 つと、その応答の確認だけを入れる。
   */
  async record<T>(operation: Operation, send: () => Promise<T>): Promise<T> {
    await this.append(operation, 'pending').catch((error: unknown) => {
      throw new UnwcError('NOT_AVAILABLE', '操作の記録を書けないので、送っていない。', '利用者が、UNWC_STATE_DIR のフォルダーに書けるかを確かめる。', { cause: error });
    });
    try {
      const value = await send();
      await this.#appendAfter(operation, 'done');
      return value;
    } catch (error) {
      await this.#appendAfter(operation, isNotSent(error) ? 'failed' : 'uncertain');
      throw error;
    }
  }

  // 送信は済んでいるので、記録の失敗で結果を隠さない。
  async #appendAfter(operation: Operation, result: OperationResult): Promise<void> {
    await this.append(operation, result).catch(() => console.error(`unwc-mcp: 操作の記録に失敗した (${operation.operation}: ${result})`));
  }
}
