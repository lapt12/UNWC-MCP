import { layoutChanged, UnwcError } from '../errors.ts';
import { isUnseen, oneLine, textOf, visibleText } from '../html/dom.ts';
import type { Screen } from './client.ts';
import type { TermChoice } from './timetable.ts';

const TABLE = 'funcForm:table';
const DIALOG = 'pkx02301:dialogPanel';
/** 検索の結果の 1 ページの件数。画面の既定も同じ。 */
const PAGE_ROWS = 100;
/** 1 つのシラバスを探して送るページの上限。 */
const MAX_PAGES = 5;

export const DAYS = ['月', '火', '水', '木', '金', '土', '日'] as const;
const TERM_VALUES: Record<TermChoice, string> = { all: '', first: '01', second: '02' };

export interface SyllabusQuery {
  name?: string | undefined;
  teacher?: string | undefined;
  keyword?: string | undefined;
  numbering?: string | undefined;
  /** キャンパスの選択肢の文字の一部。 */
  campus?: string | undefined;
  /** 開講部署の選択肢の文字の一部。 */
  department?: string | undefined;
  days?: readonly (typeof DAYS)[number][] | undefined;
  periods?: readonly number[] | undefined;
  year: number;
  term: TermChoice;
}

export interface SyllabusRow {
  code: string;
  name: string;
  teachers: string[];
  /** 画面の文字。「月1 木1」など。集中講義では空。 */
  dayPeriods: string;
  kind: string;
  year: number;
  /** 前期と後期の両方なら「前期・後期」。 */
  term: string;
  credits: string;
}

export interface SyllabusItem {
  name: string;
  text: string;
}

export interface Syllabus {
  code: string;
  name: string;
  englishName: string | null;
  year: number;
  term: string;
  dayPeriods: string | null;
  credits: string | null;
  room: string | null;
  teachers: string[];
  /** 上の項目と各回のほかの、空でない項目。画面の見出しと順のまま。 */
  sections: SyllabusItem[];
  /** 第1回など。 */
  plan: SyllabusItem[];
  links: { name: string; url: string }[];
}

/** 今の年度。4 月に始まる。 */
export function currentSchoolYear(now = new Date()): number {
  const japan = new Date(now.getTime() + 9 * 3_600_000);
  return japan.getUTCFullYear() - (japan.getUTCMonth() < 3 ? 1 : 0);
}

/** 続きのページを読むために、前の検索の結果を使ってよい時間。 */
const CONTINUE_MS = 10 * 60_000;
/** その結果の表を出した条件と時刻。続きを読むときに、同じ検索を繰り返さない。 */
const searched = new WeakMap<Element, { key: string; at: number }>();

/** offset の行がある 1 ページだけを読む。rows は offset の行から始まる。 */
export async function searchSyllabus(screen: Screen, query: SyllabusQuery, offset: number): Promise<{ rows: SyllabusRow[]; total: number }> {
  const key = JSON.stringify(query);
  const table = screen.byId(TABLE);
  const known = table && searched.get(table);
  // 始めから読むときは、いつも検索し直す。公開されたばかりのシラバスを見落とさないため。
  if (offset === 0 || known?.key !== key || Date.now() - known.at > CONTINUE_MS) await search(screen, query, key);
  const total = readTotal(screen.document);
  if (offset > 0 && offset >= total) throw new UnwcError('VALIDATION', `offset は、件数 (${total}) より小さくする。`);
  if (total === 0) return { rows: [], total };
  await showRow(screen, offset);
  const { first, rows } = readRows(screen.document);
  return { rows: rows.slice(offset - first).map(({ row }) => row), total };
}

async function search(screen: Screen, query: SyllabusQuery, key: string): Promise<void> {
  if (!screen.byId('funcForm:kaikoNendo_input') || !screen.byId('funcForm:search')) await screen.openMenu('シラバス照会');
  // 前の検索の条件が残っているので、使わない欄も空にする。
  screen.fill('funcForm:campus_input', findOption(screen, 'funcForm:campus_input', 'campus', query.campus));
  screen.fill('funcForm:jbushoCd_input', findOption(screen, 'funcForm:jbushoCd_input', 'department', query.department));
  screen.fill('funcForm:jugyoKamoku', query.name ?? '');
  screen.fill('funcForm:tantoKyoin', query.teacher ?? '');
  screen.fill('funcForm:keyword', query.keyword ?? '');
  screen.fill('funcForm:kamokuNumbering', query.numbering ?? '');
  screen.fill('funcForm:kaikoNendo_input', String(query.year));
  // 画面の既定は今の学期なので、省かれたときも必ず入れる。
  screen.fill('funcForm:kaikoGakki_input', TERM_VALUES[query.term]);
  screen.check('funcForm:yobiList', (query.days ?? []).map(day => String(DAYS.indexOf(day) + 1)));
  screen.check('funcForm:jigenList', (query.periods ?? []).map(String));

  const before = screen.byId(TABLE);
  await screen.click(screen.byId('funcForm:search')!);
  const table = screen.byId(TABLE);
  if (!table || table === before) throw layoutChanged('シラバスの検索の結果');
  searched.set(table, { key, at: Date.now() });
}

