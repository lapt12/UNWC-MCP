import type { AppContext } from '../context.ts';
import { UnwcError } from '../errors.ts';
import type { ActiveAttempt } from './state.ts';

const INTERVAL_MS = 60_000;
/** 応答が無いときに、道具の呼び出しを長く待たせない。 */
const TIMEOUT_MS = 20_000;
const IDLE_LIMIT_MS = 60 * 60_000;

/** 受験の道具を呼ぶたびに呼ぶ。止まっていれば、セッションを保つ通信を始める。 */
export function keepAlive(ctx: AppContext, attempt: ActiveAttempt): void {
  if (!attempt.running) return;
  attempt.running.lastUsedAt = Date.now();
  if (attempt.running.keepAliveTimer === undefined) schedule(ctx, attempt);
}

/** 前の通信が終わってから次を予約し、応答が遅いときに重ならないようにする。 */
function schedule(ctx: AppContext, attempt: ActiveAttempt): void {
  const running = attempt.running!;
  running.keepAliveTimer = setTimeout(() => {
    // 道具が画面を取っている間に割り込まないよう、同じ列に並ぶ。
    void ctx.exclusive(async () => {
      running.keepAliveTimer = undefined;
      const idle = Date.now() - running.lastUsedAt >= IDLE_LIMIT_MS;
      if (ctx.activeAttempt !== attempt || idle) return;
      if (await update(ctx, attempt)) schedule(ctx, attempt);
    });
  }, INTERVAL_MS);
  running.keepAliveTimer.unref();
}

/** 続けてよければ true。受験のセッションが失われていたら、次の送信を止める印を付ける。 */
async function update(ctx: AppContext, attempt: ActiveAttempt): Promise<boolean> {
  const running = attempt.running!;
  if (!ctx.attempt.loggedIn) return false;
  try {
    const answer = await ctx.attempt.postJson(
      '/webclass/lm.php/api/update',
      new URLSearchParams({ contents_id: running.screen?.answer.contentsId ?? attempt.contentsId, client_time: new Date().toUTCString() }),
      { timeoutMs: TIMEOUT_MS }
    );
    const { status, message } = (answer ?? {}) as { status?: unknown; message?: unknown };
    if (status === 'OK' || !String(message).includes('SessionLost')) return true;
  } catch (error) {
    // 通信の失敗は、次の回でまた試す。
    if (!(error instanceof UnwcError && error.code === 'SESSION_EXPIRED')) return true;
  }
  running.reload ??= { url: running.screen?.answer.url ?? null };
  return false;
}
