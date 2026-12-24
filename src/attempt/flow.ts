import { layoutChanged, UnwcError } from '../errors.ts';
import { oneLine, withDocument } from '../html/dom.ts';
import { collectForm } from '../html/form.ts';
import type { FormSubmission } from '../html/form.ts';
import type { GetOptions, Page, WebClassClient } from '../http/client.ts';
import { isContentOpening, paths, stripToken } from '../http/urls.ts';
import { sameName } from '../webclass/contents.ts';
import { fetchContentInfo, infoMismatch, parseContentInfo } from '../webclass/info.ts';
import type { ContentInfo } from '../webclass/info.ts';
import { findUnsaved, validateAnswers, writeAnswers } from './answers.ts';
import { readEnding, readLeft, readPassed, withAlerts } from './ending.ts';
import { findAnswerFrame, parseAnswerPage, parseNavigation } from './page.ts';
import { noteEmpty, parseAllQuestions, parseAttachments, parseQuestionPage } from './question.ts';
import type { ActiveAttempt } from './state.ts';
import type { AnswerInput, AnswerPage, AttemptOutcome, AttemptScreen, FinishConfirmation, Navigation, QuestionBody } from './types.ts';

export interface AttemptTarget {
  courseId: string;
  contentsId: string;
  /** 直前に取り直した教材一覧の名前。説明画面の名前と違えば始めない。 */
  name: string;
  /** 確認を取ったときの説明画面の条件。渡すと、開いた説明画面の条件が違えば始めない。 */
  conditions?: readonly string[];
}

/** next と previous と page は、今のページを保存してから移る。 */
export type AttemptCommand =
  | { type: 'save' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'page'; page: number }
  | { type: 'suspend' }
  | { type: 'finish' };

/**
 * 送信は届いたが、その後の画面を読めなかった。url を GET すれば、送り直さずに読み直せる。
 * 着いたのが do_contents.php なら、GET し直すと次の受験が始まるおそれがあるので、url は null にする。
 * 送る前の誤りは、ほかのコードのまま投げる。code が OPERATION_UNCERTAIN なら、届いたおそれがある。
 */
export class UnreadScreenError extends UnwcError {
  /** acs_ を含むことがある。道具の結果に入れない。 */
  readonly url: string | null;

  constructor(url: string, cause: unknown) {
    const reason = cause instanceof UnwcError ? cause.message : '予期しない誤り';
    super(
      'OPERATION_UNCERTAIN',
      `送信は届いたが、その後の画面を読めなかった: ${reason}`,
      '送り直さない。利用者に、ブラウザーの画面で今の状態を確かめてもらう。',
      { cause }
    );
    this.url = isContentOpening(new URL(url)) ? null : url;
  }
}

/** 教材を開いたことのあるセッション。 */
const used = new WeakSet<WebClassClient>();

/**
 * 教材を開き、説明画面で止まれば「開始」を押す。受験が始まるので、確認の後にだけ呼ぶ。
 * 始まったか、始まったおそれがあるときは、セッションを保ったままにする。終わったら closeAttempt を呼ぶ。
 * beforeSend は、教材を開く直前と、「開始」を送る直前に呼ぶ。投げれば送らない。
 */
