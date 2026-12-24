import { layoutChanged, UnwcError } from '../errors.ts';
import { oneLine, ownText, requireElement, textOf, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { paths } from '../http/urls.ts';

export interface CourseSlot {
  /** 「月」など。表の見出しから「曜日」を除く。 */
  day: string;
  period: number;
}

export interface Course {
  id: string;
  name: string;
  /** 時間割の枠。その他のコースでは空。 */
  slots: CourseSlot[];
  /** その他のコースの分類名。 */
  category?: string;
  /** 「2026 後期」など。その他のコースだけ。 */
  term?: string;
  memo?: string;
  /** 「締切が近い課題があります。」「新着メッセージ(1)」などの印。 */
  notices: string[];
}

export interface TopPage {
  /** 表示中の年度。西暦 4 桁か all。 */
  year: string;
  /** 表示中の学期。1、2、all など。 */
  semester: string;
  semesterLabel: string;
  timetable: Course[];
  others: Course[];
}

const COURSE_LINK = 'a[href*="/course.php/"][href*="/login"]';

/** 授業 ID は「年度 + UNIPA の授業コード + 4 桁」(本物で確かめた)。合わない ID では null。 */
export function courseCodeOf(courseId: string): string | null {
  return /^20\d{2}([0-9A-Z]{10})\d{4}$/.exec(courseId)?.[1] ?? null;
}

export function parseTopPage(html: string, url: string): Promise<TopPage> {
  return withDocument(html, url, document => {
    const condition = requireElement(document, 'form[name="condition"]', '年度と学期');
    const year = selectedOption(condition, 'year');
    const semester = selectedOption(condition, 'semester');

    const table = document.querySelector('#schedule-table');
    const list = document.querySelector('#courses_list_left');
    const timetable = table ? readTimetable(table) : new Map<string, Course>();
    const others = new Map<string, Course>();
    for (const item of list?.querySelectorAll('ul.courseList > li') ?? []) {
      const course = readOtherCourse(item);
      if (course && !timetable.has(course.id)) others.set(course.id, course);
    }
    // 上の 2 か所に無い授業のリンクを落とさない。スマートフォン用の一覧は同じ授業なので、ID で重複を除く。
    for (const link of document.querySelectorAll(COURSE_LINK)) {
      const course = readCourseLink(link);
      if (course && !timetable.has(course.id) && !others.has(course.id)) others.set(course.id, course);
    }
    if (!table && !list && others.size === 0) throw layoutChanged('時間割 (#schedule-table) とコースの一覧 (#courses_list_left)');

    return {
      year: year.value,
      semester: semester.value,
      semesterLabel: textOf(semester),
      timetable: [...timetable.values()],
      others: [...others.values()]
    };
  });
}

/**
 * トップを取る。年度か学期を指定したときは、表示を切り替えて読み、元に戻す。
 * 選んだ値はセッションに残り、その後のトップも切り替わったままになるので、必ず戻す。
 */
export async function fetchTopPage(client: WebClassClient, wanted: { year?: string; semester?: string } = {}): Promise<TopPage> {
  const current = await getTopPage(client, paths.top);
  const year = wanted.year ?? current.year;
  const semester = wanted.semester ?? current.semester;
  if (year === current.year && semester === current.semester) return current;
  try {
    const page = await getTopPage(client, paths.topOf(year, semester));
    // 選べない年度や学期で切り替わらなければ、別の学期の授業を返さずに止める。
    if (page.year !== year || page.semester !== semester) {
      throw new UnwcError('NOT_AVAILABLE', `表示を ${year} 年度、学期 ${semester} に切り替えられなかった。`, 'ブラウザーのトップの画面で、選べる年度と学期を確かめる。');
    }
    return page;
  } finally {
    await client.get(paths.topOf(current.year, current.semester)).catch(() => console.error('unwc-mcp: 表示する学期を元に戻せなかった'));
  }
}

async function getTopPage(client: WebClassClient, path: string): Promise<TopPage> {
  const page = await client.get(path);
  return parseTopPage(page.html, page.url);
}

function selectedOption(form: Element, name: string): HTMLOptionElement {
  const select = requireElement(form, `select[name="${name}"]`, name === 'year' ? '年度' : '学期') as HTMLSelectElement;
  const option = select.options[select.selectedIndex];
  if (!option) throw layoutChanged(`選ばれている値 (${name})`);
  return option;
}

function readTimetable(table: Element): Map<string, Course> {
  const headers = [...table.querySelectorAll('thead th')].map(header => textOf(header).replace(/曜日$/, ''));
  const rows = [...table.querySelectorAll('tbody tr[data-class_order]')];
  if (headers.length < 2 || rows.length === 0) throw layoutChanged('時間割の見出しと行');
  const courses = new Map<string, Course>();
  for (const row of rows) {
    const period = Number(row.getAttribute('data-class_order'));
    [...row.children].forEach((cell, column) => {
      for (const link of cell.querySelectorAll(COURSE_LINK)) {
        const found = readCourseLink(link);
        const day = headers[column];
        if (!found) continue;
        if (!day || !Number.isInteger(period)) throw layoutChanged('時間割の曜日と時限');
        const course = courses.get(found.id) ?? found;
        course.slots.push({ day, period });
        courses.set(course.id, course);
      }
    });
  }
  return courses;
}

function readOtherCourse(item: Element): Course | undefined {
  const link = item.querySelector(`.course-title ${COURSE_LINK}`);
  const course = link && readCourseLink(link);
  if (!course) return undefined;
  const headings: string[] = [];
  for (let level = item.parentElement?.closest('li'); level; level = level.parentElement?.closest('li')) {
    const heading = [...level.children].find(child => child.matches('h4.courseTree-levelTitle, .title'));
    if (heading) headings.unshift(textOf(heading));
  }
  // 「2026 後期 - -」の形。末尾の - は、曜日と時限が無い印と思われる (未確認)。
  const term = textOf(item.querySelector('.course-info')).replace(/(?:\s*-)+$/, '');
  const memo = textOf(item.querySelector('.course-memo'));
  return {
    ...course,
    ...(headings.length > 0 && { category: headings.join(' > ') }),
    ...(term !== '' && { term }),
    ...(memo !== '' && { memo })
  };
}

function readCourseLink(link: Element): Course | undefined {
  const id = /\/course\.php\/([^/?]+)\/login/.exec(link.getAttribute('href') ?? '')?.[1];
  if (id === undefined) return undefined;
  // 子要素は新着などの印なので、名前に混ぜない。スマートフォン用の一覧では、名前が h4 に入る。
  const label = link.querySelector('h4') ? textOf(link.querySelector('h4')) : ownText(link);
  let name = label.replace(/^»\s*/, '');
  if (name.endsWith(`(${id})`)) name = name.slice(0, -id.length - 2);
  if (name === '') throw layoutChanged('授業名');
  const notices = [...link.querySelectorAll('.course-contents-info, .course-new-message, div:not(.list-group-item-text)')]
    .map(textOf)
    .filter(text => text !== '');
  return { id, name: oneLine(name), slots: [], notices: [...new Set(notices)] };
}
