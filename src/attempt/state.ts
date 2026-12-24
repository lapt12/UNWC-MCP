import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AppContext } from '../context.ts';
import { oneLine } from '../html/dom.ts';
import { allContents, toJapanIso } from '../webclass/contents.ts';
import type { CoursePage } from '../webclass/contents.ts';
import type { AttemptCommand } from './flow.ts';
import type { AnswerInput, AnswerPage, AttemptScreen, FinishConfirmation } from './types.ts';

/** 受験中の教材。ctx.activeAttempt に置く。null でない間、ほかの道具は断られる。 */
export interface ActiveAttempt {
  courseId: string;
  contentsId: string;
  contentsName: string;
  /** 教材一覧にある、ほかの教材の ID。開いた画面の ID が一覧と違うときの照合に使う。 */
  otherIds?: readonly string[];
  /** 受験の道具で進めている受験の状態。webclass_submit_report が置いたものには無い。 */
  running?: RunningAttempt;
}

/** 送ったが、戻った画面をまだ読めていない操作。読み直した画面と比べる。 */
export interface SentCommand {
  command: AttemptCommand;
  /** 送った時刻 (ミリ秒)。回答の履歴に、この後の採点があるかを見るのに使う。 */
  at: number;
  /** 送ったときの画面。 */
  page: AnswerPage;
  answers: readonly AnswerInput[];
}

export interface RunningAttempt {
  /** 受験ごとの乱数と、送った回数。確認の後に何かを送ったら、その承諾を無効にする。 */
  id: string;
  sends: number;
  /** 開始を送ったが設問を読めていないときは null。 */
  screen: AttemptScreen | null;
  /** screen を読んだ時刻。残り時間の計算に使う。 */
  screenAt: number;
  /** null でない間は、次の送信を受け付けない。url を GET して読み直す。url が null なら読み直す手段が無い。 */
  reload: { url: string | null } | null;
  sent: SentCommand | null;
  /** 採点・終了か中断を送り、その後に設問の画面が出ていない。授業のページへ移されただけのとき、終わったとみなすかを決める。 */
  ending: boolean;
  /** 終了を送った後に出た、まだ答えていない確認の画面。読み直すと消える。 */
  confirming: FinishConfirmation | null;
  /** 保存できたとみなした回答 (根拠は flow.ts の checkSaved)。「ページ 1 の問題 2」の形。 */
  saved: Set<string>;
  /** 開始の結果と、何も送らないうちの読み直しに添える案内。最後の 1 回で開いたレポートにだけある。 */
  guide?: string;
  lastUsedAt: number;
  keepAliveTimer: NodeJS.Timeout | undefined;
}

export function newRunningAttempt(): RunningAttempt {
  return {
    id: randomUUID(),
    sends: 0,
    screen: null,
    screenAt: 0,
    reload: null,
    sent: null,
    ending: false,
    confirming: null,
    saved: new Set(),
    lastUsedAt: Date.now(),
    keepAliveTimer: undefined
  };
}

export const otherIdsOf = (page: CoursePage, contentsId: string): string[] =>
  allContents(page)
    .map(({ id }) => id)
    .filter(id => id !== contentsId);

/** 受験中の印を外し、受験のセッションを手放す。ctx.activeAttempt を直に null にすると、切れたセッションが残る。 */
export function closeAttempt(ctx: AppContext): void {
  ctx.activeAttempt = null;
  ctx.attempt.releaseSession();
}

/** 教材を開いた後 (失敗したときも) に呼ぶ。開く前に覚えた授業ページのままだと、増えた利用回数が古いまま返る。 */
export function forgetCourse(ctx: AppContext, courseId: string): void {
  ctx.coursePages.forget(courseId);
}

/** 前のプロセスが始め、終わったことを残さなかった受験。 */
export interface LeftAttempt extends Pick<ActiveAttempt, 'courseId' | 'contentsId' | 'contentsName'> {
  startedAt: string;
}

const fileOf = (directory: string): string => join(directory, 'attempt.json');

/** ctx.activeAttempt が変わるたびに呼ばれる。プロセスが突然終わっても残るよう、すぐに書く。書けなくても、受験は止めない。 */
export function saveOpenAttempt(directory: string, attempt: ActiveAttempt | LeftAttempt | null): void {
  try {
    if (!attempt) {
      rmSync(fileOf(directory), { force: true });
      return;
    }
    const { courseId, contentsId, contentsName } = attempt;
    const startedAt = 'startedAt' in attempt ? attempt.startedAt : toJapanIso(new Date());
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(fileOf(directory), JSON.stringify({ courseId, contentsId, contentsName, startedAt }), { mode: 0o600 });
  } catch {
    console.error('unwc-mcp: 受験中の印を残せなかった');
  }
}

export function readLeftAttempt(directory: string): LeftAttempt | null {
  try {
    const left = JSON.parse(readFileSync(fileOf(directory), 'utf8')) as LeftAttempt;
    const isWhole = [left.courseId, left.contentsId, left.contentsName, left.startedAt].every(value => typeof value === 'string');
    return isWhole ? { ...left, contentsName: oneLine(left.contentsName) } : null;
  } catch {
    return null;
  }
}

/** 残っている受験の知らせ。無ければ空。同じ状態のフォルダーを使う、別のプロセスの受験のこともある。 */
export function leftNote({ leftAttempt }: AppContext): string {
  if (!leftAttempt) return '';
  return (
    `前に始めた「${leftAttempt.contentsName}」の受験 (${leftAttempt.startedAt}) が、終わった記録の無いままサーバーが起動し直されたので、開いたままのおそれがある。` +
    '制限時間があれば進み続ける。ここからは続けられないので、利用者がブラウザーで今の状態を確かめる。'
  );
}

/** 同じ教材を開き直したか、利用者がその状態を確かめたら呼ぶ。「ここからは続けられない」と伝え続けない。 */
export function forgetLeft(ctx: AppContext, contentsId: string): void {
  if (ctx.leftAttempt?.contentsId === contentsId) ctx.leftAttempt = null;
}

/** 利用者が確かめた後に、知らせを消す。 */
export function dismissLeft(ctx: AppContext): void {
  ctx.leftAttempt = null;
  saveOpenAttempt(ctx.config.stateDir, null);
}