/** 名前に反して、昼間、第二部、大学院の授業を含まない開講部署。選ばせると、ほとんどの授業が黙って落ちる。 */
const MISLEADING_DEPARTMENT = '東京千住キャンパス';

/** 選択肢を、文字の一部で選ぶ。全部が合うものがあれば、それにする。 */
function findOption(screen: Screen, id: string, argument: string, text: string | undefined): string {
  if (text === undefined) return '';
  const options = [...((screen.byId(id) as HTMLSelectElement | null)?.options ?? [])].filter(
    option => option.value !== '' && !(argument === 'department' && textOf(option) === MISLEADING_DEPARTMENT)
  );
  if (options.length === 0) throw layoutChanged(`シラバスの検索の条件の欄 (${argument})`);
  const wanted = normalize(text);
  const exact = options.find(option => normalize(textOf(option)) === wanted);
  const matches = exact ? [exact] : options.filter(option => normalize(textOf(option)).includes(wanted));
  if (matches.length !== 1) {
    throw new UnwcError('VALIDATION', `${argument}「${text}」に合う選択肢が ${matches.length} 個ある。`, `次のどれか 1 つに決まる文字にする: ${options.map(textOf).join('、')}`);
  }
  return matches[0]!.value;
}

/** その行のあるページを開く。もう出ていれば何もしない。 */
async function showRow(screen: Screen, index: number): Promise<void> {
  const isShown = () => {
    const { first, rows } = readRows(screen.document);
    return index >= first && index < first + rows.length;
  };
  if (isShown()) return;
  await screen.turnTablePage(TABLE, Math.floor(index / PAGE_ROWS) * PAGE_ROWS, PAGE_ROWS);
  if (!isShown()) throw layoutChanged('シラバスの検索の結果の次のページ');
}

function readTotal(document: Document): number {
  const total = /^([\d,]+)件/.exec(textOf(document.getElementById(TABLE)?.querySelector('.ui-paginator-current')))?.[1];
  if (total === undefined) throw layoutChanged('シラバスの検索の件数');
  return Number(total.replaceAll(',', ''));
}

/** 表に出ている 1 ページを読む。first は、全体を通した先頭の行の番号。 */
export function readRows(document: Document): { first: number; rows: { row: SyllabusRow; link: Element }[] } {
  const table = document.getElementById(TABLE);
  const headings = [...(table?.querySelectorAll('thead th') ?? [])].map(heading => textOf(heading.querySelector('.ui-column-title') ?? heading));
  const column = (name: string) => {
    const index = headings.indexOf(name);
    if (index === -1) throw layoutChanged(`シラバスの検索の結果の「${name}」の列`);
    return index;
  };
  const columns = {
    dayPeriods: column('曜日時限'),
    course: column('授業科目'),
    teachers: column('担当教員'),
    kind: column('開講区分'),
    term: column('開講年度学期'),
    credits: column('単位数')
  };
  const lines = [...table!.querySelectorAll<HTMLTableRowElement>('tbody > tr[data-ri]')];
  const first = Number(lines[0]?.dataset['ri']);
  if (!Number.isInteger(first)) throw layoutChanged('シラバスの検索の結果の行');
  const rows = lines.map(line => {
    const cell = (name: keyof typeof columns) => {
      const found = line.cells[columns[name]];
      return found ? oneLine(visibleText(found)) : '';
    };
    const link = line.querySelector('a[id$=":jugyoKmkName"]');
    // 「1100000001 架空学 (1XX)」。コードと名前は空白で分かれる。
    const course = /^([0-9A-Za-z]+) (.+)$/.exec(cell('course'));
    if (!link || !course) throw layoutChanged('シラバスの検索の結果の授業科目');
    const row = {
      code: course[1]!,
      name: course[2]!,
      teachers: splitTeachers(cell('teachers')),
      dayPeriods: cell('dayPeriods'),
      kind: cell('kind'),
      ...readTerm(cell('term')),
      credits: cell('credits')
    };
    return { row, link };
  });
  return { first, rows };
}

/** 検索の結果では「／」、詳細では「、」で区切られる。 */
const splitTeachers = (text: string) => text.split(/[／、]/).map(oneLine).filter(name => name !== '');

