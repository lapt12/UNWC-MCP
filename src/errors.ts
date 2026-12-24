/**
 * このサーバーが名乗る名前。package.json の name とコマンドの名前にそろえる。
 * config.ts からも使えるよう、何も import しないこのファイルに置く。
 */
export const APP_NAME = 'unwc-mcp';

export type UnwcErrorCode =
  | 'NO_CREDENTIALS'
  | 'AUTH_FAILED'
  | 'SESSION_EXPIRED'
  | 'HTTP_ERROR'
  | 'BLOCKED_URL'
  | 'NOT_FOUND'
  | 'NOT_AVAILABLE'
  | 'LAYOUT_CHANGED'
  | 'UNSUPPORTED_PAGE'
  | 'VALIDATION'
  | 'ATTEMPT_ACTIVE'
  | 'NO_ATTEMPT'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_INVALID'
  | 'OPERATION_UNCERTAIN';

/** 利用者とモデルに見せる誤り。文にパスワード、Cookie、acs_ を入れない。 */
export class UnwcError extends Error {
  readonly code: UnwcErrorCode;
  /** 次にすること。 */
  readonly next: string | undefined;

  constructor(code: UnwcErrorCode, message: string, next?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnwcError';
    this.code = code;
    this.next = next;
  }
}

export function layoutChanged(what: string): UnwcError {
  return new UnwcError(
    'LAYOUT_CHANGED',
    `画面から${what}を読み取れなかった。`,
    'サイトの画面が変わったおそれがある。ブラウザーで確かめる。UNWC_DEBUG_DIR を設定すると、応答の HTML を保存できる。'
  );
}
