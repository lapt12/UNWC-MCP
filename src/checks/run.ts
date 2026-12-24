import type { AppContext } from '../context.ts';
import { UnwcError } from '../errors.ts';

/** 前の確認で分かったことを、後の確認に渡す。 */
export interface CheckState {
  courseIds: string[];
}

/** 本物の WebClass で、読み取りだけを試す。書き込みと、受験が始まるおそれのある操作を入れない。 */
export interface Check {
  name: string;
  /** 件数など、個人の情報と授業名を含まない文を返す。 */
  run(ctx: AppContext, state: CheckState): Promise<string>;
}

/** 順に試し、1 つが失敗しても続ける。全部できたら true。 */
export async function runChecks(checks: readonly Check[], ctx: AppContext, print: (line: string) => void): Promise<boolean> {
  const state: CheckState = { courseIds: [] };
  let succeeded = true;
  for (const check of checks) {
    try {
      print(`OK    ${check.name}: ${await check.run(ctx, state)}`);
    } catch (error) {
      succeeded = false;
      print(`失敗  ${check.name}: ${describe(error)}`);
      // ログインできなければ、残りも全部同じ理由で失敗する。
      if (error instanceof UnwcError && (error.code === 'NO_CREDENTIALS' || error.code === 'AUTH_FAILED')) break;
    }
  }
  return succeeded;
}

function describe(error: unknown): string {
  // 予期しない例外の文には、画面の文字が混ざるおそれがある。
  return error instanceof UnwcError ? `[${error.code}] ${error.message}` : `予期しない誤り (${error instanceof Error ? error.name : typeof error})`;
}
