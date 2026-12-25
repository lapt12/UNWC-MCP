import { createHash } from 'node:crypto';
import { extname } from 'node:path';

import type { AppContext } from '../context.ts';
import { UnwcError } from '../errors.ts';
import type { UnwcErrorCode } from '../errors.ts';
import { oneLine, withDocument } from '../html/dom.ts';
import { collectForm } from '../html/form.ts';
import type { WebClassClient } from '../http/client.ts';
import type { Operation } from '../oplog.ts';
import { readUploadFile } from '../webclass/attachments.ts';
import type { UploadFile } from '../webclass/attachments.ts';
import { sameName } from '../webclass/contents.ts';
import { fetchSubmissions } from '../webclass/submissions.ts';
import type { Submission } from '../webclass/submissions.ts';
import { validateAnswers } from './answers.ts';
import { hasNews, unansweredOf } from './finish.ts';
import { checkSaved, confirmFinish, isSameContent, openAttempt, readOutcome, sendCommand, UnreadScreenError } from './flow.ts';
import type { AttemptCommand } from './flow.ts';
import { keepAlive } from './keepalive.ts';
import { FILE_TYPES } from './page.ts';
import { closeAttempt, forgetCourse, forgetLeft, newRunningAttempt } from './state.ts';
import type { AnswerField, AnswerInput, AttemptOutcome, AttemptScreen, FinishConfirmation, ReportField } from './types.ts';

const MIN_OFFICE_BYTES = 1000;

const OFFICE = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);

const MEDIA_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

export type ReportFile = UploadFile;

/** 提出するファイルを読み、教材を開かなくても分かる誤りを断る。欄ごとの形式と大きさの制限は、教材を開くまで分からない。 */
export async function readReportFile(path: string): Promise<ReportFile> {
  const file = await readUploadFile(path, name => MEDIA_TYPES[extensionOf(name)] ?? 'application/octet-stream');
  if (OFFICE.has(extensionOf(file.name)) && file.size < MIN_OFFICE_BYTES) {
    throw invalid(`${file.name} は ${file.size} バイトしかなく、中身の無い Office のファイルとみなされる。`, '中身のあるファイルかを確かめる。');
  }
  return file;
}

async function hashOf(file: Blob): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of file.stream()) hash.update(chunk);
  return hash.digest('hex');
}

function extensionOf(name: string): string {
  return extname(name).slice(1).toLowerCase();
}

export interface ReportItem {
  /** ファイルでは、省かれていれば undefined。教材を開いて、欄が 1 つなら決まる。 */
  questionNo: number | undefined;
  content: { type: 'file'; file: ReportFile } | { type: 'text'; text: string };
}

/** 教材を開いて初めて分かったこと。利用者がこれを承諾するまで送らない。 */
export interface ReportFinding {
  key: string;
  text: string;
}

export interface ReportPlan {
  courseId: string;
  contentsId: string;
  contentsName: string;
  /** 教材一覧の期限。無ければ null。 */
  end: string | null;
  otherIds: readonly string[];
  password?: string | undefined;
  items: readonly ReportItem[];
  /** 送る前のマイレポートの、この教材の行。 */
  before: readonly Submission[];
  /** 利用者がすでに承諾した ReportFinding の key。 */
  acknowledged: ReadonlySet<string>;
  /** 呼び出しが取り消されていたら投げる。教材を開いた後は、送るたびに直前で呼ぶ。 */
  assertWanted: () => void;
}

export type ReportOutcome =
  /** 教材は開いたまま ctx.activeAttempt に残す。progress は、途中まで送っていたときの状態で、何も送っていなければ空。 */
  | { type: 'unconfirmed'; findings: ReportFinding[]; progress: string }
  | {
      type: 'submitted';
      items: { questionNo: number; content: ReportItem['content']; verified: boolean }[];
      /** 送った後のマイレポートの、この教材の行。読めなければ null。 */
      after: Submission[] | null;
      /** 終わったことを示す画面が出たか。false なら、授業のページへ移されただけである。 */
      isFinishProven: boolean;
      notices: string[];
    };

export const overwriteKey = (questionNo: number): string => `overwrite:${questionNo}`;
export const missingKey = (questionNo: number): string => `missing:${questionNo}`;

/** 時間切れで断る。続け方は案内しない。 */
class LateError extends UnwcError {}

/**
 * 締切か制限時間を過ぎていたら断る。送ると、届いたか分からなくなる。
 * 一覧の期限と画面の締切が食い違えば、延長かもしれないので断らず、確認の文に入れる知らせを返す。
 */
