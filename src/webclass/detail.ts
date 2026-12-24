import { layoutChanged, UnwcError } from '../errors.ts';
import { oneLine, requireElement, textOf, visibleText, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { paths } from '../http/urls.ts';
import { parseJapanTime } from './contents.ts';

/** 教材の詳細 (contents/<ID>/)。教材を開かずに読める。 */
export interface ContentDetail {
  name: string;
  /** 「レポート」「自習」など。 */
  kind: string;
  description: string;
  /** 「公開状況」の見出しと値を、画面のまま並べたもの。 */
  conditions: { label: string; value: string }[];
  start: string | null;
  /** 画面には分までしか出ない。秒まで要るときは教材一覧の end を使う。 */
  end: string | null;
  timeLimitMinutes: number | null;
  maxAttempts: number | null;
  passingScore: number | null;
  /** 「開始」があるか。 */
  startable: boolean;
  /** 「開始」の代わりに出る文。期間外、回数の上限、IP アドレスの制限のどれでも同じ文になる。 */
  unavailableReason?: string;
  /** 「結果履歴」があるか。資料とユニットには無い。 */
  hasResults?: boolean;
}

/** 回答の履歴 (contents/<ID>/results) の 1 行。 */
export interface AttemptResult {
  answeredAt: string | null;
  grade: string;
  score: string;
}

export function parseContentDetail(html: string, url: string): Promise<ContentDetail> {
  return withDocument(html, url, document => {
    const { name, kind, tabs } = readHeading(document);
    const description = section(document, '説明');
    const execution = section(document, '教材実行');
    const status = section(document, '公開状況');
    if (!execution || !status) throw layoutChanged('教材の詳細の「教材実行」と「公開状況」');

    const startable = select(execution, 'a[href*="/exec"]').length > 0;
    const reason = oneLine(visibleText(execution));
    // 入力欄やボタンがあるのに「開始できない」と答えない。パスワードが要ることは、この画面には出ない。
    if (!startable && (reason === '' || select(execution, 'form, input, button').length > 0)) throw layoutChanged('開始できるかどうか');

    const conditions = select(status, '.contentsInfoListItem')
      .map(item => ({
        label: textOf(requireElement(item, '.contentsInfoListLabel', '公開状況の見出し')),
        value: textOf(requireElement(item, '.contentsInfoListData', '公開状況の値'))
      }));
    // 「種別」はどの教材にもある。無ければ、条件なしでなく、読めていない。
    if (!conditions.some(condition => condition.label === '種別')) throw layoutChanged('公開状況の「種別」');
    const valueOf = (label: string) => conditions.find(condition => condition.label === label)?.value ?? '';
    const numberOf = (label: string, unit: string): number | null => {
      const value = valueOf(label);
      if (value === '') return null;
      const match = new RegExp(`^(\\d+)\\s*${unit}`).exec(value);
      if (!match) throw layoutChanged(`公開状況の「${label}」`);
      return Number(match[1]);
    };

    return {
      name,
      kind,
      description: visibleText(description ?? []),
      conditions,
      ...readPeriod(valueOf('日時制限')),
      timeLimitMinutes: numberOf('制限時間', '分'),
      maxAttempts: numberOf('実行回数の制限', '回'),
      passingScore: numberOf('合格点', '点'),
      startable,
      ...(!startable && { unavailableReason: reason }),
      hasResults: tabs.querySelector('a[href*="/results"]') !== null
    };
  });
}

/** 履歴を見せない教材では、画面の文を添えた NOT_AVAILABLE を投げる。 */
export function parseAttemptResults(html: string, url: string): Promise<AttemptResult[]> {
  return withDocument(html, url, document => {
    const { heading, kindLine, tabs } = readHeading(document);
    const table = [...document.querySelectorAll('table')].find(candidate => headersOf(candidate).includes('日時'));
    if (table) return readResults(table);

    const rest = [...(heading.parentElement?.childNodes ?? [])].filter(node => node !== heading && node !== kindLine && node !== tabs);
    if (!tabs.querySelector('li.active a[href*="/results"]') || select(rest, 'table').length > 0) throw layoutChanged('回答の履歴の表');
    const message = oneLine(visibleText(rest));
    // 記録が無いときの画面の文は未確認。表も文も無いか、「履歴はありません」の形だけを 0 件とする。「結果を見る権限がありません」は 0 件ではない。
    if (message === '' || /(?:結果|履歴|記録|回答|データ)(?:は|が)?\s*(?:まだ)?\s*(?:ありません|存在しません)/.test(message)) return [];
    throw new UnwcError('NOT_AVAILABLE', `回答の履歴は見られない。画面の文: 「${message.slice(0, 200)}」`);
  });
}

export async function fetchContentDetail(client: WebClassClient, courseId: string, contentsId: string): Promise<ContentDetail> {
  return readPage(client, courseId, `contents/${contentsId}/`, parseContentDetail);
}

/** 試験のように履歴を見せない教材では、NOT_AVAILABLE を投げる。「履歴が 0 件」と取り違えないため。 */
export async function fetchAttemptResults(client: WebClassClient, courseId: string, contentsId: string): Promise<AttemptResult[]> {
  return readPage(client, courseId, `contents/${contentsId}/results`, parseAttemptResults);
}

async function readPage<T>(
  client: WebClassClient,
  courseId: string,
  rest: string,
  parse: (html: string, url: string) => Promise<T>
): Promise<T> {
  const path = paths.course(courseId) + rest;
  const page = await client.get(path);
  if (new URL(page.url).pathname !== path) {
    throw new UnwcError('UNSUPPORTED_PAGE', '教材の詳細を開けず、別のページへ移された。', 'webclass_get_course で contents_id を確かめる。');
  }
  return parse(page.html, page.url);
}

function readHeading(document: Document): { name: string; kind: string; heading: Element; kindLine: Element; tabs: Element } {
  const heading = requireElement(document, 'h3.page-header', '教材名');
  const kindLine = heading.nextElementSibling;
  const kind = /^種類\s*[:：]\s*(.*)$/.exec(textOf(kindLine))?.[1];
  const tabs = heading.parentElement?.querySelector('ul.nav-tabs');
  if (!kindLine || kind === undefined || !tabs || textOf(heading) === '') throw layoutChanged('教材名、種類、「結果履歴」などの見出し');
  return { name: textOf(heading), kind, heading, kindLine, tabs };
}

/**
 * 見出しから次の見出しまで。見出しが無ければ undefined。
 * 説明文は p で囲まれて出るので、中に div などがあると、続きの文字が p の外にそのまま置かれる。要素だけを集めると落ちる。
 */
function section(document: Document, title: string): Node[] | undefined {
  const headings = 'h4.contentsInfo-sectionTitle';
  const heading = [...document.querySelectorAll(headings)].find(candidate => textOf(candidate) === title);
  if (!heading) return undefined;
  const nodes: Node[] = [];
  for (let node = heading.nextSibling; node && !(isElement(node) && node.matches(headings)); node = node.nextSibling) nodes.push(node);
  return nodes;
}

const isElement = (node: Node): node is Element => node.nodeType === 1;

/** 並んだ要素とその中から、selector に合うものを探す。 */
function select(nodes: readonly Node[], selector: string): Element[] {
  return nodes.filter(isElement).flatMap(element => [...(element.matches(selector) ? [element] : []), ...element.querySelectorAll(selector)]);
}

function readPeriod(value: string): { start: string | null; end: string | null } {
  if (value === '') return { start: null, end: null };
  const [from, to, ...more] = value.split(/[〜～]/).map(part => part.trim());
  const start = parseJapanTime(from ?? '');
  const end = parseJapanTime(to ?? '');
  // 片方だけの形は未確認。空ならその側の制限が無いと読み、読めない文字があれば「期限なし」にせず止める。
  if (to === undefined || more.length > 0 || (from !== '' && !start) || (to !== '' && !end) || (!start && !end)) {
    throw layoutChanged('公開状況の「日時制限」');
  }
  return { start, end };
}

const headersOf = (table: Element): string[] => [...table.querySelectorAll('thead th')].map(textOf);

function readResults(table: Element): AttemptResult[] {
  const headers = headersOf(table);
  return [...table.querySelectorAll('tr')]
    .map(row => [...row.children].filter(cell => cell.matches('td')))
    .filter(cells => cells.length > 0)
    .map(cells => {
      const cell = (header: string): string => {
        const found = cells[headers.indexOf(header)];
        if (!found || cells.length !== headers.length) throw layoutChanged(`回答の履歴の「${header}」`);
        return textOf(found);
      };
      const time = cell('日時');
      const answeredAt = parseJapanTime(time);
      if (time !== '' && answeredAt === null) throw layoutChanged('回答の履歴の「日時」');
      return { answeredAt, grade: cell('成績'), score: cell('点') };
    });
}
