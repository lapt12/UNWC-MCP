/**
 * 受験と提出の架空のサーバー。
 * 画面の形は attempt/pages.ts、設問は attempt/quizzes.ts にある。
 * 実物で確かめたのは、レポート 1 件を開いて「開始」を押し、回答の画面が出るまで。何も送っていないので、
 * 回答、提出、中断、終了の動きは、調査からの推測で、未確認。
 *
 * # 教材と癖
 *
 * ID は fakeId(名前)。「授業」が無印のものは ATTEMPT_COURSE_ID、* は COURSE_ID の教材。
 *
 * | 名前 | 癖 |
 * |---|---|
 * | 用語の確認 & 練習 * | 説明画面で止まる。制限時間 10 分。1 回開くと回数の上限 (3 回) に達する。点数が出る |
 * | 回数を使い切った自習 * | 説明画面に開始のボタンが無い |
 * | 中間試験 * | 説明画面でパスワード (himitsu) が要る。終了の前に確認の画面が挟まる。点数は出ない |
 * | 授業アンケート * | 全問を 1 ページに出す。単数選択と、項目名が [value] の記述式。すぐ始まる |
 * | 第1回 レポート * | 説明画面で止まる。経路 A。PDF だけ。締切がある。しおりは無い |
 * | 第2回 レポート *、第0回 レポート * | 期間の外なので開けない |
 * | 全種類の自習 | すぐ始まる。radio、checkbox、ordinal、matching、dropdown、wordinput、text (5 から 50 文字) を 1 ページに 1 問ずつ |
 * | 全問1ページの自習 | dqstn_answer_all.php。音声、画像、閉じ忘れのタグ、長い文 |
 * | 部品の自習 | 設問の中に、script で動く部品がある (2 ページ) |
 * | 音声と画像の自習 | 添付の音声、添付の画像、本文の中の画像 (base href が要る) |
 * | 前へ戻れない自習 | 前へも番号でも移れない。回答の有無も出ない。しおりも無い |
 * | しおりの無い自習 | 中断できない |
 * | 回答で進む自習 | branch_mode。前へ戻ると今の回答が消える |
 * | 全部答えるまで終われない自習 | 未回答がある間 continuebutton があり、終了を断る |
 * | 移されて終わる自習 | grade と bookmark は送った時点で済み、応答が do_contents.php へ移す。そこを開くまでは、設問の画面も出る |
 * | 確認が挟まる自習、確認が挟まるレポート | grade の応答が確認の画面 (#QstnEndConfirm)。もう 1 回 grade を送ると終わる。quiz.confirmNote で文を足せる |
 * | 時間制限の自習 | 説明画面で止まる。制限時間 5 分。state.attempt.clockOffsetMs を進めると時間切れになる |
 * | 1 回だけの自習 | 説明画面で止まる。回数の上限 1 回 |
 * | パスワードの自習 | 説明画面でパスワード (kakuu-pass) が要る |
 * | 知らない種類の自習 | 実物の無い style (tfcheckbox、numberinput、level、line、matrix、rubric) と、知らない style |
 * | 選択部品の自習 | 項目が JavaScript で作られる (mobile-select-box)。そのまま送ると項目の抜けとして断られる |
 * | フォームのレポート | 経路 A (input[type=file] と sendReport)。PDF か Word。すぐ始まる |
 * | 添付のあるレポート | 説明画面で止まる。経路 A。PDF だけ。担当者の添付 (解答用紙.pdf と 書き方.docx) が、解答欄の前にある。しおりは無い |
 * | 非同期のレポート | 経路 B (.d-and-d-upload と upload の API)。Word か PDF、2000 バイトまで |
 * | 複数のファイルのレポート | 経路 B。data-allow-multiple="1"。形式の制限なし |
 * | 複数の問のレポート | 全問を 1 ページ。問 1 は経路 A、問 2 は経路 B、問 3 は記述式 |
 * | 2 ページのレポート | 問 1 は経路 A、問 2 は記述式。1 ページに 1 問 |
 * | 名前の最後が (link) の教材 | 画面に出る ID が一覧と違い、名前に (link) が付かない。state.attempt.links で、着く先を変えられる |
 * | 架空のユニット | 種類がユニット。設問のフレームが出ない |
 *
 * 試験が足した教材は、レポートなら経路 A の 1 問、ほかは単数選択の 1 問になる。
 * state.attempt.quizzes.set(教材 ID, {...}) で変えられる。
 *
 * # どの教材でも起きること
 *
 * - 説明文も条件も無い教材は、do_contents.php?reset_status=1 の GET だけで始まる。あれば説明画面で止まり、「開始」の POST で始まる。
 * - do_contents.php?reset_status=1 で開いていないセッションから「開始」を送ると、ログイン画面へ移され、始まらない (実物)。
 * - 同じセッションで別の教材を開くか、授業に入ると、前の受験が切れる。
 * - 送られたフォームに、隠し項目や行の抜け、書き換わった隠し項目、画面に無い項目や値があるか、画面に無い操作なら、
 *   保存せずに断り、理由を state.attempt.rejected に足す。「回答を保存」(checkText) は、ボタンのある画面だけで受ける。
 * - 回答は、どの操作でも送られた分だけ保存する。checkbox を 1 つも送らないと、保存した回答が消える。
 * - レポートを出し直すと、前の提出が消える。ファイルが空でも提出したことになる (公開資料にある癖)。
 * - 開いただけで、実施の記録 (0 点) が付く。終わると、記録の得点が最高点になる。課題の一覧に出る。
 * - 記述式は、しおり以外の操作を送った時点で提出扱いになる (公式マニュアルの記述)。
 *
 * # 提出の一覧 (マイレポートの担当へ)
 *
 * state.attempt.submissions は FakeAttemptSubmission の配列で、提出の順に並ぶ。
 * 出し直すと、同じ教材と問の前の 1 件が消えて、最後に足される。
 * 名前と日時は state.submissions.submitted にも足すので、マイレポートにはそのまま出る。
 */
