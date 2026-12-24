import { fakeId } from '../data.ts';
import type { FakeContent } from '../data.ts';

/** 道具の結果、エラー、記録のどこにも出てはいけない、目立つ文字。 */
export const LEAK = '漏洩';
export const LEAKED_NUMBER = 987654321;
/** base64 と % の形で漏れても当たるようにする。 */
export const LEAK_PATTERN = /漏洩|987654321|5ryP5rSp|%E6%BC%8F%E6%B4%A9/i;

export interface FakeRow {
  /** 行の見出し。ordinal では並べる語句。wordinput と dropdown には無い。 */
  label?: string;
  /** matching と dropdown の選択肢。値は 1 から。 */
  options?: string[];
}

export interface FakeReport {
  route: 'form' | 'upload';
  /** `Word`、`PDF` など。空なら制限なし。 */
  types: string[];
  maxBytes: number;
  allowsMultiple?: boolean;
}

export interface FakeQuestion {
  style: string;
  /** 設問文 (HTML)。 */
  text: string;
  points?: number;
  /** radio や checkbox の選択肢。値は 1 から。 */
  choices?: string[];
  /** ordinal、matching、dropdown、wordinput の行。 */
  rows?: FakeRow[];
  minLength?: number;
  maxLength?: number;
  /** 記述式の項目名の最後。実物を見ていないので、どちらもありうるものとする。 */
  textName?: 'text' | 'value';
  report?: FakeReport;
  /** 添付の画像と音声。 */
  image?: boolean;
  audio?: boolean;
  /** 担当者が付けた添付の名前。本体は state.files.byName にある。 */
  handouts?: string[];
  /** 正しい答え。項目の値を届いた順に並べたもの。 */
  answer?: string[];
  /** 解答欄に JavaScript で作る部品 (mobile-select-box) を使う。 */
  scripted?: boolean;
}

export interface FakeQuiz {
  layout: 'single' | 'all';
  questions: FakeQuestion[];
  /** しおり (中断) が使えない。 */
  noBookmark?: boolean;
  /** 前の問題に戻れない。番号でも移れず、回答の有無も出ない (show_current_question=1)。 */
  noReturn?: boolean;
  /** 前へ戻ると、今の回答が消える (branch_mode)。 */
  branching?: boolean;
  /** 全部答えるまで continuebutton が出て、終了できない。 */
  mustAnswerAll?: boolean;
  /** 終了の前に、確認の画面が挟まる。 */
  confirms?: boolean;
  /** 確認の画面に足す文。 */
  confirmNote?: string;
  /**
   * 採点か中断を送ると、その時点で済み、応答が do_contents.php へ移す。そこを開くまでは、同じセッションで設問の画面も出る。
   * 採点の応答がそこへ移すことと、開かなくても採点が済み、設問が出ることは実物 (自習)。クエリーと、中断での動きは推測。
   */
  leavesThroughOpening?: boolean;
  /** 終わった画面に、点数と正解の表を出す。 */
  showsResult?: boolean;
}

const radio: FakeQuestion = { style: 'radio', text: '架空の星の色はどれか。<br>1 つ選ぶ。', points: 2, choices: ['青', '赤', '緑'], answer: ['2'] };
const checkbox: FakeQuestion = {
  style: 'checkbox',
  text: '<font style="font-size:16px;">画像にあるものをすべて選ぶ。<hr><img src="figure.png" width="40%"></font>',
  points: 2,
  choices: ['架空の丸', '架空の四角', '架空の三角'],
  answer: ['1', '3']
};
const ordinal: FakeQuestion = {
  style: 'ordinal',
  text: '起きる順に並べる。',
  points: 1,
  rows: [{ label: '架空の葉' }, { label: '架空の種' }, { label: '架空の芽' }],
  answer: ['3', '1', '2']
};
const matching: FakeQuestion = {
  style: 'matching',
  text: '国と都を結ぶ。1. 架空都 / 2. 仮想市 / 3. 想像町',
  points: 2,
  rows: ['架空国', '仮想国'].map(label => ({ label, options: ['架空都', '仮想市', '想像町'] })),
  answer: ['1', '2']
};
const dropdown: FakeQuestion = {
  style: 'dropdown',
  text: '空所 (1) と (2) に入る番号を選ぶ。1. は / 2. を',
  rows: [{ options: ['1', '2'] }, { options: ['1', '2'] }],
  answer: ['1', '2']
};
const wordinput: FakeQuestion = {
  style: 'wordinput',
  text: '空所に語を入れる。<br>This ( ) a ( ).',
  points: 2,
  rows: [{}, {}],
  answer: [`${LEAK}is`, `${LEAK}pen`]
};
const essay: FakeQuestion = { style: 'text', text: '架空の星について書く。', points: 10, minLength: 5, maxLength: 50, textName: 'text' };
const report = (more: Partial<FakeReport> = {}): FakeQuestion => ({
  style: 'report',
  text: '架空のレポートを提出する。',
  points: 20,
  report: { route: 'form', types: ['PDF', 'Word'], maxBytes: 10 * 1024 * 1024, ...more }
});

