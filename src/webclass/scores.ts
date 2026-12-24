import { layoutChanged } from '../errors.ts';
import { ownText, textOf, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { openCourseMenu } from './submissions.ts';

/**
 * scored: 数。未採点のレポートや記述式は 0 点として入っている。
 * maybe_ungraded: `*[0]`。未採点の可能性がある、と画面の注記にある。
 * hidden: `-`。実施の記録はあるが、得点が公開されない。
 * no_record: `未`。実施の記録が無い。マイレポートの「未」(未採点) と意味が違う。
 */
export type ScoreState = 'scored' | 'maybe_ungraded' | 'hidden' | 'no_record';

export interface Score {
  contentsId: string;
  title: string;
  /** 入っている区切りの題。同じ教材が、ユニットと「テスト/アンケート」の両方に出ることがある。 */
  folders: string[];
  state: ScoreState;
  /** maybe_ungraded では、かっこの中の仮の値。 */
  score: number | null;
  /** 画面の文字のまま。 */
  shown: string;
  courseAverage: number | null;
}

export interface ScoreSheet {
  /** 「最大得点」など、得点の求め方。 */
  basis: string;
  /** 集計した期間 (`2026-09-01`)。この外で実施した分は入らない。 */
  from: string;
  to: string;
  scores: Score[];
  totals: { folder: string; score: number | null; courseAverage: number | null }[];
}

export async function fetchScores(client: WebClassClient, courseId: string): Promise<ScoreSheet> {
  const page = await openCourseMenu(client, courseId, 'scores');
  return parseScores(page.html, page.url);
}

export function parseScores(html: string, url: string): Promise<ScoreSheet> {
  return withDocument(html, url, document => {
    // 実施回数や利用時間を表示しているときの数を、得点として返さない。
    const heading = [...document.querySelectorAll('h3')].map(textOf).map(text => /^(\S*得点) \(期間 (\S+) - (\S+)\)$/.exec(text)).find(Boolean);
    const table = document.querySelector('table#PersonalScoreSheet');
    // 対象の教材が 1 件も無い授業の画面は未確認。表が無ければ、0 件とは答えずに止める。
    if (!heading || !table) throw layoutChanged('成績の集計の表');
    const headers = [...table.querySelectorAll('thead tr:first-child > *')].map(ownText);
    const [title, score, average] = ['教材', '得点', 'コース平均'].map(name => headers.indexOf(name)) as [number, number, number];
    if (Math.min(title, score, average) < 0) throw layoutChanged('成績の集計の見出し');

    const sheet: ScoreSheet = { basis: heading[1]!, from: isoDate(heading[2]!), to: isoDate(heading[3]!), scores: [], totals: [] };
    let folder = '';
    for (const row of table.querySelectorAll('tbody tr')) {
      if (row.classList.contains('unittitle')) {
        folder = textOf(row);
        continue;
      }
      const cells = [...row.children];
      if (cells.length !== headers.length) throw layoutChanged('成績の集計の行の列');
      const courseAverage = readNumber(textOf(cells[average]));
      const shown = textOf(cells[score]);
      if (row.classList.contains('foot')) {
        sheet.totals.push({ folder, score: readNumber(shown), courseAverage });
        continue;
      }
      const link = cells[title]!.querySelector('a[href*="/contents/"]');
      const contentsId = /\/contents\/([0-9a-f]{32})(?:\/|$)/.exec(link?.getAttribute('href') ?? '')?.[1];
      if (contentsId === undefined) throw layoutChanged('成績の集計の教材');
      // 同じ教材が 2 度出ることがあるので、2 件と数えさせない。
      const same = sheet.scores.find(other => other.contentsId === contentsId && other.shown === shown && other.courseAverage === courseAverage);
      if (same) same.folders.push(folder);
      else sheet.scores.push({ contentsId, title: textOf(link), folders: [folder], ...readScore(shown), shown, courseAverage });
    }
    return sheet;
  });
}

function readScore(shown: string): Pick<Score, 'state' | 'score'> {
  if (shown === '未') return { state: 'no_record', score: null };
  if (shown === '-') return { state: 'hidden', score: null };
  // 注記では「* [0]」と、空白が入る。
  const provisional = /^\* ?\[(\d+(?:\.\d+)?)\]$/.exec(shown)?.[1];
  if (provisional !== undefined) return { state: 'maybe_ungraded', score: Number(provisional) };
  const score = readNumber(shown);
  if (score === null) throw layoutChanged('得点');
  return { state: 'scored', score };
}

/** `-` は null。 */
function readNumber(text: string): number | null {
  if (text === '-') return null;
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw layoutChanged('得点か平均の数');
  return Number(text);
}

function isoDate(text: string): string {
  if (!/^\d{4}\/\d\d\/\d\d$/.test(text)) throw layoutChanged('集計の期間');
  return text.replaceAll('/', '-');
}
