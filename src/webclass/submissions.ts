import { createHash } from 'node:crypto';

import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, oneLine, ownText, textOf, withDocument } from '../html/dom.ts';
import type { Page, WebClassClient } from '../http/client.ts';
import type { SavedFile, SaveTarget } from '../http/files.ts';
import { paths, stripToken } from '../http/urls.ts';
import { parseJapanTime } from './contents.ts';

export interface SubmittedFile {
  name: string;
  /** 画面のままの URL。道具の結果には submissionRef の値を出す。 */
  downloadUrl: string;
}

/** 「得点/配点」の列。unknown は、知らない書き方だったとき。 */
export interface SubmissionGrade {
  state: 'graded' | 'ungraded' | 'not_shown' | 'unknown';
  score: number | null;
  maxScore: number | null;
  /** 画面の「成績」と「得点/配点」の文字。 */
  shown: string;
}

/** マイレポートの 1 行 (1 問)。 */
export interface Submission {
  contentsId: string | null;
  title: string;
  questionNo: number | null;
  files: SubmittedFile[];
  /** 記述式の提出物の文。 */
  text: string | null;
  /** 添削されたファイル。 */
  reviewed: SubmittedFile[];
  comment: string | null;
  /** 日本時間の ISO 8601。 */
  submittedAt: string | null;
  /** 得点の列が無い画面では付かない。 */
  grade?: SubmissionGrade;
}

/** 提出物の一覧。1 件も無ければ空の配列、読めなければ LAYOUT_CHANGED。 */
export async function fetchSubmissions(client: WebClassClient, courseId: string): Promise<Submission[]> {
  const page = await openCourseMenu(client, courseId, 'my-reports');
  return parseSubmissions(page.html, page.url);
}

const REF = /^submission:([0-9A-Za-z]{8,64})\/([0-9a-f]{16})$/;

/**
 * 提出したファイルの参照。行の番号は提出が増えるとずれるので使わない。
 * 出し直すと提出日が変わり、前の参照では見つからなくなる。
 */