/** 担当教員が埋め込んだ、script で動く部品。形は架空。 */
const SCRIPTED: FakeQuestion[] = [
  { ...radio, text: `聞いて選ぶ。<div class="kakuu-player" data-kakuu="${LEAK}した文"></div><script src="kakuu.js"></script>` },
  { ...radio, text: `並べて選ぶ。<div class="kakuu-words"></div><script>const WORDS = ["${LEAK}した語"];</script>` }
];

const LONG_TEXT = '架空の長い文。'.repeat(60);

const QUIZZES: Record<string, FakeQuiz> = {
  '用語の確認 & 練習': { layout: 'single', questions: [radio, wordinput], showsResult: true },
  中間試験: { layout: 'single', questions: [radio, essay], confirms: true },
  授業アンケート: { layout: 'all', questions: [radio, { ...essay, textName: 'value' }] },
  '第1回 レポート': { layout: 'single', questions: [report({ types: ['PDF'] })], noBookmark: true },
  全種類の自習: { layout: 'single', questions: [radio, checkbox, ordinal, matching, dropdown, wordinput, essay], showsResult: true },
  全問1ページの自習: {
    layout: 'all',
    questions: [
      { ...radio, audio: true },
      { ...radio, image: true, text: '<strong>閉じ忘れのある設問。<br>図を見て選ぶ。' },
      { ...checkbox, text: `<div id="passage"><strong>Passage 1</strong><br>${LONG_TEXT}</div>すべて選ぶ。` },
      wordinput
    ],
    showsResult: true
  },
  部品の自習: { layout: 'single', questions: SCRIPTED },
  音声と画像の自習: { layout: 'single', questions: [{ ...radio, audio: true }, { ...radio, image: true }, checkbox] },
  前へ戻れない自習: { layout: 'single', questions: [radio, matching, wordinput], noReturn: true, noBookmark: true },
  しおりの無い自習: { layout: 'single', questions: [radio, checkbox], noBookmark: true },
  回答で進む自習: { layout: 'single', questions: [radio, dropdown, radio], branching: true },
  全部答えるまで終われない自習: { layout: 'single', questions: [radio, ordinal], mustAnswerAll: true },
  移されて終わる自習: { layout: 'single', questions: [radio, wordinput], leavesThroughOpening: true, showsResult: true },
  確認が挟まる自習: { layout: 'single', questions: [radio, wordinput], confirms: true, showsResult: true },
  時間制限の自習: { layout: 'single', questions: [radio, wordinput] },
  '1 回だけの自習': { layout: 'single', questions: [radio] },
  パスワードの自習: { layout: 'single', questions: [radio] },
  知らない種類の自習: {
    layout: 'single',
    questions: [
      { ...radio, style: 'tfcheckbox' },
      { style: 'numberinput', text: '架空の星の数を書く。', rows: [{}], answer: [String(LEAKED_NUMBER)] },
      { ...radio, style: 'level' },
      { ...radio, style: 'line', choices: ['', '', ''] },
      { style: 'matrix', text: '当てはまるものを選ぶ。', rows: [{ label: '大きい', options: ['はい', 'いいえ'] }, { label: '明るい', options: ['はい', 'いいえ'] }] },
      { style: 'rubric', text: '当てはまるものを選ぶ。', rows: [{ label: '内容', options: ['良い', '悪い'] }] },
      { style: 'kakuu', text: '知らない種類。', choices: ['1', '2'] }
    ]
  },
  選択部品の自習: { layout: 'single', questions: [{ ...dropdown, scripted: true }] },
  フォームのレポート: { layout: 'single', questions: [report()] },
  添付のあるレポート: { layout: 'single', questions: [{ ...report({ types: ['PDF'] }), handouts: ['解答用紙.pdf', '書き方.docx'] }], noBookmark: true },
  非同期のレポート: { layout: 'single', questions: [report({ route: 'upload', types: ['Word', 'PDF'], maxBytes: 2000 })] },
  複数のファイルのレポート: { layout: 'single', questions: [report({ route: 'upload', types: [], allowsMultiple: true })] },
  複数の問のレポート: { layout: 'all', questions: [report({ types: [] }), report({ route: 'upload', types: ['PDF'] }), { ...essay, textName: 'text' }] },
  '2 ページのレポート': { layout: 'single', questions: [report(), { ...essay, textName: 'value', minLength: 0, maxLength: 0 }] },
  確認が挟まるレポート: { layout: 'single', questions: [report()], confirms: true }
};

/** 定義の無い教材 (試験が足したもの) は、レポートなら経路 A の 1 問、ほかは単数選択の 1 問にする。 */
export function defaultQuiz(content: FakeContent): FakeQuiz {
  return { layout: 'single', questions: [content.kind.startsWith('レポート') ? report() : radio] };
}

export function createQuizzes(): Map<string, FakeQuiz> {
  return new Map(Object.entries(QUIZZES).map(([name, quiz]) => [fakeId(name), structuredClone(quiz)]));
}