export function assertInTime({ contentsName, end }: Pick<ReportPlan, 'contentsName' | 'end'>, { answer }: AttemptScreen, screenAt: number): string | undefined {
  const isOver = (seconds: number | null) => seconds !== null && seconds * 1000 <= Date.now() - screenAt;
  const isListedOver = end !== null && Date.parse(end) < Date.now();
  const isShownOver = isOver(answer.deadlineRemainingSeconds);
  const isLate = isListedOver && (isShownOver || answer.deadlineRemainingSeconds === null);
  if (isLate || isOver(answer.remainingSeconds)) {
    throw new LateError(
      'NOT_AVAILABLE',
      `「${contentsName}」は${isLate ? `期限を過ぎている (${end})` : '制限時間が切れている'}ので、この呼び出しでは何も送っていない。教材は開いたままで、終了していないおそれがある。`,
      '利用者がブラウザーで状態を確かめる。その後、webclass_suspend_attempt に discard: true を渡すと、ほかの道具が使えるようになる。'
    );
  }
  if (isListedOver === isShownOver) return undefined;
  const [over, open] = isListedOver ? ['教材一覧の期限', '開いた画面の締切'] : ['開いた画面の締切', '教材一覧の期限'];
  return `${over}は過ぎているが、${open}は過ぎていない。延長でなければ、受け取られないおそれがある。`;
}

/** マイレポートの、この教材の行。 */
export async function fetchContentSubmissions(client: WebClassClient, target: Pick<ReportPlan, 'courseId' | 'contentsId' | 'contentsName'>) {
  const all = await fetchSubmissions(client, target.courseId);
  return all.filter(({ contentsId, title }) => (contentsId === null ? sameName(title, target.contentsName) : contentsId === target.contentsId));
}

/** pending = 送っていない、refused = 届いていないか断られた、unknown = 送ったが結果が分からない。 */
type Status = 'pending' | 'refused' | 'unknown' | 'sent';

interface Entry {
  questionNo: number;
  content: ReportItem['content'];
  status: Status;
}

/** 送ったが、戻った画面では受け取られたと言えないとき。マイレポートで確かめられれば続ける。 */
class Unconfirmed extends UnwcError {
  readonly outcome: AttemptOutcome;

  constructor(message: string, outcome: AttemptOutcome) {
    super('OPERATION_UNCERTAIN', message);
    this.outcome = outcome;
  }
}

/** 指定と別の教材の画面が出た。承諾を取っていない教材なので、続けられるものとして残さない。 */
class OtherContentError extends UnwcError {}

function assertSameContent(plan: ReportPlan, outcome: AttemptOutcome, sent: '開始' | '送信'): void {
  if (outcome.type !== 'screen' || isSameContent(outcome.screen.answer, plan)) return;
  const { contentsName } = outcome.screen.answer;
  throw new OtherContentError(
    'OPERATION_UNCERTAIN',
    `${sent}の後に、指定した「${oneLine(plan.contentsName)}」とは別の教材${contentsName === null ? '' : `「${oneLine(contentsName)}」`}の画面が出たので、止めた。` +
      '別の教材は終了していない。開いたままで、利用回数を使ったおそれがある。受験中としては扱わないので、受験の道具では続けられない。',
    '続けて試さない。利用者に伝え、ブラウザーで両方の教材の状態を確かめて、提出もブラウザーで行ってもらう。'
  );
}

/** 届いていない、または断られたと言えるか。送った後の誤りは、client.ts と flow.ts が、必ず OPERATION_UNCERTAIN にする。 */
const isNotSent = (error: unknown): boolean => error instanceof UnwcError && error.code !== 'OPERATION_UNCERTAIN';

/** 今の画面。送るたびに入れ替わる。 */
interface Session {
  /** 教材を開く前と、終わった後は undefined。 */
  screen: AttemptScreen | undefined;
  screenAt: number;
  /** 続ける前に、画面を読み直す必要がある。教材を開いた後で screen も無ければ、授業のページへ移されただけで、読み直す手段が無い。 */
  stale: boolean;
  /** 終了を送り、その後に回答の画面が出ていない。 */
  ending: boolean;
  /** 終了を送った後に出た、まだ答えていない確認の画面。 */
  confirming: FinishConfirmation | undefined;
}

function observe(session: Session, outcome: AttemptOutcome): void {
  session.confirming = outcome.type === 'stopped' ? outcome.confirmation : undefined;
  if (outcome.type === 'screen') session.ending = false;
  if (outcome.type === 'stopped') session.stale = true;
  else Object.assign(session, { screen: outcome.type === 'screen' ? outcome.screen : undefined, screenAt: Date.now(), stale: outcome.type === 'closed' && outcome.isUnproven === true });
}

/**
 * 教材を開き、提出し、終了し、マイレポートで照合する。取り消せないので、確認の後にだけ呼ぶ。
 * どの要求も送り直さない。途中で止まったら、何が届いて何が届いていないかを誤りの文に入れ、
 * 開いたままの教材を ctx.activeAttempt に残す。同じ教材が残っていれば、開き直さずに続ける。
 */
