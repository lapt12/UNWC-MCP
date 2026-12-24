import { layoutChanged } from '../errors.ts';
import { oneLine, ownText, textOf, visibleText } from '../html/dom.ts';
import type { Screen } from './client.ts';

export type TermChoice = 'all' | 'first' | 'second';

export interface TimetableClass {
  year: number;
  /** 画面の文字。「前期」など。 */
  term: string;
  /** 「月」など。曜日の表の外にある授業 (出方は未確認) では空。 */
  day: string;
  /** 曜日の表の外にある授業では 0。 */
  period: number;
  code: string | null;
  name: string;
  /** 複数の教員がいる授業でも、この画面には 1 人だけが出る。 */
  teachers: string[];
  room: string | null;
  credits: string | null;
  syllabusButton: Element | null;
  /** 「複数回」「エラー」など。 */
  notes: string[];
}

export interface TimetableTerm {
  year: number;
  term: string;
  /** 「前期合計単位 24.0」。 */
  credits: string | null;
}

const NENDO = 'funcForm:nendo_input';
const GAKKI = 'funcForm:gakki_input';
const TERM_LABELS: Record<TermChoice, string> = { all: 'すべて対象', first: '前期', second: '後期' };

/** 学生時間割表を開き、頼まれた年度と学期のコマを返す。年度を省くと、画面の既定 (今の年度)。 */
export async function openTimetable(screen: Screen, options: { year?: number; term?: TermChoice }): Promise<TimetableClass[]> {
  await screen.openMenu('学生時間割表');
  const { year, term = 'all' } = options;
  const nendo = screen.byId(NENDO) as HTMLInputElement | null;
  const gakki = screen.byId(GAKKI) as HTMLSelectElement | null;
  const choice = [...(gakki?.options ?? [])].find(option => textOf(option) === TERM_LABELS[term])?.value;
  if (!nendo || !gakki || choice === undefined) throw layoutChanged('学生時間割表の年度と学期の欄');
  const wanted = year ?? Number(nendo.value);
  if (Number(nendo.value) !== wanted || gakki.value !== choice) {
    screen.fill(NENDO, String(wanted));
    screen.fill(GAKKI, choice);
    const search = screen.byId('funcForm:search');
    if (!search) throw layoutChanged('学生時間割表の「表示」のボタン');
    await screen.click(search);
  }
  // 別の年度や学期の表を、頼まれたものとして返さない。
  const matches = readTerms(screen.document).every(shown => shown.year === wanted && (term === 'all' || shown.term === TERM_LABELS[term]));
  if (!matches) throw layoutChanged(`${wanted} 年度の${term === 'all' ? '' : TERM_LABELS[term]}の時間割`);
  return readClasses(screen.document);
}

export function readTerms(document: Document): TimetableTerm[] {
  return termSections(document).map(({ section, ...term }) => {
    const total = [...section.querySelectorAll('.alignRight')].map(textOf).find(text => text.includes('合計単位'));
    return { ...term, credits: total ?? null };
  });
}

function termSections(document: Document): { year: number; term: string; section: Element }[] {
  const sections = [...document.querySelectorAll('fieldset.colGakki')].map(section => {
    const legend = /^(\d{4})年度\s*(\S+)$/.exec(textOf(section.querySelector('legend')));
    if (!legend || !section.querySelector('table.classTable')) throw layoutChanged('時間割の学期の表');
    return { year: Number(legend[1]), term: legend[2]!, section };
  });
  if (sections.length === 0) throw layoutChanged('時間割の学期の表');
  return sections;
}

export function readClasses(document: Document): TimetableClass[] {
  const classes = termSections(document).flatMap(({ section, year, term }) =>
    filledCells(section).map(info => ({ year, term, ...readSlot(info), ...readClass(info) }))
  );
  // 学期の表の外にも授業があれば、気づかずに落とさない。
  if (classes.length !== filledCells(document).length) throw layoutChanged('時間割の授業の学期');
  return classes;
}

const filledCells = (root: ParentNode) => [...root.querySelectorAll('.jugyo-info:not(.noClass)')];

function readSlot(info: Element): { day: string; period: number } {
  const cell = info.closest<HTMLTableCellElement>('td.colYobi');
  if (!cell) return { day: '', period: 0 };
  const day = /^([月火水木金土日])曜日$/.exec(textOf(cell.closest('table')?.querySelectorAll('thead th')[cell.cellIndex]))?.[1];
  const period = Number(textOf(cell.closest('tr')?.querySelector('.colJigen')).normalize('NFKC'));
  if (day === undefined || !(period >= 1)) throw layoutChanged('時間割の曜日と時限');
  return { day, period };
}

function readClass(info: Element): Omit<TimetableClass, 'year' | 'term' | 'day' | 'period'> {
  const name = textOf(info.querySelector('.fontB'));
  if (name === '') throw layoutChanged('時間割の授業名');
  const syllabusButton = [...info.querySelectorAll('button')].find(button => `${button.title}${button.textContent}`.includes('シラバス')) ?? null;
  const notes = [...info.classList].filter(state => !['jugyo-info', 'jugyo-normal'].includes(state)).map(state => (/error/i.test(state) ? 'エラー' : state));
  let code: string | null = null;
  let room: string | null = null;
  const teachers: string[] = [];
  for (const part of info.children) {
    const text = textOf(part);
    if (text === '' || part.matches('.fontB, .taniSu') || part.querySelector('button')) continue;
    if (part.classList.contains('sign')) notes.push(text);
    else if (part.querySelector(':scope > span')) room = text;
    else if (/^[0-9A-Z]{10}$/i.test(text)) code = text;
    else if (teachers.length === 0) teachers.push(...splitTeachers(text));
    else notes.push(text);
  }
  return { code, name, teachers, room, credits: textOf(info.querySelector('.taniSu')) || null, syllabusButton, notes };
}