export function submissionRef(courseId: string, row: Submission, file: SubmittedFile): string {
  // file= の値が、画面を開くたびに変わらないかは未確認。変わるなら、見つからずに止まる。
  const query = new URL(stripToken(file.downloadUrl)).search;
  const key = JSON.stringify([row.contentsId ?? row.title, row.questionNo, row.submittedAt, file.name, query]);
  return `submission:${courseId}/${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

/** 参照のファイルを、マイレポートを読み直して見つけ、保存する。 */
export async function downloadSubmission(client: WebClassClient, ref: string, target: SaveTarget): Promise<SavedFile> {
  const courseId = REF.exec(ref)?.[1];
  if (courseId === undefined) throw new UnwcError('VALIDATION', '提出物の参照の形が正しくない。', 'webclass_list_submissions が返した ref をそのまま渡す。');
  const rows = await fetchSubmissions(client, courseId);
  const file = rows.flatMap(row => [...row.files, ...row.reviewed].filter(candidate => submissionRef(courseId, row, candidate) === ref))[0];
  if (!file) throw new UnwcError('NOT_FOUND', 'マイレポートに、そのファイルが無い。出し直したか、消されたおそれがある。', 'webclass_list_submissions で ref を取り直す。');
  // 応答のヘッダーの名前は使わない (名前の形は未確認)。
  return client.download(file.downloadUrl, { ...target, fileName: target.fileName ?? file.name });
}

/** 授業のメニューの画面を開く。 */
export async function openCourseMenu(client: WebClassClient, courseId: string, menu: 'my-reports' | 'scores'): Promise<Page> {
  const target = `${paths.course(courseId)}${menu}`;
  const page = await client.get(target);
  if (new URL(page.url).pathname.replace(/\/$/, '') !== target) throw layoutChanged(`授業のメニュー (${menu})。別のページへ移された`);
  return page;
}

export function parseSubmissions(html: string, url: string): Promise<Submission[]> {
  return withDocument(html, url, document => {
    const table = [...document.querySelectorAll('table')].find(candidate => headersOf(candidate).includes('課題名'));
    if (!table) {
      const notices = [...document.querySelectorAll('.alert')].map(textOf);
      if (notices.some(notice => notice.includes('提出したレポートはありません'))) return [];
      throw layoutChanged('マイレポートの表');
    }
    const headers = headersOf(table);
    const indexOf = (what: string, matches: (header: string) => boolean) => {
      const index = headers.findIndex(matches);
      if (index < 0) throw layoutChanged(`マイレポートの「${what}」の列`);
      return index;
    };
    const columns = {
      title: indexOf('課題名', header => header === '課題名'),
      question: indexOf('Q.No', header => header === 'Q.No'),
      work: indexOf('レポート', header => header.startsWith('レポート')),
      date: indexOf('提出日', header => header === '提出日'),
      mark: headers.indexOf('成績'),
      score: headers.findIndex(header => header.startsWith('得点'))
    };
    const rows = [...table.querySelectorAll('tbody tr')];
    // 0 件のときは表でなく知らせが出る。
    if (rows.length === 0) throw layoutChanged('マイレポートの行');
    return rows.map(row => {
      const cells = [...row.children];
      if (cells.length !== headers.length) throw layoutChanged('マイレポートの行の列');
      return readRow(cells, columns);
    });
  });
}

/** 見出しから、並び替えの ▲ と ▼ のリンクを除く。 */
function headersOf(table: Element): string[] {
  return [...table.querySelectorAll('thead tr:first-child > *')].map(ownText);
}

function readRow(cells: Element[], columns: Record<'title' | 'question' | 'work' | 'date' | 'mark' | 'score', number>): Submission {
  const title = cells[columns.title]!;
  const question = textOf(cells[columns.question]);
  const date = textOf(cells[columns.date]);
  const submittedAt = parseJapanTime(date);
  if (textOf(title) === '' || (date !== '' && submittedAt === null)) throw layoutChanged('マイレポートの課題名か提出日');
  const score = cells[columns.score];
  return {
    contentsId: /\/contents\/([0-9a-f]{32})(?:\/|$)/.exec(title.querySelector('a[href*="/contents/"]')?.getAttribute('href') ?? '')?.[1] ?? null,
    title: textOf(title),
    questionNo: /^\d+$/.test(question) ? Number(question) : null,
    ...readWork(cells[columns.work]!),
    submittedAt,
    ...(score && { grade: readGrade(textOf(score), textOf(cells[columns.mark])) })
  };
}

const DOWNLOAD = 'a[href*="my-reports/download"]';
const READER = '.text-report-reader';

/**
 * 提出物、添削ファイル、コメントが入る 1 つのセルを分ける。
 * 提出物だけなら h4 が無く、記述式の本文は、h4「コメント」があってもその前に見出し無しで置かれる。
 */
function readWork(cell: Element): Pick<Submission, 'files' | 'text' | 'reviewed' | 'comment'> {
  const files: SubmittedFile[] = [];
  const reviewed: SubmittedFile[] = [];
  const texts: string[] = [];
  const comments: string[] = [];
  let section = 'レポート';
  for (const node of cell.childNodes) {
    if (node.nodeType !== 1) {
      if (node.nodeType === 3 && textOf(node) !== '') throw layoutChanged('提出物の文字');
      continue;
    }
    const element = node as Element;
    if (element.tagName === 'H4') {
      section = textOf(element);
      if (!['レポート', '添削ファイル', 'コメント'].includes(section)) throw layoutChanged('提出物の見出し');
      continue;
    }
    const readers = select(element, READER);
    // 本文の中のリンクは、提出したファイルではない。
    const links = select(element, DOWNLOAD).filter(link => !link.closest(READER));
    if (readers.length + links.length === 0) {
      if (textOf(element) !== '') throw layoutChanged('提出物の中身');
      continue;
    }
    for (const reader of readers) {
      const isComment = section === 'コメント' || reader.classList.contains('comment');
      if (!isComment && section !== 'レポート') throw layoutChanged('添削の文');
      (isComment ? comments : texts).push(readerText(reader));
    }
    if (links.length > 0 && section === 'コメント') throw layoutChanged('コメントのファイル');
    (section === 'レポート' ? files : reviewed).push(...links.map(readFile));
  }
  const join = (parts: string[]) => (parts.length === 0 ? null : parts.join('\n\n'));
  return { files, text: join(texts), reviewed, comment: join(comments) };
}

const select = (element: Element, selector: string): Element[] => [
  ...(element.matches(selector) ? [element] : []),
  ...element.querySelectorAll(selector)
];

function readFile(link: Element): SubmittedFile {
  const url = absoluteUrl(link, 'href');
  // 提出の照合に使うので、名前の中の続いた空白を詰めない。
  const name = link.textContent?.trim() || (url && new URL(url).searchParams.get('filename'));
  if (!url || !name) throw layoutChanged('提出したファイルの名前と URL');
  return { name, downloadUrl: url };
}

/** 画面が white-space: break-spaces で見せる文なので、改行と空白を残す。 */
function readerText(reader: Element): string {
  const copy = reader.cloneNode(true) as Element;
  for (const br of copy.querySelectorAll('br')) br.replaceWith('\n');
  return (copy.textContent ?? '').replace(/\r\n?/g, '\n').trim();
}

/** 得点の欄の形は、「未/<配点>」「<得点>/<配点>」「-」の 3 つ。 */
function readGrade(score: string, mark: string): SubmissionGrade {
  const shown = oneLine(`${mark} ${score}`);
  const [, value, max] = /^(未|\d+(?:\.\d+)?) ?\/ ?(\d+(?:\.\d+)?)$/.exec(score) ?? [];
  if (value === undefined) return { state: score === '-' ? 'not_shown' : 'unknown', score: null, maxScore: null, shown };
  const maxScore = Number(max);
  return value === '未' ? { state: 'ungraded', score: null, maxScore, shown } : { state: 'graded', score: Number(value), maxScore, shown };
}