export async function openAttempt(
  { info, attempt: client }: { info: WebClassClient; attempt: WebClassClient },
  target: AttemptTarget,
  password?: string,
  beforeSend?: () => void
): Promise<AttemptOutcome> {
  // 前に開いた教材が、同じセッションに残ることがある。
  if (used.has(client)) await client.login();
  await enterCourse(client, target.courseId);

  // 開くだけで始まる教材があるので、名前と条件は、開く前に別のセッションで確かめる。
  await enterCourse(info, target.courseId);
  const described = await fetchContentInfo(info, target.contentsId, target.name);
  if (!described) throw infoMismatch();
  if (!described.startable) return notStartable(described);
  const conditions = target.conditions ?? described.conditions;
  assertConditions(described, conditions, password);

  beforeSend?.();
  used.add(client);
  // 開いた後で黙ってログインし直すと、始めた受験と別のセッションになる。
  client.holdSession();
  let isOpen = false;
  try {
    const outcome = await open();
    isOpen = outcome.type === 'screen';
    return outcome;
  } catch (error) {
    isOpen = error instanceof UnwcError && error.code === 'OPERATION_UNCERTAIN';
    throw error;
  } finally {
    if (!isOpen) client.releaseSession();
  }

  async function open(): Promise<AttemptOutcome> {
    // 教材一覧のリンクと同じ URL から入る。show_info.php から直に「開始」を送ると、ログイン画面へ移されて始まらない (実物)。
    const page = await client.get(paths.openContent(target.contentsId), { openContent: true }).catch(explainLogin);
    const screen = await findInfoScreen(client, page).catch(explainLogin);
    if (!screen) return read(client, page);

    // 説明画面で止まったので、まだ始まっていない。
    const shown = await parseContentInfo(screen.html, screen.url);
    if (!sameName(withoutLink(shown.name), withoutLink(target.name))) throw infoMismatch();
    if (!shown.startable) return notStartable(shown);
    assertConditions(shown, conditions, password);
    const submission = await withDocument(screen.html, screen.url, document => {
      const form = document.querySelector('#ContentInfo')?.closest('form');
      const start = form?.querySelector('input[name="next"]');
      if (!form || !start) throw layoutChanged('開始のフォーム');
      const field = form.querySelector<HTMLInputElement>('input[name="exec_password"]');
      if (field) field.value = password ?? '';
      return collectForm(form, { submitter: start });
    });
    beforeSend?.();
    return submit(client, submission, { openContent: true }).catch(explainLogin);
  }
}

/** 始まる前に切れたときの client.ts の文は、受験中に切れたときのものなので、言い直す。 */
function explainLogin(error: unknown): never {
  if (!(error instanceof UnwcError) || error.code !== 'SESSION_EXPIRED') throw error;
  throw new UnwcError(
    'SESSION_EXPIRED',
    '教材を開く途中で、ログイン画面へ移された。受験は始まっていない。',
    'ほかの端末で同時にログインしていないかを確かめて、もう一度始める。',
    { cause: error }
  );
}

const notStartable = (info: ContentInfo): AttemptOutcome => ({ type: 'stopped', reason: '説明画面に「開始」が無く、始められない。', notices: info.conditions });

function assertConditions(info: ContentInfo, expected: readonly string[], password: string | undefined): void {
  if (JSON.stringify(expected) !== JSON.stringify(info.conditions)) {
    throw new UnwcError('NOT_AVAILABLE', '開いた説明画面の条件が、確認を取ったときと違うので、始めていない。', '条件を読み直し、利用者の確認を取り直す。');
  }
  if (info.requiresPassword && !password) {
    throw new UnwcError('VALIDATION', 'この教材の開始にはパスワードが要る。', '担当者が伝えたパスワードを利用者に尋ね、password に渡す。');
  }
}

async function enterCourse(client: WebClassClient, courseId: string): Promise<void> {
  const course = await client.get(paths.courseLogin(courseId));
  if (new URL(course.url).pathname.startsWith(paths.course(courseId))) return;
  throw new UnwcError('NOT_FOUND', '授業のページを開けず、別のページへ移された。', 'webclass_list_courses で course_id を確かめる。');
}

/** 説明画面で止まったなら、その画面。枠の中に出ることもある。 */
async function findInfoScreen(client: WebClassClient, page: Page): Promise<Page | undefined> {
  const found = await withDocument(page.html, page.url, document => {
    if (document.querySelector('#ContentInfo')) return 'self';
    return [...document.querySelectorAll('frame, iframe')].map(frame => frame.getAttribute('src') ?? '').find(src => /\bshow_info\.php\b/.test(src));
  });
  if (found === undefined || found === 'self') return found && page;
  return client.get(new URL(found, page.url).href);
}

const withoutLink = (name: string): string => oneLine(name).replace(/\s*\(link\)$/, '');

/**
 * 開いた画面が、確認を取った教材のものか。リンク教材を開くと、一覧と違う ID の画面に着く。
 * ID が違うときは、画面の教材名で決める。移った先の名前に (link) が付くかは未確認なので、付いていてもいなくても同じとみなす。
 */