export async function submitReport(ctx: AppContext, plan: ReportPlan): Promise<ReportOutcome> {
  let entries: Entry[] = [];
  const running = ctx.activeAttempt?.running;
  const session: Session = { screen: running?.screen ?? undefined, screenAt: running?.screenAt ?? 0, stale: false, ending: false, confirming: undefined };
  let result: SendResult;
  try {
    if (!session.screen) {
      const target = { courseId: plan.courseId, contentsId: plan.contentsId, name: plan.contentsName };
      const operation = { operation: 'webclass_submit_report/open', contentsId: plan.contentsId, contentsName: plan.contentsName };
      await ctx.operations.record(operation, async () => {
        const opened = await openAttempt(ctx, target, plan.password, () => {
          plan.assertWanted();
          // 提出の途中でプロセスが終わっても、開いたままと分かるよう、開く直前に残す。
          const { courseId, contentsId, contentsName, otherIds } = plan;
          ctx.activeAttempt = { courseId, contentsId, contentsName, otherIds, running: newRunningAttempt() };
        }).finally(() => forgetCourse(ctx, plan.courseId));
        observe(session, opened);
        // 始まったかもしれない。忘れると、もう一度開いて、利用回数をまた使う。
        if (opened.type === 'closed' && opened.isUnproven) throw new UnwcError('OPERATION_UNCERTAIN', withNotices('開始を送ったが、回答の画面が出なかった', opened), '繰り返さない。ブラウザーで教材の状態を確かめる。');
        if (opened.type !== 'screen') throw unexpected('回答の画面が出なかった', opened);
        assertSameContent(plan, opened, '開始');
      });
      forgetLeft(ctx, plan.contentsId);
    }
    assertInTime(plan, session.screen!, session.screenAt);
    entries = resolveQuestions(plan.items, session.screen!);
    result = await sendAll(ctx, plan, entries, session);
  } catch (error) {
    hold(ctx, session, entries, error);
    throw await explain(ctx, plan, entries, error, session.stale);
  }
  if (result.type === 'unconfirmed') {
    hold(ctx, session, entries);
    return { ...result, progress: isTouched(entries) ? await describeProgress(ctx, plan, entries) : '' };
  }
  closeAttempt(ctx);
  // 送信は済んでいるので、照合の失敗を提出の失敗にしない。
  const after = await fetchContentSubmissions(ctx.info, plan).catch(() => null);
  return {
    type: 'submitted',
    items: entries.map(({ questionNo, content }) => ({
      questionNo,
      content,
      verified: after !== null && isListed(questionNo, content, after, plan.before)
    })),
    after,
    isFinishProven: result.isProven,
    notices: result.notices
  };
}

/** これらの誤りの後は、手元の画面をそのまま使える。ほかは、読み直すまで送らせない。 */
const SCREEN_KEPT: ReadonlySet<UnwcErrorCode> = new Set<UnwcErrorCode>(['VALIDATION', 'NOT_AVAILABLE', 'UNSUPPORTED_PAGE']);

/** 開いたままの教材を忘れないよう、受験の道具に渡す。終わっているか、開けていなければ、何も残さない。 */
function hold(ctx: AppContext, { screen, screenAt, stale, ending, confirming }: Session, entries: readonly Entry[], error?: unknown): void {
  // 「開始」が届いたか分からないとき (entries はまだ空) と、送った後に授業のページへ移されただけのときは、
  // 読み直す URL が無くても、開いたものとして残す。続けて開くと、利用回数をまた使う。
  const isUnclear = entries.length === 0 ? error instanceof UnwcError && error.code === 'OPERATION_UNCERTAIN' : !screen && stale;
  const unread = error instanceof UnreadScreenError ? error.url : isUnclear ? null : undefined;
  const attempt = ctx.activeAttempt;
  // attempt が無ければ、「開始」を送る前に止まっている。
  if (!attempt || error instanceof OtherContentError || (!screen && unread === undefined)) {
    closeAttempt(ctx);
    return;
  }
  const running = (attempt.running ??= newRunningAttempt());
  const usable = error === undefined || error instanceof Unconfirmed || (error instanceof UnwcError && SCREEN_KEPT.has(error.code));
  running.screen = screen ?? null;
  running.screenAt = screenAt;
  running.confirming = confirming ?? null;
  running.ending = ending;
  running.reload = usable && !stale ? null : { url: unread ?? screen?.answer.url ?? null };
  keepAlive(ctx, attempt);
}

type SendResult = { type: 'unconfirmed'; findings: ReportFinding[] } | { type: 'finished'; isProven: boolean; notices: string[] };