import { randomUUID } from 'node:crypto';

import { fakeId } from '../data.ts';
import type { FakeContent, FakeCourse } from '../data.ts';
import { acs, field, html, json, jsRedirect, jumpTo, pageJump } from '../http.ts';
import type { FakeReply, FakeRequest, FakeRoute, FakeSession, UploadedFile } from '../http.ts';
import type { FakeState } from '../state.ts';
import * as pages from '../attempt/pages.ts';
import type { FakeRun, Notice, Timing } from '../attempt/pages.ts';
import { createQuizzes, defaultQuiz } from '../attempt/quizzes.ts';
import type { FakeQuestion, FakeQuiz } from '../attempt/quizzes.ts';
import { infoScreen } from './read.ts';

export interface FakeAttemptSubmission {
  courseId: string;
  contentsId: string;
  contentsName: string;
  questionNo: number;
  /** ファイルの提出。記述式なら null。中身は file.data にある。 */
  file: UploadedFile | null;
  /** 記述式の本文。ファイルなら null。 */
  text: string | null;
  /** `2026-04-01 09:00:00` の形 (日本時間)。 */
  submittedAt: string;
}

/** 受け取って保存まで済ませた後、応答を途中で切る。答えずに切る不具合は state.faults で起こす。 */
export interface FakeCut {
  path: RegExp;
  /** sendCmd がこの値のときだけ切る。 */
  command?: string;
}

export interface FakeFinish {
  contentsId: string;
  /** 終わり方。 */
  by: 'grade' | 'timeup';
  score: number;
  points: number;
}

/** 「受験と提出」の試験で使う状態。 */
export function createAttemptState() {
  return {
    quizzes: createQuizzes(),
    /** 教材 ID ごとの、開くと着く教材。実物では、リンク教材を開くと別の ID の画面に着く。画面に出る名前は未確認。 */
    links: new Map<string, FakeRun['shownAs']>(),
    /** 教材 ID ごとの、最後の受験。 */
    runs: new Map<string, FakeRun>(),
    /** セッションごとの、今開いている受験。 */
    active: new Map<string, FakeRun>(),
    /** セッションごとの、開いて説明画面で止まった教材。これと同じ教材だけが「開始」で始まる (別の教材を開いてあるときの動きは推測)。 */
    waiting: new Map<string, string>(),
    /** セッションごとの、「開始」を受け付けた教材。次の do_contents.php で始まる。 */
    allowed: new Map<string, string>(),
    /** セッションごとの、採点か中断が済み、do_contents.php の先で見せる画面。 */
    leaving: new Map<string, FakeReply>(),
    submissions: [] as FakeAttemptSubmission[],
    finished: [] as FakeFinish[],
    /** 断った送信の理由。空であることを試験で確かめる。 */
    rejected: [] as string[],
    cuts: [] as FakeCut[],
    /** サーバーの時計を進める分 (ミリ秒)。時間切れを試すのに使う。 */
    clockOffsetMs: 0
  };
}