export function isSameContent(answer: AnswerPage, target: Pick<ActiveAttempt, 'contentsId' | 'contentsName' | 'otherIds'>): boolean {
  if (answer.contentsId === target.contentsId) return true;
  // 同じ名前の、別の教材に着いたのかもしれない。(link) 付きなら、もとの教材が同じ授業にあってもおかしくない。
  if (target.otherIds?.includes(answer.contentsId) && !/\(link\)\s*$/.test(target.contentsName)) return false;
  return answer.contentsName !== null && sameName(withoutLink(answer.contentsName), withoutLink(target.contentsName));
}

/** 1 回だけ送る。ここより後の誤りは、送り直してよい誤りと取り違えないよう、すべて OPERATION_UNCERTAIN にする。 */
async function submit(client: WebClassClient, submission: FormSubmission, options: GetOptions): Promise<AttemptOutcome> {
  if (submission.method !== 'post') throw layoutChanged('POST のフォーム');
  return read(client, await client.post(submission.url, submission.body, options), options.openContent);
}

/** 教材を開いたか、送った後の画面を読む。 */
async function read(client: WebClassClient, page: Page, isStart = false): Promise<AttemptOutcome> {
  try {
    return await readOutcome(client, page, isStart);
  } catch (error) {
    throw new UnreadScreenError(page.url, error);
  }
}

/** 回答を書き込み、フォームを 1 回だけ送り、戻った画面を読む。 */
export async function sendCommand(
  client: WebClassClient,
  screen: AttemptScreen,
  command: AttemptCommand,
  answers: readonly AnswerInput[] = []
): Promise<AttemptOutcome> {
  const { answer, html, navigation } = screen;
  assertAvailable(answer, navigation, command);
  assertSupported(answer);
  validateAnswers(answer, answers);

  const submission = await withDocument(html, answer.url, document => {
    const form = document.querySelector<HTMLFormElement>('form[name="answer_form"]');
    if (!form) throw layoutChanged('回答のフォーム');
    if (answers.length > 0) writeAnswers(document, answer, answers);
    const { sendCmd, page } = commandFields(command, answer, navigation, form.querySelector('input[name="saveanswer"]') !== null);
    setField(form, 'sendCmd', sendCmd);
    if (page !== undefined) setField(form, 'page', String(page));
    return collectForm(form);
  });
  // 採点は送った時点で済み、応答は do_contents.php を通って次の画面へ移す (自習の実物)。ブラウザーも自動で移るので、終える操作のときだけ追う。
  // 開き直す印か始める印が付いていれば、次の受験が始まるおそれがあるので、追わない。
  return submit(client, submission, { leaveContent: command.type === 'finish' || command.type === 'suspend' });
}

/** 終了の前の確認の画面で「採点」を押す。sendCmd の値が回答の画面と同じかは未確認。 */
export async function confirmFinish(client: WebClassClient, { url, html }: FinishConfirmation): Promise<AttemptOutcome> {
  const submission = await withDocument(html, url, document => {
    const form = document.querySelector<HTMLFormElement>('form[name="answer_form"]');
    if (!form) throw layoutChanged('終了の確認のフォーム');
    setField(form, 'sendCmd', 'grade');
    return collectForm(form);
  });
  return submit(client, submission, { leaveContent: true });
}

/** 読めない解答欄が 1 つでもあれば、どの操作もフォーム全体を送るので、回答が抜けるおそれがある。 */
export function assertSupported(answer: AnswerPage, next = '利用者がブラウザーで続ける。'): void {
  const unsupported = answer.fields.filter(field => field.kind === 'unsupported');
  if (unsupported.length === 0) return;
  const list = unsupported.map(field => `問題 ${field.questionNo} (${field.note ?? field.style})`).join('、');
  throw new UnwcError('UNSUPPORTED_PAGE', `対応していない解答欄があるので、送らずに止めた: ${list}。`, next);
}