async function sendAll(ctx: AppContext, plan: ReportPlan, entries: Entry[], session: Session): Promise<SendResult> {
  const { attempt, operations } = ctx;
  const operation = (step: string, file?: ReportFile): Operation => ({
    operation: step === '' ? 'webclass_submit_report' : `webclass_submit_report/${step}`,
    contentsId: plan.contentsId,
    contentsName: plan.contentsName,
    ...(file && { files: [{ name: file.name, sha256: file.sha256 }] })
  });

  /** 送り、結果を entries と session に残す。戻った画面で確かめられなければ、マイレポートで確かめる。 */
  const deliver = async (sent: readonly Entry[], send: () => Promise<AttemptOutcome>, isFinish = false): Promise<AttemptOutcome> => {
    const mark = (status: Status) => sent.forEach(entry => (entry.status = status));
    plan.assertWanted();
    // 前に出した webclass_finish_attempt の承諾は、送る前の画面を見たものなので、無効にする。
    ctx.activeAttempt!.running!.sends++;
    const wasEnding = session.ending;
    session.ending = isFinish;
    try {
      const outcome = await send();
      assertSameContent(plan, outcome, '送信');
      mark('sent');
      observe(session, outcome);
      return outcome;
    } catch (error) {
      mark(isNotSent(error) ? 'refused' : 'unknown');
      // 確認の画面の先だけが断られたときは、前の終了は届いている。
      if (isNotSent(error)) session.ending = wasEnding;
      if (!(error instanceof Unconfirmed)) throw error;
      assertSameContent(plan, error.outcome, '送信');
      observe(session, error.outcome);
      if (sent.length === 0 || error.outcome.type === 'stopped') throw error;
      // 戻った画面の欄に文が無いまま続けると、次の送信で、届いた文を空で上書きする。
      if (error.outcome.type === 'screen' && sent.some(({ content }) => content.type === 'text')) throw error;
      const after = await fetchContentSubmissions(ctx.info, plan).catch(() => []);
      if (!sent.every(({ questionNo, content }) => isListed(questionNo, content, after, plan.before))) throw error;
      mark('sent');
      return error.outcome;
    }
  };
  /** 終了や移動のほかに、texts の文も同じ送信で保存する。 */
  const command = (screen: AttemptScreen, step: string, value: AttemptCommand, texts: readonly Entry[] = []) =>
    deliver(texts, () => recorded(step, value.type === 'finish', () => sendTexts(attempt, screen, value, texts)), value.type === 'finish');
  const recorded = async (step: string, isFinish: boolean, send: () => Promise<AttemptOutcome>): Promise<AttemptOutcome> => {
    const result: { outcome?: AttemptOutcome } = {};
    try {
      await operations.record(operation(step), async () => {
        result.outcome = await send();
        // 終わらずに画面が残ったときを、done と記録しない。
        if (isFinish && result.outcome.type !== 'closed') throw new UnwcError('NOT_AVAILABLE', '終了していない');
        if (result.outcome.type === 'closed' && result.outcome.isUnproven) throw new UnwcError('OPERATION_UNCERTAIN', '終わったかを確かめられない');
      });
    } catch (error) {
      if (!result.outcome) throw error;
    }
    return result.outcome!;
  };

  for (let moves = 0; ; moves++) {
    const findings = inspect(session.screen!, entries, moves === 0).filter(({ key }) => !plan.acknowledged.has(key));
    if (findings.length > 0) return { type: 'unconfirmed', findings };

    const here = entries.filter(({ questionNo, status }) => status === 'pending' && fieldOf(session.screen!, questionNo));
    // ファイルを送ると画面の全項目が届くので、文を先に保存する。
    const texts = here.filter(({ content }) => content.type === 'text');
    if (texts.length > 0 && canSave(session.screen!)) {
      const outcome = await command(session.screen!, 'text', { type: 'save' }, texts);
      if (outcome.type !== 'screen') throw unexpected('文章を保存した後に、回答の画面へ戻らなかった', outcome);
    }
    for (const entry of here.filter(({ content }) => content.type === 'file')) {
      const outcome = await deliver([entry], () => sendFile(ctx, session.screen!, entry, file => operation('', file)));
      if (outcome.type === 'closed' && entries.every(({ status }) => status === 'sent')) return finishedBy(outcome);
      if (outcome.type !== 'screen') throw unexpected('ファイルを送った後に、回答の画面へ戻らなかった', outcome);
    }

    const screen = session.screen!;
    // 保存のボタンが無い画面の文は、次の操作と一緒に送る。
    const carried = texts.filter(({ status }) => status === 'pending');
    const remaining = entries.filter(entry => entry.status === 'pending' && !carried.includes(entry)).map(({ questionNo }) => questionNo);
    if (remaining.length === 0 && screen.answer.canFinish && screen.navigation.canFinish) {
      let finished = await command(screen, 'finish', { type: 'finish' }, carried);
      const shown = finished.type === 'stopped' ? finished.confirmation : undefined;
      if (shown && !hasNews(shown, unansweredOf(screen.answer, carried.map(({ questionNo }) => questionNo)))) {
        // 利用者がもう承諾したことしか書かれていないので、続けて終える。結果が分からなければ、もう 1 回は送らせない。
        finished = await deliver([], () => {
          session.confirming = undefined;
          return recorded('finish', true, () => confirmFinish(attempt, shown));
        }, true);
      }
      if (finished.type !== 'closed') throw notFinished(noticesOf(finished).join(' ') || '終了の後の画面にならなかった');
      return finishedBy(finished);
    }
    const move = remaining.length > 0 ? moveToward(screen, Math.min(...remaining)) : moveNext(screen);
    if (!move || moves > (screen.answer.totalPages ?? 1) * 2) {
      throw remaining.length > 0
        ? new UnwcError('UNSUPPORTED_PAGE', `問 ${remaining.join('、')} のページへ移れないので、残りを送らずに止めた。`)
        : notFinished('画面に「終了」が無い (全部の問に答えるまで終了できない教材のことがある)');
    }
    const moved = await command(screen, 'move', move, carried);
    if (moved.type !== 'screen' || moved.screen.answer.page === screen.answer.page) {
      throw unexpected('次のページへ移れなかった', moved);
    }
  }
}