/** 「2026年度 前期」。前期と後期の両方が並ぶことがある。 */
function readTerm(text: string): { year: number; term: string } {
  const parts = [...text.matchAll(/(\d{4})年度\s*(\S+)/g)];
  if (parts.length === 0) throw layoutChanged('シラバスの開講年度学期');
  return { year: Number(parts[0]![1]), term: [...new Set(parts.map(part => part[2]))].join('・') };
}

/** 授業コードの合う行を探して開く。コードでは検索できないので、名前で探す。 */
export async function findSyllabus(screen: Screen, code: string, name: string, year: number): Promise<Syllabus> {
  const shown = screen.byId(TABLE)?.querySelector('tr[data-ri]') ? findRow(screen, code, year) : undefined;
  if (shown) return openSyllabus(screen, shown, code);

  const words = nameWords(name);
  for (const word of words) {
    const query = { name: word, year, term: 'all' } as const;
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { rows, total } = await searchSyllabus(screen, query, offset);
      const link = total === 0 ? undefined : findRow(screen, code, year);
      if (link) return openSyllabus(screen, link, code);
      offset += rows.length;
      if (offset >= total) break;
    }
  }
  throw new UnwcError(
    'NOT_FOUND',
    `${year} 年度の「${words.join('」「')}」の検索に、授業コード ${code} が無い。`,
    'unipa_search_syllabus で探し、その結果の code、name、year を渡す。'
  );
}

function findRow(screen: Screen, code: string, year: number): Element | undefined {
  return readRows(screen.document).rows.find(({ row }) => row.code === code && row.year === year)?.link;
}

/**
 * 検索に使う言葉。名前の全文では 0 件になることがあるので、空白や括弧の前までにする。
 * 2 つ目は、それでも見つからないときのための、その前半分。
 */
export function nameWords(name: string): string[] {
  const parts = oneLine(name).split(/[\s()（）[\]［］【】〔〕]+/).filter(part => part !== '');
  const word = parts[0] ?? '';
  if (word === '') throw new UnwcError('VALIDATION', 'name に、検索できる文字が無い。', 'unipa_search_syllabus の name を渡す。');
  const half = word.slice(0, Math.max(2, Math.ceil(word.length / 2)));
  return [...new Set([word, half])];
}

/** 詳細を開くボタンか行を押して読む。code が分からなければ null。 */
export async function openSyllabus(screen: Screen, button: Element, code: string | null): Promise<Syllabus> {
  const before = screen.byId(DIALOG);
  await screen.click(button);
  // 前に開いた授業のシラバスを、頼まれたものとして返さない。
  if (screen.byId(DIALOG) === before) throw layoutChanged('シラバスの詳細');
  const syllabus = parseSyllabus(screen.document);
  if (code !== null && syllabus.code !== code) throw layoutChanged(`授業コード ${code} のシラバス`);
  return syllabus;
}

export function parseSyllabus(document: Document): Syllabus {
  const table = document.getElementById('pkx02301:ch:table');
  const items: SyllabusItem[] = [...(table?.querySelectorAll(':scope > .rowStyle > .ui-widget-header') ?? [])].map(heading => {
    const value = heading.nextElementSibling;
    if (!value?.classList.contains('ui-widget-content')) throw layoutChanged('シラバスの項目');
    return { name: textOf(heading), text: visibleText(value) };
  });
  const used = new Set<SyllabusItem>();
  const take = (name: string): string | null => {
    const item = items.find(candidate => candidate.name === name || candidate.name.startsWith(`${name}(`));
    if (item) used.add(item);
    return item && item.text !== '' ? item.text : null;
  };
  const code = take('授業コード');
  const name = take('授業名');
  const term = take('開講年度学期');
  if (code === null || name === null || term === null) throw layoutChanged('シラバスの授業コード、授業名、開講年度学期');
  const overview = {
    code,
    name: oneLine(name),
    englishName: take('英文名'),
    ...readTerm(term),
    dayPeriods: take('曜日・時限'),
    credits: take('単位数'),
    room: take('教室'),
    teachers: splitTeachers(take('担当教員') ?? '')
  };
  const rest = items.filter(item => item.text !== '' && !used.has(item));
  const isPlan = (item: SyllabusItem) => /^第\s*\d+\s*回/.test(item.name);
  return { ...overview, sections: rest.filter(item => !isPlan(item)), plan: rest.filter(isPlan), links: readLinks(table!) };
}

function readLinks(table: Element): Syllabus['links'] {
  return [...table.querySelectorAll<HTMLAnchorElement>('.ui-widget-content a[href]')]
    .filter(link => /^https?:$/.test(link.protocol) && !(link.getAttribute('href') ?? '').startsWith('#') && !isUnseen(link, table))
    .map(link => ({ name: visibleText(link), url: link.href }));
}

/** 全角と半角、大文字と小文字、空白の違いを除く。 */
export const normalize = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