/** 画面にボタンが無い操作を送らない。 */
function assertAvailable(answer: AnswerPage, navigation: Navigation, command: AttemptCommand): void {
  const missing = {
    save: undefined,
    next: navigation.canNext ? undefined : '次のページへ進むボタンが無い',
    previous: navigation.canPrevious ? undefined : '前のページへ戻るボタンが無い',
    page: command.type === 'page' && navigation.jumpTo.includes(command.page) ? undefined : 'そのページへ番号で移るボタンが無い',
    suspend: answer.canSuspend && navigation.canSuspend ? undefined : '「しおりをつけて閉じる」が無い',
    finish: answer.canFinish && navigation.canFinish ? undefined : '「採点」か「終了」のボタンが無いか、まだ押せない'
  }[command.type];
  if (missing !== undefined) {
    throw new UnwcError('NOT_AVAILABLE', `今の画面には${missing}ので、送っていない。`, 'webclass_get_attempt の can で、できる操作を確かめる。');
  }
}

/** 番号で移るときだけ、page も移る先に書き換える。ほかの操作では、受け取った値のまま返す。 */
function commandFields(
  command: AttemptCommand,
  answer: AnswerPage,
  navigation: Navigation,
  hasSaveButton: boolean
): { sendCmd: string; page?: number } {
  switch (command.type) {
    case 'save':
      if (hasSaveButton) return { sendCmd: 'checkText' };
      // 1 ページ 1 問の実物には「回答を保存」が無い。番号の一覧で今のページを押すのと同じ送信にする (応答は未確認)。
      if (navigation.jumpTo.length > 0) return { sendCmd: String(answer.page), page: answer.page };
      throw new UnwcError(
        'NOT_AVAILABLE',
        'このページには、移らずに保存するボタンが無いので、送っていない。',
        'move に next か previous を渡す。移るときに保存される。'
      );
    case 'next':
      return { sendCmd: 'next' };
    case 'previous':
      return { sendCmd: 'pre' };
    case 'page':
      return { sendCmd: String(command.page), page: command.page };
    case 'suspend':
      return { sendCmd: 'bookmark' };
    case 'finish':
      return { sendCmd: 'grade' };
  }
}