/** ホームの画面では「／」で区切られる。 */
const splitTeachers = (text: string) => text.split('／').map(oneLine).filter(name => name !== '');

export interface Lesson {
  start: string | null;
  end: string | null;
  name: string;
  teachers: string[];
  room: string | null;
  notices: LessonNotice[];
  /** 見たことの無い印の文字。休講や補講の出方は未確認。 */
  notes: string[];
}

export interface LessonNotice {
  /** 「掲示」「授業評価回答」など。 */
  kind: string;
  name: string;
  /** YYYY-MM-DD。 */
  date: string | null;
  sender: string | null;
}

export interface Schedule {
  /** 画面の文字。「2026/12/24(木)」。 */
  dateText: string;
  allDay: string[];
  lessons: Lesson[];
}

/** ホームの、その日の予定。date は YYYY-MM-DD。 */
export async function openSchedule(screen: Screen, date: string): Promise<Schedule> {
  const wanted = date.replaceAll('-', '/');
  const dateInput = () => screen.document.querySelector('[id$="localDayDates_input"]')?.id;
  const isShown = () => textOf(screen.document.querySelector('.dateDisp')).startsWith(wanted);
  // 日付を変えると新しい中身が届く。前に開いた画面をそのまま読むと、古いおそれがある。
  if (dateInput() === undefined || isShown()) await screen.openHome();
  if (!isShown()) {
    const id = dateInput();
    if (id === undefined) throw layoutChanged('ホームの予定の日付の欄');
    await screen.pickDate(id, wanted);
  }
  if (!isShown()) throw layoutChanged(`ホームの ${date} の予定`);
  return readSchedule(screen.document);
}

export function readSchedule(document: Document): Schedule {
  const dateText = textOf(document.querySelector('.dateDisp'));
  const allDay = document.querySelector('#portalSchedule1');
  const byTime = document.querySelector('#portalSchedule2 .ui-dataview-content');
  if (dateText === '' || !allDay || !byTime) throw layoutChanged('ホームの予定');
  const rows = [...byTime.querySelectorAll('li.ui-dataview-row')];
  if (rows.length === 0 && !textOf(byTime).includes('予定はありません')) throw layoutChanged('ホームの時間別の予定');
  return { dateText, allDay: readAllDay(allDay), lessons: rows.map(readLesson) };
}

/** 予定があるときの構造は未確認なので、見出しとボタンのほかの文を、行ごとに返す。 */
function readAllDay(section: Element): string[] {
  const lines = remainingLines(section, 'h3, .ui-datalist-empty-message');
  if (lines.length === 0 && !section.querySelector('.ui-datalist-empty-message')) throw layoutChanged('ホームの終日の予定');
  return lines;
}

function readLesson(row: Element): Lesson {
  const [start = null, end = null] = [...row.querySelectorAll('.lessonHead .period')].map(textOf).filter(text => /^\d{1,2}:\d{2}$/.test(text));
  const title = row.querySelector('.lessonTitle');
  const notes = remainingLines(row, '.period, .lessonTitle, .lessonDetail, .lessonBtnArea, .lessonKeijiArea, .ui-message');
  // 授業でない予定の出方は未確認。文字だけは落とさない。
  const name = (title && (ownText(title) || textOf(title))) || notes.shift();
  if (!name) throw layoutChanged('ホームの予定の名前');
  if (title && ownText(title) !== '') notes.unshift(...[...title.children].map(visibleText).filter(text => text !== ''));
  const detail = row.querySelector('.lessonDetail');
  return {
    start,
    end,
    name,
    teachers: [...(detail?.querySelectorAll(':scope > p a') ?? [])].map(textOf).filter(text => text !== ''),
    room: textOf(detail?.querySelector(':scope > div')) || null,
    notices: [...row.querySelectorAll('.lessonKeijiArea p')].filter(line => line.querySelector('.textTitle')).map(readNotice),
    notes
  };
}

function readNotice(line: Element): LessonNotice {
  return {
    kind: textOf(line.querySelector('.signPortal')),
    name: visibleText(line.querySelector('.textTitle')!),
    date: textOf(line.querySelector('.textDate')).replaceAll('/', '-') || null,
    // 差出人は「[」「差出人」「]」の 3 つに分かれている。
    sender: [...line.querySelectorAll('.textFrom')].map(textOf).join('').replace(/^\[|\]$/g, '') || null
  };
}

/** 読み終えた部分、ボタン、隠れた印を除いて、残りの文を 1 行ずつ返す。 */
function remainingLines(element: Element, known: string): string[] {
  const rest = element.cloneNode(true) as Element;
  for (const part of rest.querySelectorAll(`${known}, button, script, .dispNone, .hiddenStyle`)) part.remove();
  return visibleText(rest).split('\n').map(oneLine).filter(line => line !== '');
}