function finishedBy(outcome: Extract<AttemptOutcome, { type: 'closed' }>): SendResult {
  return { type: 'finished', isProven: !outcome.isUnproven, notices: noticesOf(outcome) };
}

/** 移らずに保存できるか。flow.ts の save が送れる条件と同じ。 */
function canSave({ html, navigation }: AttemptScreen): boolean {
  return navigation.jumpTo.length > 0 || /\bname=["']?saveanswer\b/.test(html);
}

/** 送る先の問を決める。最初の画面で分かる誤りは、何も送らないうちに断る。 */
function resolveQuestions(items: readonly ReportItem[], { answer }: AttemptScreen): Entry[] {
  const multiPage = answer.layout === 'single' && (answer.totalPages ?? 1) > 1;
  const entries = items.map(({ questionNo, content }): Entry => {
    if (questionNo !== undefined) return { questionNo, content, status: 'pending' };
    const reports = answer.fields.filter(({ report }) => report !== null).map(field => field.questionNo);
    if (reports.length === 1 && !multiPage) return { questionNo: reports[0]!, content, status: 'pending' };
    if (multiPage) {
      throw invalid(
        `この教材は ${answer.totalPages} ページあり、どの問に出すファイルか決められない。`,
        'webclass_get_attempt で読めるのは、今のページの問だけである。ほかのページの問は道具では読めないので、どの問に出すかを利用者にブラウザーで確かめてもらい、files に question_no を付けて呼び直す。推測で決めない。'
      );
    }
    if (reports.length === 0) throw invalid('この教材には、ファイルを出せる問が無い。', 'webclass_get_attempt で問の形を確かめる。');
    throw invalid(
      `ファイルを出せる問が ${reports.length} 個ある (問 ${reports.join('、')})。`,
      'webclass_get_attempt で各問の文を読み、どの問に出すかを利用者に確かめてから、files に question_no を付けて呼び直す。推測で決めない。'
    );
  });
  if (new Set(entries.map(({ questionNo }) => questionNo)).size !== entries.length) throw invalid('同じ問に 2 つ以上を出そうとしている。');
  // 1 ページ 1 問の画面では、問の番号とページの番号が同じ (見た実物はすべてそうだった)。
  const missing = entries.filter(({ questionNo }) => (multiPage ? questionNo > answer.totalPages! : !fieldOf({ answer }, questionNo)));
  if (missing.length > 0) throw invalid(`問 ${missing.map(({ questionNo }) => questionNo).join('、')} が、この教材に無い。`);
  return entries;
}

function fieldOf({ answer }: Pick<AttemptScreen, 'answer'>, questionNo: number): AnswerField | undefined {
  return answer.fields.find(field => field.questionNo === questionNo);
}

/** まだ保存も提出もされていない欄か。 */
export function isEmptyField({ report, saved }: AnswerField): boolean {
  if (report) return report.submitted === null;
  return saved === null || saved.length === 0 || (Array.isArray(saved) && saved.every(value => value === null || value === ''));
}

/** このページで送ってよいかを確かめる。送れなければ投げ、利用者がまだ知らないことは返す。 */
function inspect({ answer }: AttemptScreen, entries: readonly Entry[], isFirst: boolean): ReportFinding[] {
  const findings: ReportFinding[] = [];
  const add = (key: string, text: string) => findings.push({ key, text });
  const texts: AnswerInput[] = [];

  for (const field of answer.fields) {
    const { questionNo, kind, report } = field;
    if (kind === 'unsupported') {
      throw new UnwcError('UNSUPPORTED_PAGE', `問 ${questionNo} が、対応していない形 (${field.note ?? field.style}) なので、送らずに止めた。`, 'ブラウザーで提出する。');
    }
    const entry = entries.find(candidate => candidate.questionNo === questionNo);
    const isEmpty = isEmptyField(field);
    if (!entry) {
      if (isEmpty) add(missingKey(questionNo), `問 ${questionNo} が空のまま終了する。`);
      continue;
    }
    if (entry.status !== 'pending') continue;
    if (entry.content.type === 'file') {
      if (!report) throw invalid(`問 ${questionNo} は、ファイルを出す問でない。`);
      assertAccepted(report, entry.content.file, questionNo);
    } else {
      if (kind !== 'text') throw invalid(`問 ${questionNo} は、文章で答える問でない。`);
      texts.push({ questionNo, value: entry.content.text });
    }
    if (!isEmpty) {
      const name = report?.submitted ? ` (${report.submitted})` : '';
      add(overwriteKey(questionNo), `問 ${questionNo} には提出済みか保存済みの回答${name}があり、上書きすると元に戻せない。`);
    }
  }
  if (texts.length > 0) validateAnswers(answer, texts);

  if (isFirst && answer.layout === 'single') {
    for (const { page, answered } of answer.pages) {
      if (page === answer.page || answered === true || entries.some(({ questionNo }) => questionNo === page)) continue;
      add(missingKey(page), answered === false ? `問 ${page} が空のまま終了する。` : `問 ${page} が空かどうか分からないまま終了する。`);
    }
  }
  return findings;
}

function assertAccepted({ acceptedTypes, maxBytes }: ReportField, { name, size }: ReportFile, questionNo: number): void {
  const names = Object.keys(FILE_TYPES);
  const type = names.find(key => FILE_TYPES[key]!.includes(extensionOf(name)));
  const accepted = acceptedTypes.map(value => value.trim().toLowerCase()).filter(value => value !== '');
  if (accepted.length > 0 && (type === undefined || !accepted.includes(type.toLowerCase()))) {
    if (!accepted.every(value => names.some(key => key.toLowerCase() === value))) {
      throw invalid(
        `問 ${questionNo} の形式の制限を読み取れないので、${name} を提出できない。画面の文は「${acceptedTypes.join('、')}」。`,
        '利用者がブラウザーで確かめて提出する。'
      );
    }
    throw invalid(`問 ${questionNo} が受け付ける形式は ${acceptedTypes.join('、')} なので、${name} は提出できない。`, '形式を変えたファイルを用意する。');
  }
  if (maxBytes !== null && size > maxBytes) {
    throw invalid(`${name} (${size} バイト) は、問 ${questionNo} の上限 ${maxBytes} バイトを超える。`, '小さくしたファイルを用意する。');
  }
}

async function sendTexts(
  client: WebClassClient,
  screen: AttemptScreen,
  command: AttemptCommand,
  entries: readonly Entry[]
): Promise<AttemptOutcome> {
  const answers = entries.map(({ questionNo, content }) => ({ questionNo, value: content.type === 'text' ? content.text : '' }));
  const outcome = await sendCommand(client, screen, command, answers);
  if (answers.length > 0 && outcome.type === 'screen') {
    const { unconfirmed } = checkSaved(screen.answer, outcome, answers);
    if (unconfirmed.length > 0) throw rejected(`問 ${unconfirmed.join('、')} の文章が保存されたことを、戻った画面で確かめられない`, outcome);
  }
  // 時間切れでも終わった画面になるので、「終了」のほかで終わったら、保存されたとは決めない。
  // 終了の前の確認の画面が出たときは、回答を受け取った後の画面とみなす (未確認)。後でマイレポートとも照合する。
  if (answers.length > 0 && ((outcome.type === 'stopped' && !outcome.confirmation) || (outcome.type === 'closed' && command.type !== 'finish'))) throw rejected('文章を送った後に、回答の画面へ戻らなかった', outcome);
  return outcome;
}

async function sendFile(
  { attempt, operations }: AppContext,
  screen: AttemptScreen,
  { questionNo, content }: Entry,
  operation: (file: ReportFile) => Operation
): Promise<AttemptOutcome> {
  const report = fieldOf(screen, questionNo)?.report;
  if (content.type !== 'file' || !report) throw new UnwcError('UNSUPPORTED_PAGE', `問 ${questionNo} のファイルの欄が、画面から無くなった。`);
  const { file } = content;
  if ((await hashOf(file.file).catch(() => '')) !== file.sha256) {
    throw new UnwcError('VALIDATION', `確認の後に ${file.name} の中身が変わったので、送っていない。`, '利用者に伝え、呼び直して確認を取り直す。');
  }

  if (report.route === 'upload') {
    const body = new FormData();
    body.append('set_contents_id', screen.answer.contentsId);
    body.append('question_no', String(questionNo));
    body.append('upload_file', file.file, file.name);
    const query = new URLSearchParams({ api: 'upload', set_contents_id: screen.answer.contentsId });
    await operations.record(operation(file), async () => assertUploaded(await attempt.postJson(`/webclass/mbl.php/questions/api?${query}`, body)));
    // 画面の JavaScript も読み直さず、同じ画面のまま「終了」を送る。印だけは変え、続けるときに「空」や「初めて」と取り違えない。
    const fields = screen.answer.fields.map(field => (field.questionNo === questionNo ? { ...field, report: { ...report, submitted: file.name } } : field));
    return { type: 'screen', screen: { ...screen, answer: { ...screen.answer, fields } } };
  }

  const { url, body } = await buildReportForm(screen, questionNo, file.file);
  return operations.record(operation(file), async () => {
    const page = await attempt.post(url, body);
    // もう届いているので、この先の失敗を「届いていない」と記録しない。
    const outcome = await readOutcome(attempt, page).catch((error: unknown) => {
      throw new UnreadScreenError(page.url, error);
    });
    // 時間切れでも終わった画面になるので、受け取られたとは決めない。
    if (outcome.type !== 'screen') throw rejected('ファイルを送った後に、回答の画面へ戻らなかった', outcome);
    const submitted = fieldOf(outcome.screen, questionNo)?.report?.submitted ?? null;
    // 上書きでは印が変わらず、断られたときと見分けられないことがある。そのときはマイレポートで確かめる。
    if (submitted === null || submitted === report.submitted) {
      throw rejected('ファイルを送ったが、受け取られたことを、戻った画面で確かめられない', outcome);
    }
    return outcome;
  });
}

/** route が form のときの送り方。sendReport は、サーバーから見ると、ファイルを付けてフォーム全体を送るだけである。 */
function buildReportForm({ html, answer }: AttemptScreen, questionNo: number, file: File): Promise<{ url: string; body: FormData }> {
  return withDocument(html, answer.url, document => {
    const stop = (reason: string) => new UnwcError('UNSUPPORTED_PAGE', `${reason}ので、送らずに止めた。`, 'ブラウザーで提出する。');
    const form = document.querySelector<HTMLFormElement>('form[name="answer_form"]');
    const command = form?.querySelector<HTMLInputElement>('input[name="sendCmd"]');
    if (!form || !command) throw stop('回答のフォームが見つからない');
    // 見た実物は 1 件なので、名前だけに頼らず、問の枠、名前、ただ 1 つの欄の順に探す。
    const inputs = [...form.querySelectorAll<HTMLInputElement>('input[type="file"]')];
    const inFrame = inputs.filter(input => input.closest(`#QF_${questionNo}`));
    const named = inputs.filter(input => input.name === `QuestionAnswer_${questionNo}_file`);
    const [input, extra] = [inFrame, named, inputs].find(found => found.length > 0) ?? [];
    if (!input || extra) throw stop(`問 ${questionNo} のファイルの欄を 1 つに決められない`);

    command.value = 'sendReport';
    const { url, entries, body } = collectForm(form, { files: new Map([[input, file]]) });
    // ファイルが付かないまま送ると、空の提出になる。
    if (!(body instanceof FormData) || !entries.some(([, value]) => value === file)) throw stop('ファイルをフォームに付けられない');
    return { url, body };
  });
}

function assertUploaded(response: unknown): void {
  const { status, message } = (typeof response === 'object' && response !== null ? response : {}) as { status?: unknown; message?: unknown };
  if (status === 'OK') return;
  if (typeof status !== 'string') throw new UnwcError('OPERATION_UNCERTAIN', 'ファイルを送ったが、応答から結果を読み取れなかった。');
  throw new UnwcError('NOT_AVAILABLE', `WebClass がファイルを受け取らなかった: ${typeof message === 'string' ? message.slice(0, 300) : status}`);
}

function moveToward({ answer, navigation }: AttemptScreen, page: number): AttemptCommand | undefined {
  if (page === answer.page) return undefined;
  if (navigation.jumpTo.includes(page)) return { type: 'page', page };
  if (page > answer.page && navigation.canNext) return { type: 'next' };
  // 分岐のある教材では、戻ると今の回答が消える。
  if (page < answer.page && navigation.canPrevious && !answer.branching) return { type: 'previous' };
  return undefined;
}

function moveNext({ navigation }: AttemptScreen): AttemptCommand | undefined {
  return navigation.canNext ? { type: 'next' } : undefined;
}

/** 送る前には無かった行に、送ったものが載っているか。 */
function isListed(questionNo: number, content: ReportItem['content'], after: readonly Submission[], before: readonly Submission[]): boolean {
  const signature = ({ questionNo: no, files, text, submittedAt }: Submission) => JSON.stringify([no, files.map(({ name }) => name), text, submittedAt]);
  const old = new Set(before.map(signature));
  return after.some(row => {
    if ((row.questionNo !== null && row.questionNo !== questionNo) || old.has(signature(row))) return false;
    if (content.type === 'file') return row.files.some(({ name }) => sameFileName(name, content.file.name));
    return row.text !== null && sameName(row.text, content.text);
  });
}

function sameFileName(a: string, b: string): boolean {
  const normalize = (name: string) => name.normalize('NFC').replace(/[\s_]+/g, '');
  return normalize(a) === normalize(b);
}

export function describeContent(content: ReportItem['content']): string {
  return content.type === 'file' ? content.file.name : `文章 (${content.text.length} 文字)`;
}

const STATUS_TEXT: Record<Status, string> = {
  sent: '届いた',
  refused: '届いていない',
  unknown: '届いたか分からない',
  pending: '送っていない'
};

const isTouched = (entries: readonly Entry[]): boolean => entries.some(({ status }) => status !== 'pending');

/** 1 つずつの状態。結果が分からないものがあるときだけ、マイレポートで確かめる。 */
async function describeProgress(ctx: AppContext, plan: ReportPlan, entries: readonly Entry[]): Promise<string> {
  const checks = entries.some(({ status }) => status === 'unknown');
  const after = checks ? await fetchContentSubmissions(ctx.info, plan).catch(() => undefined) : undefined;
  const lines = entries.map(({ questionNo, content, status }) => {
    const line = `- 問 ${questionNo} ${describeContent(content)}: ${STATUS_TEXT[status]}`;
    if (!checks || status === 'pending' || status === 'refused') return line;
    const listed = after === undefined ? 'を読めなかった' : isListed(questionNo, content, after, plan.before) ? 'に載っている' : 'に載っていない';
    return `${line}。マイレポート${listed}`;
  });
  // 終了の前でもマイレポートに載るかは未確認。
  return ['それぞれの状態:', ...lines, ...(checks ? ['終了するまで、マイレポートに載らないことがある。'] : [])].join('\n');
}

/** 開いたままの教材をどうするか。残していなければ空。 */
export function heldNote(ctx: AppContext): string {
  const { activeAttempt } = ctx;
  if (!activeAttempt) return '';
  if (!ctx.attempt.loggedIn) {
    return (
      `受験のセッションが切れたので、「${activeAttempt.contentsName}」をここからは続けられない。教材は開いたままで、終了していないおそれがある。` +
      '利用者がブラウザーで状態を確かめて続ける。その後、webclass_suspend_attempt に discard: true を渡すと、ほかの道具が使えるようになる。'
    );
  }
  const release = '利用者がブラウザーで状態を確かめた後、webclass_suspend_attempt に discard: true を渡す';
  const reload = activeAttempt.running?.reload;
  if (reload?.url === null) return `教材は開いているおそれがあるので、受験中として扱う。webclass_submit_report を繰り返すと、利用回数をもう 1 回使うことがある。${release}と、受験中の印を外せる。`;
  return (
    `教材は開いたままで、終了していない。続けるなら${reload ? '、webclass_get_attempt で画面を読み直してから' : ''} webclass_submit_report を呼び直す。` +
    `やめるなら webclass_suspend_attempt で中断する。中断できない教材では、${release}。webclass_finish_attempt で閉じると、空の問も提出したことになるおそれがある。`
  );
}

/** 全部届いて「終了」だけが残っているときに webclass_submit_report を呼び直させると、同じものを上書きする。 */
const CONFIRM_ONLY =
  '送るものは全部届いていて、終了の前の確認の画面が出ている。webclass_submit_report は呼び直さない。画面の文を利用者に伝え、それでも終えると利用者が決めたら、webclass_finish_attempt で終了する。';
const FINISH_ONLY = '送るものは全部届いていて、残りは終了だけである。webclass_submit_report は呼び直さず、webclass_get_attempt で画面を確かめ、終わっていなければ webclass_finish_attempt で終了する。';
/** webclass_finish_attempt も同じ画面で止まるので、勧めない。 */
const BROWSER_ONLY =
  '送るものは全部届いていて、残りは終了だけである。この画面から先は道具では送れないので、webclass_submit_report も webclass_finish_attempt も呼び直さず、利用者にブラウザーで終了してもらう。' +
  'その後、webclass_suspend_attempt に discard: true を渡すと、ほかの道具が使えるようになる。';

/** 誤りに、何が届いて何が届いていないかを足す。 */
async function explain(ctx: AppContext, plan: ReportPlan, entries: readonly Entry[], error: unknown, isBlocked: boolean): Promise<unknown> {
  if (!isTouched(entries)) {
    if (!(error instanceof UnwcError) || error instanceof LateError) return error;
    return new UnwcError(error.code, `${error.message}\nレポートは何も送っていない。${heldNote(ctx)}`, error.next, { cause: error });
  }
  if (!(error instanceof UnwcError)) console.error('unwc-mcp: webclass_submit_report で予期しない誤り', error);
  const isFinishOnly = ctx.activeAttempt !== null && entries.every(({ status }) => status === 'sent');
  const isLost = !ctx.attempt.loggedIn;
  const finishNote = ctx.activeAttempt?.running?.confirming ? CONFIRM_ONLY : isBlocked ? BROWSER_ONLY : FINISH_ONLY;
  const note = isFinishOnly && !isLost ? finishNote : heldNote(ctx) || '教材が終了したかは、確かめられていない。';
  return new UnwcError(
    error instanceof UnwcError ? error.code : 'OPERATION_UNCERTAIN',
    `提出が途中で止まった: ${messageOf(error)}\n${await describeProgress(ctx, plan, entries)}\n${note}`,
    '同じ内容を自動で送り直さない。利用者に状態を伝える。分からないものは、ブラウザーで提出済みかを確かめてもらう。' +
      '足りない分だけを送るときは、届いたものを引数から外す。',
    { cause: error }
  );
}

function noticesOf(outcome: AttemptOutcome): string[] {
  if (outcome.type === 'screen') return outcome.screen.answer.notices;
  return [outcome.type === 'stopped' ? outcome.reason : outcome.title, ...outcome.notices].filter(text => text !== '');
}

function withNotices(reason: string, outcome: AttemptOutcome): string {
  const notices = noticesOf(outcome).join(' ').slice(0, 500);
  return `${reason}。${notices === '' ? '' : `画面の文: ${notices}`}`;
}

function unexpected(reason: string, outcome: AttemptOutcome): UnwcError {
  return new UnwcError('UNSUPPORTED_PAGE', withNotices(reason, outcome), 'ブラウザーで教材の状態を確かめる。');
}

function rejected(reason: string, outcome: AttemptOutcome): Unconfirmed {
  return new Unconfirmed(withNotices(reason, outcome), outcome);
}

function notFinished(reason: string): UnwcError {
  return new UnwcError('UNSUPPORTED_PAGE', `送信は済んだが、教材を終了できていない: ${reason}`);
}

function invalid(message: string, next?: string): UnwcError {
  return new UnwcError('VALIDATION', message, next);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