const LOST = 'システムのセッション情報が失われています';
/** 1x1 の画像。 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const AUDIO = Buffer.from('ID3 kakuu audio');

/**
 * 受験と提出。
 * do_contents.php の GET と show_info.php の POST は、教材の種類が「資料」「掲示板」でないときだけ受け持つ。
 */
export const attemptRoute: FakeRoute = (request, state) => {
  const reply = route(request, state);
  if (!reply) return undefined;
  const { cuts } = state.attempt;
  const cut = cuts.findIndex(({ path, command }) => path.test(request.path) && (command === undefined || command === field(request, 'sendCmd')));
  if (cut === -1) return reply;
  cuts.splice(cut, 1);
  const body = Buffer.from(reply.body ?? '');
  // 長さを多く伝えてから接続を閉じると、受け手には途中で切れたように見える。
  return { ...reply, headers: { ...reply.headers, 'content-length': String(body.length + 1000), connection: 'close' }, body: body.subarray(0, body.length / 2) };
};

function route(request: FakeRequest, state: FakeState): FakeReply | undefined {
  const { method, path, query, session } = request;
  const script = path.replace(/^\/webclass\//, '');
  if (method === 'GET' && script === 'do_contents.php') return openContents(request, state);
  if (method === 'GET' && script === 'show_frame.php') {
    const found = locate(state, query.get('set_contents_id'));
    return found && html(pages.infoFramePage(found.content.id));
  }
  if (method === 'POST' && script === 'show_info.php') return submitInfo(request, state);
  if (method === 'GET') {
    const file = assetOf(script, query);
    if (file) return file;
  }
  if (method === 'POST' && script === 'lm.php/api/update') return keepAlive(request, state);
  if (method === 'POST' && script === 'mbl.php/questions/api' && query.get('api') === 'upload') return uploadReport(request, state);

  if (!/^(?:qstn_frame|title_simple|dqstn_(?:answer|answer_all|question|button)|mbl\.php\/questions\/?$)/.test(script)) return undefined;
  const run = state.attempt.active.get(session.id);
  // question_url には教材の ID が無い。
  if (!run || (query.has('set_contents_id') && query.get('set_contents_id') !== run.shownAs.id)) return html(lostPage());
  const time = timing(run, state);
  const isAnswer = script === (run.quiz.layout === 'all' ? 'dqstn_answer_all.php' : 'dqstn_answer.php');
  if (method === 'POST') return isAnswer ? submitAnswer(request, state, run, time) : undefined;
  switch (script) {
    case 'qstn_frame.php':
      return html(pages.framePage(run));
    case 'title_simple.php':
      return html(pages.titlePage(run));
    case 'dqstn_button.php':
      return html(pages.buttonPage(run, query));
    case 'dqstn_question.php':
      return html(pages.questionPage(run, `http://${request.headers.host}`));
    case 'mbl.php/questions/':
      return html(pages.htmlDocument('WebClass', '', '<body><form name="QuestionForm" method="post"><input type="hidden" name="QstnSession[cmd]" value=""></form></body>'));
  }
  if (!isAnswer) return undefined;
  if (isOver(time)) return finish(run, state, session, 'timeup');
  return html(pages.answerPage(run, time));
}

const lostPage = (): string => pages.messagePage('failed', LOST, '<p>教材を開きなおしてください。</p>');

// --- 開始 ---

function locate(state: FakeState, contentsId: string | null | undefined): { course: FakeCourse; content: FakeContent } | undefined {
  for (const course of state.courses) {
    const content = course.folders.flatMap(folder => folder.contents).find(candidate => candidate.id === contentsId);
    if (content) return ['資料', '掲示板'].includes(content.kind) ? undefined : { course, content };
  }
  return undefined;
}

function openContents({ query, session }: FakeRequest, state: FakeState): FakeReply | undefined {
  const found = locate(state, query.get('set_contents_id'));
  if (!found) return undefined;
  const { content, course } = found;
  if (!inPeriod(content, state)) return html(pages.messagePage('failed', '現在はこの教材は利用できません'));

  const { waiting, allowed } = state.attempt;
  if (query.has('start_from_show_info')) {
    const isAllowed = allowed.get(session.id) === content.id;
    allowed.delete(session.id);
    // ログインしていても、ログイン画面へ移す (実物の癖)。
    if (!isAllowed) return pageJump();
  } else {
    // reset_status の無い URL は「終了」に使われる。
    if (!query.has('reset_status')) {
      const shown = state.attempt.leaving.get(session.id);
      if (!shown) return leave(state, session, course);
      state.attempt.leaving.delete(session.id);
      state.attempt.active.delete(session.id);
      return shown;
    }
    state.attempt.leaving.delete(session.id);
    const { description, restrict, absolute, password, notStartable } = content;
    const stops = description !== undefined || restrict !== undefined || absolute !== undefined || password !== undefined || notStartable;
    if (stops) {
      waiting.set(session.id, content.id);
      return jumpTo(`show_frame.php?set_contents_id=${content.id}&language=JAPANESE&acs_=${acs()}`);
    }
  }
  // ユニットなどの画面の形は未確認。設問のフレームが無いことだけを表す。
  if (content.kind === '' || content.kind === 'ユニット') return html(pages.messagePage('notice', 'ユニットの教材を選んでください'));
  const { id } = start(state, session, course, content).shownAs;
  // 説明画面で止まらない教材で、移る先のクエリーが同じかは未確認。
  return jumpTo(`qstn_frame.php?${startQuery(id, query)}`);
}

const startQuery = (contentsId: string, query: URLSearchParams): string =>
  `set_contents_id=${contentsId}&language=JAPANESE&rnd=${query.get('rnd') ?? acs().slice(0, 5)}&content_mode=i&start_from_show_info=true&acs_=${acs()}`;

/** 説明画面の「開始」。 */
function submitInfo(request: FakeRequest, state: FakeState): FakeReply | undefined {
  const { query, session } = request;
  // 資料を開いた後の説明画面には、その資料が出る (実物の癖)。
  const found = locate(state, session.lastMaterialId ?? query.get('set_contents_id'));
  if (!found) return undefined;
  const { content, course } = found;
  if (field(request, 'giveup') !== undefined) return leave(state, session, course);
  const shown = infoScreen(state, content, query);
  if (field(request, 'next') !== '開始' || content.notStartable || !inPeriod(content, state)) return html(shown);
  if (content.password !== undefined && field(request, 'exec_password') !== content.password) {
    // 間違えたときの画面は未確認。
    return html(shown.replace('<table id="ContentInfo"', '<p class="attention">パスワードが正しくありません。</p>$&'));
  }
  // 開いていない教材でも、応答は同じ。断るのは、移った先の do_contents.php である (実物の癖)。
  const { waiting, allowed } = state.attempt;
  if (waiting.get(session.id) === content.id) allowed.set(session.id, content.id);
  return jumpTo(`/webclass/do_contents.php?${startQuery(content.id, query)}`);
}

function leave(state: FakeState, session: FakeSession, course: FakeCourse): FakeReply {
  state.attempt.active.delete(session.id);
  state.attempt.waiting.delete(session.id);
  return jsRedirect(`/webclass/course.php/${course.id}/?acs_=${acs()}`);
}

function start(state: FakeState, session: FakeSession, course: FakeCourse, content: FakeContent): FakeRun {
  const { runs, active, quizzes, links } = state.attempt;
  const quiz: FakeQuiz = quizzes.get(content.id) ?? defaultQuiz(content);
  const previous = runs.get(content.id);
  const run: FakeRun = {
    content,
    course,
    shownAs: links.get(content.id) ?? (/\(link\)$/.test(content.name) ? { id: fakeId(`${content.name}の元`), name: content.name.replace(/\s*\(link\)$/, '') } : content),
    quiz,
    answerId: randomUUID().replaceAll('-', ''),
    page: previous?.status === 'suspended' ? previous.page : 1,
    startedAt: nowMs(state),
    usedMs: previous?.status === 'suspended' ? previous.usedMs : 0,
    status: 'open',
    token: acs(),
    answers: previous?.answers ?? new Map(),
    reports: previous?.reports ?? new Map(),
    shown: undefined
  };
  runs.set(content.id, run);
  active.set(session.id, run);
  state.attempt.waiting.delete(session.id);
  loseWhenCourseOpens(state, session);

  const { records } = state.assignments;
  if (!records.has(content.id)) records.set(content.id, { answeredAt: stamp(state), score: 0 });
  // 回数は、説明画面で止まった間は増えず、始まると増える (実物)。
  content.execCount = (content.execCount ?? 0) + 1;
  const limit = limitOf(content, /^実行回数 \[(\d+) 回まで\]/);
  if (limit > 0) {
    const rest = limit - content.execCount;
    const others = (content.absolute ?? []).filter(text => !/回実施できます|回数に達しました/.test(text));
    content.absolute = [...others, rest > 0 ? `あと ${rest} 回実施できます。` : '利用可能な回数に達しました'];
    if (rest <= 0) content.notStartable = true;
  }
  return run;
}

/** 授業に入ると、同じセッションの受験が切れる (公開情報にある報告)。授業のページは別の担当が返すので、入った印の変化で知る。 */
function loseWhenCourseOpens(state: FakeState, session: FakeSession): void {
  let courseId = session.courseId;
  Object.defineProperty(session, 'courseId', {
    configurable: true,
    enumerable: true,
    get: () => courseId,
    set: (value: string | undefined) => {
      courseId = value;
      state.attempt.active.delete(session.id);
    }
  });
}

const limitOf = (content: FakeContent, pattern: RegExp): number =>
  Number(content.restrict?.map(text => pattern.exec(text)?.[1]).find(value => value !== undefined) ?? 0);

// --- 時計 ---

const nowMs = (state: FakeState): number => Date.now() + state.attempt.clockOffsetMs;

const toMs = (date: string, seconds: string): number => Date.parse(`${date.replaceAll('/', '-').replace(' ', 'T')}:${seconds}+09:00`);

function inPeriod({ start, end }: FakeContent, state: FakeState): boolean {
  const now = nowMs(state);
  return (start === undefined || toMs(start, '00') <= now) && (end === undefined || now <= toMs(end, '59'));
}

function timing(run: FakeRun, state: FakeState): Timing {
  const now = nowMs(state);
  const limitMinutes = limitOf(run.content, /^制限時間 \[(\d+) 分\]/);
  const used = run.usedMs + now - run.startedAt;
  return {
    now,
    limitMinutes,
    remaining: limitMinutes === 0 ? null : Math.floor((limitMinutes * 60_000 - used) / 1000),
    deadline: run.content.end === undefined ? 0 : toMs(run.content.end, '59') / 1000
  };
}

/** 制限時間と締切の、早いほうまでの残り。 */
const secondsLeft = ({ now, remaining, deadline }: Timing): number =>
  Math.min(remaining ?? Infinity, deadline === 0 ? Infinity : deadline - Math.floor(now / 1000));

const isOver = (time: Timing): boolean => secondsLeft(time) <= 0;

/** `2026-04-01 09:00:00` の形。 */
const stamp = (state: FakeState): string => new Date(nowMs(state) + 9 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

// --- 回答 ---

function submitAnswer(request: FakeRequest, state: FakeState, run: FakeRun, time: Timing): FakeReply {
  const { session, query } = request;
  const command = field(request, 'sendCmd') ?? '';
  const last = run.quiz.questions.length;
  const reject = (reason: string): FakeReply => {
    state.attempt.rejected.push(reason);
    return html(pages.messagePage('failed', 'エラーが発生しました', '<p>送信された内容を処理できませんでした。</p>'));
  };

  if (query.get('acs_') !== run.token) return reject('acs_ が、開いた回答の画面のものでない');
  const problem = findProblem(request, run);
  if (problem) return reject(problem);
  const confirming = run.shown!.confirming;

  if (isOver(time)) return finish(run, state, session, 'timeup');

  /** 済ませてから do_contents.php へ移す教材では、そこを開くまで、同じセッションで設問の画面も出る。 */
  const throughOpening = (complete: () => FakeReply): FakeReply => {
    const shown = complete();
    if (!run.quiz.leavesThroughOpening) return shown;
    state.attempt.leaving.set(session.id, shown);
    state.attempt.active.set(session.id, run);
    return jumpTo(`do_contents.php?set_contents_id=${run.shownAs.id}&language=JAPANESE&acs_=${acs()}`);
  };
  const single = run.quiz.layout === 'single';
  const show = (...notices: Notice[]) => html(pages.answerPage(run, time, notices));
  /** 画面にある操作だけを受ける。 */
  const move = (page: number, allowed: boolean) => {
    if (!allowed || confirming) return reject(`画面に無い操作: ${command}`);
    if (command === 'pre' && run.quiz.branching) run.answers.delete(run.page);
    else save(request, run);
    submitTexts(state, run);
    run.page = page;
    return show();
  };

  if (/^\d+$/.test(command)) {
    return move(Number(command), single && !run.quiz.noReturn && Number(command) >= 1 && Number(command) <= last);
  }
  switch (command) {
    case 'next':
      return move(run.page + 1, single && run.page < last);
    case 'pre':
      return move(run.page - 1, single && pages.canGoBack(run));
    case 'checkText':
      return move(run.page, !single || run.quiz.questions[run.page - 1]!.style === 'text');
    case 'back':
      return confirming ? show() : reject('画面に無い操作: back');
    case 'sendReport': {
      if (!run.shown!.questions.some(no => run.quiz.questions[no - 1]!.report?.route === 'form')) return reject('画面に無い操作: sendReport');
      save(request, run);
      submitTexts(state, run);
      return show(...receiveForms(request, state, run));
    }
    case 'bookmark':
      if (!single || run.quiz.noBookmark || confirming) return reject('画面に無い操作: bookmark');
      save(request, run);
      return throughOpening(() => {
        run.status = 'suspended';
        run.usedMs += nowMs(state) - run.startedAt;
        state.attempt.active.delete(session.id);
        return html(pages.messagePage('notice', 'しおりをつけて終了しました', '<p>この教材の提出は完了していません。</p>'));
      });
    case 'grade': {
      save(request, run);
      submitTexts(state, run);
      if (run.quiz.mustAnswerAll && run.quiz.questions.some((_, index) => !pages.isAnswered(run, index + 1))) {
        return show({ kind: 'error', text: '現在はこの教材を終了できません。すべての設問に回答してください。' });
      }
      if (run.quiz.confirms && !confirming) return html(pages.confirmPage(run, time));
      return throughOpening(() => finish(run, state, session, 'grade'));
    }
    default:
      return reject(`知らない sendCmd: ${command === '' ? '(空)' : command}`);
  }
}

/** 実際のサーバーがここまで調べるかは分からない。項目を落とす誤りに気づけるよう、厳しくする。 */
function findProblem(request: FakeRequest, run: FakeRun): string | undefined {
  const shown = run.shown;
  if (!shown) return '回答の画面を開かずに送っている';
  if (!request.headers['content-type']?.startsWith('multipart/form-data')) return 'multipart/form-data でない';
  const names = request.fields.map(([name]) => name);
  const onScreen = new Set(['sendCmd', ...shown.hidden.map(([name]) => name)]);
  const command = field(request, 'sendCmd') ?? '';
  for (const [name, value] of shown.hidden) {
    const sent = field(request, name);
    if (sent === undefined) return `隠し項目が抜けている: ${name}`;
    // 番号で移るときだけ、page に移る先が入る。
    if (sent !== (name === 'page' && /^\d+$/.test(command) ? command : value)) return `隠し項目が書き換わっている: ${name}`;
  }
  if (run.quiz.layout === 'all' && !shown.confirming) {
    onScreen.add('answerAllForm');
    if (!names.includes('answerAllForm')) return '隠し項目が抜けている: answerAllForm';
  }
  for (const no of shown.questions) {
    const question = run.quiz.questions[no - 1]!;
    if (field(request, `QuestionAnswer[${no}][style]`) !== question.style) return `問 ${no} の style が抜けている`;
    if (question.report?.route === 'form') {
      const file = pages.fileFieldName(no);
      if (field(request, `QuestionAnswer[${no}][value]`) !== file) return `問 ${no} のファイル欄の名前が抜けている`;
      if (!names.includes(file)) return `問 ${no} のファイル欄が抜けている`;
      onScreen.add(`QuestionAnswer[${no}][value]`).add(file);
    }
    for (const name of [`QuestionAnswer[${no}][style]`, ...answerNames(question, no)]) onScreen.add(name);
    const values = request.fields.flatMap(([name, value]) => (answerNames(question, no).includes(name) ? [value] : []));
    // 答えない行も、「未解答」か空文字で送る。
    if (question.rows && !isTable(question) && values.length !== question.rows.length) return `問 ${no} の行の数が合わない: ${values.length}`;
    if (question.style === 'text' && values.length !== 1) return `問 ${no} の記述が抜けている`;
    if (question.choices && (new Set(values).size !== values.length || (!question.style.endsWith('checkbox') && values.length > 1))) {
      return `問 ${no} の選択が重なっている`;
    }
    if (values.some((value, row) => !isOnScreen(question, row, value))) return `問 ${no} に、画面に無い値がある`;
  }
  const unexpected = names.find(name => !onScreen.has(name));
  return unexpected && `画面に無い項目がある: ${unexpected}`;
}

const isTable = ({ style }: FakeQuestion): boolean => style === 'matrix' || style === 'rubric';

/** 回答の項目名。表形式だけ、行ごとに違う。 */
function answerNames(question: FakeQuestion, no: number): string[] {
  const name = `QuestionAnswer[${no}][value]`;
  if (question.style === 'report') return [];
  if (question.style === 'text') return [`QuestionAnswer[${no}][${question.textName ?? 'text'}]`];
  if (isTable(question)) return question.rows!.map((_, row) => `${name}[${row}]`);
  return [question.rows || question.style.endsWith('checkbox') ? `${name}[]` : name];
}

/** 選ぶ形の欄で、画面にある値か。 */
function isOnScreen(question: FakeQuestion, row: number, value: string | UploadedFile): boolean {
  if (typeof value !== 'string') return false;
  const { style, choices, rows } = question;
  // 表形式は、答えた行だけが届くので、行の番号が分からない。
  const count = choices?.length ?? (style === 'ordinal' ? rows!.length : rows?.[isTable(question) ? 0 : row]?.options?.length);
  if (count === undefined) return true;
  if (value === pages.NOT_ANSWERED) return rows !== undefined && !isTable(question);
  return /^[1-9]\d*$/.test(value) && Number(value) <= count;
}

function save(request: FakeRequest, run: FakeRun): void {
  for (const no of run.shown!.questions) {
    const question = run.quiz.questions[no - 1]!;
    if (question.style === 'report') continue;
    const names = answerNames(question, no);
    const values = isTable(question)
      ? names.map(name => field(request, name) ?? '')
      : request.fields.flatMap(([name, value]) => (names.includes(name) && typeof value === 'string' ? [value.replaceAll('\r\n', '\n')] : []));
    if (values.length === 0) run.answers.delete(no);
    else run.answers.set(no, values);
  }
}

// --- 提出 ---

function submitTexts(state: FakeState, run: FakeRun): void {
  for (const no of run.shown!.questions) {
    if (run.quiz.questions[no - 1]!.style !== 'text' || !pages.isAnswered(run, no)) continue;
    submit(state, run, no, { file: null, text: run.answers.get(no)![0]! });
  }
}

function submit(state: FakeState, run: FakeRun, questionNo: number, content: Pick<FakeAttemptSubmission, 'file' | 'text'>): string {
  const submittedAt = stamp(state);
  const contentsId = run.content.id;
  const { submissions } = state.attempt;
  const { submitted } = state.submissions;
  // 出し直すと、前の提出は消える。
  for (const list of [submissions, submitted] as { contentsId: string; questionNo: number }[][]) {
    const index = list.findIndex(item => item.contentsId === contentsId && item.questionNo === questionNo);
    if (index !== -1) list.splice(index, 1);
  }
  submissions.push({ courseId: run.course.id, contentsId, contentsName: run.content.name, questionNo, ...content, submittedAt });
  submitted.push({
    courseId: run.course.id,
    contentsId,
    title: run.content.name,
    questionNo,
    ...(content.file ? { files: [content.file.fileName] } : { text: content.text ?? '' }),
    submittedAt
  });
  return submittedAt;
}

/** 経路 A。選んだファイルが無くても提出になる。 */
function receiveForms(request: FakeRequest, state: FakeState, run: FakeRun): Notice[] {
  const forms = run.shown!.questions.filter(no => run.quiz.questions[no - 1]!.report?.route === 'form');
  const received = forms.map(no => {
    const value = request.fields.find(([name]) => name === pages.fileFieldName(no))?.[1];
    return { no, file: value !== undefined && typeof value !== 'string' ? value : undefined };
  });
  // 欄が 2 つ以上あるとき、選んでいない欄を空で上書きするとは考えにくい。
  const chosen = received.filter(({ file }) => file && file.fileName !== '');
  return (chosen.length > 0 ? chosen : received).map(({ no, file }): Notice => {
    const kept = file ?? { fileName: '', contentType: 'application/octet-stream', data: Buffer.alloc(0) };
    const problem = kept.fileName === '' ? undefined : checkFile(kept, run.quiz.questions[no - 1]!);
    if (problem) return { kind: 'error', text: problem };
    receive(state, run, no, kept);
    return { kind: 'info', text: 'レポートを受け取りました。' };
  });
}

function receive(state: FakeState, run: FakeRun, no: number, file: UploadedFile): string {
  const submittedAt = submit(state, run, no, { file, text: null });
  run.reports.set(no, { ...file, submittedAt });
  return submittedAt;
}

/** 経路 B。応答の形は JavaScript から分かる。失敗の文は未確認。 */
function uploadReport(request: FakeRequest, state: FakeState): FakeReply {
  const fail = (message: string) => json({ status: 'ERROR', message });
  const run = state.attempt.active.get(request.session.id);
  const id = field(request, 'set_contents_id');
  if (!run || id !== run.shownAs.id || request.query.get('set_contents_id') !== id) return fail('ContentsSessionLost');
  if (isOver(timing(run, state))) return fail('この教材は終了しました。');
  const no = Number(field(request, 'question_no'));
  const question = run.quiz.questions[no - 1];
  if (question?.report?.route !== 'upload' || !run.shown?.questions.includes(no)) return fail('設問が見つかりません。');
  const [file, ...others] = request.fields.flatMap(([name, value]) => (name === 'upload_file' ? [value] : []));
  // 複数のときも、画面は 1 つの zip にして送る。
  if (file === undefined || typeof file === 'string' || others.length > 0) return fail('ファイルを指定し直してください。');
  const problem = checkFile(file, question);
  if (problem) return fail(problem);
  const [answer_date, answer_time] = receive(state, run, no, file).split(' ');
  return json({ status: 'OK', file: { name: file.fileName }, answer_date, answer_time });
}

const EXTENSIONS: Record<string, string[]> = {
  Word: ['doc', 'docx', 'docm'],
  Excel: ['xls', 'xlsx', 'xlsm'],
  PowerPoint: ['ppt', 'pptx', 'pptm'],
  Text: ['txt'],
  PDF: ['pdf']
};

function checkFile(file: UploadedFile, question: FakeQuestion): string | undefined {
  const { types, maxBytes } = question.report!;
  const extension = file.fileName.split('.').pop()!.toLowerCase();
  if (file.data.length === 0) return 'アップロードファイルのサイズが 0 です。';
  if (file.data.length > maxBytes) return 'アップロードファイルサイズの上限を超えています。';
  if (types.length > 0 && !types.some(type => EXTENSIONS[type]!.includes(extension))) return '提出できないファイルの種類です。';
  return undefined;
}

// --- 終了 ---

function finish(run: FakeRun, state: FakeState, session: FakeSession, by: FakeFinish['by']): FakeReply {
  run.status = 'finished';
  state.attempt.active.delete(session.id);
  const { score, points } = pages.scoreOf(run);
  state.attempt.finished.push({ contentsId: run.content.id, by, score, points });
  const results = state.detail.results;
  results.set(run.content.id, [...(results.get(run.content.id) ?? []), { time: stamp(state), grade: '-', score: String(score) }]);
  const { records } = state.assignments;
  records.set(run.content.id, { answeredAt: stamp(state), score: Math.max(score, records.get(run.content.id)?.score ?? 0) });
  // 時間切れの画面の文は未確認。
  if (by === 'timeup') return html(pages.messagePage('warning', '制限時間を過ぎたため、終了しました'));
  return html(pages.finishedPage(run));
}

// --- そのほか ---

function keepAlive(request: FakeRequest, state: FakeState): FakeReply {
  const run = state.attempt.active.get(request.session.id);
  // 画面は toUTCString の形で送る。本物がほかの形を受けるかは未確認。
  const time = field(request, 'client_time') ?? '';
  if (new Date(time).toUTCString() !== time) return json({ status: 'ERROR', message: 'invalid client time' });
  if (!run || field(request, 'contents_id') !== run.shownAs.id) return json({ status: 'ERROR', message: 'ContentsSessionLost' });
  return json({ status: 'OK', data: {} });
}

function assetOf(script: string, query: URLSearchParams): FakeReply | undefined {
  const image = { headers: { 'content-type': 'image/png' }, body: PNG };
  if (script === 'show_image.php') return image;
  if (script.startsWith('inc/Views/Tools/direct_download_inspector.php/') && query.get('tt') === 'attach') {
    return { headers: { 'content-type': 'audio/mpeg' }, body: AUDIO };
  }
  const name = /^data\/course\/99\/[^/]+\/([^/]+)$/.exec(script)?.[1];
  if (name === undefined) return undefined;
  return name === 'figure.png' ? image : undefined;
}