function setField(form: HTMLFormElement, name: string, value: string): void {
  const fields = form.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`);
  if (fields.length !== 1) throw layoutChanged(`フォームの ${name}`);
  fields[0]!.value = value;
}

export interface SaveCheck {
  saved: number[];
  /** 保存されていないか、確かめられなかった問題。 */
  unconfirmed: number[];
  /**
   * 何を見て決めたか。values = 戻った画面の値、page_list = 前のページが回答済みに変わった、
   * moved = 移った先の画面が返ったことだけ、none = 根拠が無い。
   */
  basis: 'values' | 'page_list' | 'moved' | 'none';
}

/** 送った回答が保存されたかを、戻った画面から決める。 */
export function checkSaved(before: AnswerPage, outcome: AttemptOutcome, answers: readonly AnswerInput[]): SaveCheck {
  const all = answers.map(answer => answer.questionNo);
  if (outcome.type !== 'screen') return { saved: [], unconfirmed: all, basis: 'none' };
  const after = outcome.screen.answer;
  if (after.page === before.page || after.layout === 'all') {
    const unsaved = findUnsaved(after, answers);
    return { saved: all.filter(no => !unsaved.includes(no)), unconfirmed: unsaved, basis: 'values' };
  }
  const answeredIn = (page: AnswerPage) => page.pages.find(entry => entry.page === before.page)?.answered ?? null;
  const blank = answers.every(({ value }) => [value].flat().every(item => item === null || item === ''));
  const answered = answeredIn(after);
  // 回答を全部消しても印が残るなら、消えていない (checkbox を全部外した送信で消えるかは未確認)。
  if (answered === blank) return { saved: [], unconfirmed: all, basis: 'page_list' };
  // もともと回答済みか、分からないページでは、印が付いていても、書き直しが届いた根拠にならない。
  if (answered !== null && answeredIn(before) === !answered) return { saved: all, unconfirmed: [], basis: 'page_list' };
  // 移れても、途中で「保存できませんでした」のような知らせが出ていれば、移れたことは根拠にならない。
  if (outcome.alerts?.length) return { saved: [], unconfirmed: all, basis: 'none' };
  return { saved: all, unconfirmed: [], basis: 'moved' };
}

/**
 * 応答の HTML を、今の画面、止まった画面、終わった画面のどれかとして読む。設問と移動の画面も取る。
 * isStart は、説明画面の「開始」を送った直後か。
 */
export async function readOutcome(client: WebClassClient, page: Page, isStart = false): Promise<AttemptOutcome> {
  const { outcome, last, passed } = await readLanding(client, page);
  const { alerts, ending } = await readPassed(passed);
  // 説明画面へ戻されて「始まっていない」と言えるのは、「開始」の後、設問の枠に着く前だけである。始まった後や終了の後なら、何が起きたか分からない。
  const hasStarted = !isStart || last !== page || [page, ...passed].some(({ url }) => new URL(url).pathname.endsWith('/qstn_frame.php'));
  const isUnclear = (found: AttemptOutcome) => hasStarted && found.type === 'stopped' && found.isInfoScreen === true;
  if (outcome && !isUnclear(outcome)) return withAlerts(outcome, alerts);
  // 着いた先を読めなくても、途中の画面が、終わったか断られたかを知らせていることがある。
  if (ending && !isUnclear(ending)) return ending;
  const left = await readLeft(last);
  if (left) return left;
  const info = outcome ?? ending;
  throw new UnwcError(
    'UNSUPPORTED_PAGE',
    info?.type === 'stopped'
      ? `教材の説明画面が出た。受験が続いているか、終わったかは分からない。画面の文: ${info.notices.join(' / ').slice(0, 500) || 'なし'}`
      : `設問の画面でも、終わった画面でもないページが返った: ${new URL(last.url).pathname}`,
    '利用者が、ブラウザーで今の状態を確かめる。'
  );
}

/** 着いた先を読む。outcome が無ければ、知らない画面か、授業のページである。 */
async function readLanding(client: WebClassClient, page: Page): Promise<{ outcome: AttemptOutcome | undefined; last: Page; passed: Page[] }> {
  let last = page;
  const passed = [...(page.passed ?? [])];
  let ending = await readEnding(page);
  if (!ending) {
    const frame = await findAnswerFrame(page.html, page.url);
    if (frame !== undefined) {
      last = await client.get(frame);
      passed.push(...(last.passed ?? []));
      ending = await readEnding(last);
    }
  }
  if (ending) return { outcome: ending, last, passed };
  const answer = await parseAnswerPage(last.html, last.url);
  if (!answer) {
    // 断られると、枠の中の説明画面へ戻されるかもしれない (未確認)。
    const screen = await findInfoScreen(client, last);
    return { outcome: screen && (await readEnding(screen)), last, passed };
  }
  const navigation = await readNavigation(client, answer);
  const questions = await readQuestions(client, answer, last.html);
  return { outcome: { type: 'screen', screen: { answer, html: last.html, navigation, questions } }, last, passed };
}

async function readNavigation(client: WebClassClient, answer: AnswerPage): Promise<Navigation> {
  // 全問 1 ページの画面は、移動の画面を読み込まない。ボタンは回答の画面だけにある。
  if (answer.layout === 'all' || answer.buttonUrl === null) {
    return { canNext: false, canPrevious: false, jumpTo: [], canFinish: answer.canFinish, canSuspend: answer.canSuspend };
  }
  const page = await client.get(answer.buttonUrl);
  return parseNavigation(page.html, page.url);
}

async function readQuestions(client: WebClassClient, answer: AnswerPage, html: string): Promise<QuestionBody[]> {
  let questions: QuestionBody[];
  if (answer.layout === 'all') {
    questions = await parseAllQuestions(html, answer.url);
  } else {
    if (answer.questionUrl === null) throw layoutChanged('設問文の URL (question_url)');
    const page = await client.get(answer.questionUrl);
    questions = await parseQuestionPage(page.html, page.url);
  }
  for (const { questionNo, media } of await parseAttachments(html, answer.url)) {
    if (questions.some(question => question.media.some(({ url }) => stripToken(url) === stripToken(media.url)))) continue;
    const question = questions.find(candidate => candidate.questionNo === questionNo) ?? questions[0]!;
    question.media.push(media);
  }
  // 添付は回答の画面にあるので、足し終えてから、何も無い設問かを決める。
  noteEmpty(questions);
  return questions;
}
