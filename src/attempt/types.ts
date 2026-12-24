/** 解答欄の種類。unsupported は、読めても送れない種類 (知らない style など)。 */
export type AnswerKind = 'single' | 'multiple' | 'ordering' | 'matching' | 'dropdown' | 'words' | 'text' | 'report' | 'unsupported';

export interface Choice {
  /** 送る値。 */
  value: string;
  label: string;
}

/** ordering、matching、dropdown、words の 1 行。 */
export interface AnswerRow {
  /** 1 から。 */
  no: number;
  label: string;
  /** matching と dropdown の選択肢。「未解答」は入れない。 */
  options: Choice[];
}

/**
 * 回答の値。
 * single / text: 文字列。multiple: value の配列。matching / dropdown / words: 行の順の配列 (未回答は null)。
 * ordering: 正しい順に並べた行番号 (文字列) の配列。
 */
export type AnswerValue = string | (string | null)[];

export interface ReportField {
  /** form = input[type=file] + sendReport、upload = .d-and-d-upload の非同期 API。 */
  route: 'form' | 'upload';
  /** 許される種類 (Word、PDF など)。空なら制限なし。 */
  acceptedTypes: string[];
  maxBytes: number | null;
  allowsMultiple: boolean;
  /** 提出済みのファイル名。分からないが提出済みのときは空文字。無ければ null。 */
  submitted: string | null;
}

export interface AnswerField {
  questionNo: number;
  /** 画面の style の値。 */
  style: string;
  kind: AnswerKind;
  points: number | null;
  /** single と multiple の選択肢。 */
  choices: Choice[];
  rows: AnswerRow[];
  /** text の文字数の範囲。0 か無しは null。 */
  minLength: number | null;
  maxLength: number | null;
  /** 保存済みの回答。無ければ null。 */
  saved: AnswerValue | null;
  report: ReportField | null;
  /** unsupported の理由。 */
  note?: string;
}

/** 回答の画面 (dqstn_answer.php、dqstn_answer_all.php)。 */
export interface AnswerPage {
  /** この画面の URL。acs_ を含むので、道具の結果に入れない。 */
  url: string;
  /** single = 1 ページ 1 問、all = 全問を 1 ページ。 */
  layout: 'single' | 'all';
  contentsId: string;
  /** 移動の画面の URL にある教材名。リンク教材は ID が一覧と違うので、名前でも照合する。 */
  contentsName: string | null;
  page: number;
  totalPages: number | null;
  /** ページごとに回答済みか。分からなければ null。 */
  pages: { page: number; answered: boolean | null }[];
  canSuspend: boolean;
  /** continuebutton があると終了できない。 */
  canFinish: boolean;
  /** 回答で次の設問が変わる教材か。前へ戻ると今の回答が消える。 */
  branching: boolean;
  /** 制限時間の残り (秒)。制限が無ければ null。 */
  remainingSeconds: number | null;
  /** 締切までの残り (秒)。締切が無ければ null。 */
  deadlineRemainingSeconds: number | null;
  /** 画面のエラーや知らせの文。 */
  notices: string[];
  /** 設問文と、移動のボタンの URL。道具の結果に入れない。 */
  questionUrl: string | null;
  buttonUrl: string | null;
  fields: AnswerField[];
}

/** 移動の画面 (dqstn_button.php)。無いボタンの操作は送らない。 */
export interface Navigation {
  canNext: boolean;
  canPrevious: boolean;
  /** 番号で移れるページ。 */
  jumpTo: number[];
  canFinish: boolean;
  canSuspend: boolean;
}

export interface QuestionMedia {
  /** file = 担当者が付けた、PDF のほかのファイル。 */
  type: 'image' | 'audio' | 'pdf' | 'file';
  /** WebClass の中か、許した外のホスト。道具の結果には番号だけを出し、URL は出さない。 */
  url: string;
  name: string;
}

/** 設問の中の、ここから渡せないものの知らせ。 */
export interface QuestionPart {
  kind: 'notice';
  label: string;
  text: string;
}

export interface QuestionBody {
  /** 1 ページ 1 問の画面では、ページ全体の設問文なので null。 */
  questionNo: number | null;
  text: string;
  parts: QuestionPart[];
  media: QuestionMedia[];
}

export interface AnswerInput {
  questionNo: number;
  value: AnswerValue;
}

/** 今の受験の画面。 */
export interface AttemptScreen {
  answer: AnswerPage;
  /** answer を作った HTML。送るときに、フォームの全項目を集め直す。 */
  html: string;
  navigation: Navigation;
  questions: QuestionBody[];
}

/** 終了の前の確認の画面。フォームとボタンがはっきり読めたときだけ作る。 */
export interface FinishConfirmation {
  /** acs_ を含むので、道具の結果に入れない。 */
  url: string;
  html: string;
  /** 画面の文。 */
  facts: string[];
  /** facts に入れていない文があるか。 */
  hasOtherText: boolean;
}

export type AttemptOutcome =
  /** alerts は、この画面へ移される途中に出た alert の文。 */
  | { type: 'screen'; screen: AttemptScreen; alerts?: readonly string[] }
  /** 説明画面で止まった、終了の前の確認の画面が出たなど。confirmation があれば、confirmFinish で続けて終えられる。 */
  | { type: 'stopped'; reason: string; notices: string[]; confirmation?: FinishConfirmation; isInfoScreen?: true }
  /** 採点・終了・中断が済んだ画面。isUnproven なら、授業のページへ移されただけで、終わったことを示すものは出ていない。 */
  | { type: 'closed'; title: string; notices: string[]; score: string | null; isUnproven?: true };
