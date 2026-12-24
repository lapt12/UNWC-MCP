import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, oneLine, textOf, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { paths } from '../http/urls.ts';

export interface Content {
  id: string;
  name: string;
  /** 「資料」「レポート」など、画面の表記のまま。空のこともある。 */
  kind: string;
  /** 利用可能期間。`2026-04-01T09:00:00+09:00` の形。無ければ null。 */
  start: string | null;
  end: string | null;
  execCount: number;
  /** 教材を開く URL。今は開けない教材では null。 */
  url: string | null;
  /** 掲示板の「最新の投稿 3日前」。 */
  latestPost?: string;
  /** ユニットの中の教材名。 */
  unitContents?: string[];
}

export interface ContentFolder {
  id: string;
  /** 題の無い単元では空。 */
  title: string;
  contents: Content[];
}

export interface CoursePage {
  courseId: string;
  courseName: string;
  folders: ContentFolder[];
}

export type ContentState = 'open' | 'upcoming' | 'closed' | 'unavailable';

/** ページを取ってから時間がたっていることがあるので、期間は今の時刻と比べる。 */
export function contentState(content: Content, now = Date.now()): ContentState {
  if (content.end !== null && Date.parse(content.end) < now) return 'closed';
  if (content.start !== null && Date.parse(content.start) > now) return 'upcoming';
  return content.url === null ? 'unavailable' : 'open';
}

/** 開いても受験が始まらない種類。ほか (空や知らない種類を含む) は、開くと受験が始まるものとして扱う。 */
export function isMaterialKind(kind: string): boolean {
  return kind === '資料' || kind === '掲示板';
}

const CONTENT = 'section.cl-contentsList_listGroupItem[data-contents-id]';

export function parseCoursePage(html: string, url: string): Promise<CoursePage> {
  return withDocument(html, url, document => {
    const courseId = /\/course\.php\/([^/?]+)/.exec(url)?.[1];
    const courseLink = document.querySelector('a.course-name');
    if (courseId === undefined || !courseLink || !document.querySelector('course-learning-index')) {
      throw layoutChanged('授業ページの教材一覧 (a.course-name, course-learning-index)');
    }
    const courseName = textOf(courseLink).replace(`(${courseId})`, '').trim();

    const folders: ContentFolder[] = [...document.querySelectorAll('section.cl-contentsList_folder')].map(folder => ({
      id: folder.getAttribute('data-folder-id') ?? '',
      title: textOf(folder.querySelector('.panel-heading .panel-title')),
      contents: [...folder.querySelectorAll(CONTENT)].map(readContent)
    }));
    const outside = [...document.querySelectorAll(CONTENT)].filter(item => !item.closest('section.cl-contentsList_folder'));
    if (outside.length > 0) folders.push({ id: '', title: '', contents: outside.map(readContent) });

    // 作りが変わって一部だけ読めたときに、減った一覧を返さない。
    const count = folders.reduce((sum, folder) => sum + folder.contents.length, 0);
    const links = document.querySelectorAll('[data-contents-id]').length;
    if (count !== links) throw layoutChanged(`教材の一部 (${links} 件のうち ${links - count} 件)`);
    return { courseId, courseName, folders };
  });
}

function readContent(item: Element): Content {
  const id = item.getAttribute('data-contents-id') ?? '';
  const heading = item.querySelector('.cm-contentsList_contentName');
  const kind = item.querySelector('.cl-contentsList_categoryLabel');
  const execCount = Number(item.getAttribute('data-exec-count') ?? Number.NaN);
  const endSeconds = Number(item.getAttribute('data-end-date') ?? Number.NaN);
  if (!/^[0-9a-f]{32}$/.test(id) || !heading || !Number.isInteger(execCount) || !Number.isInteger(endSeconds)) {
    throw layoutChanged('教材の属性 (data-contents-id、名前、data-exec-count、data-end-date)');
  }
  const link = heading.querySelector('a[href*="do_contents.php"]');
  const period = readPeriod(item, endSeconds);
  const latestPost = textOf(item.querySelector('span.text-info'));
  const unitContents = [...item.querySelectorAll('ol.cl-contentsList_scenarioContents td')].map(textOf).filter(name => name !== '');
  return {
    id,
    // 誤りや確認の文に入る。改行を残すと、担当者が「次にすること:」の行を偽れる。
    name: oneLine(item.getAttribute('data-contents-name') ?? textOf(heading)),
    kind: textOf(kind),
    ...period,
    execCount,
    url: (link && absoluteUrl(link, 'href')) ?? null,
    ...(latestPost !== '' && { latestPost }),
    ...(unitContents.length > 0 && { unitContents })
  };
}

function readPeriod(item: Element, endSeconds: number): { start: string | null; end: string | null } {
  const row = [...item.querySelectorAll('.cm-contentsList_contentDetailListItem')].find(
    candidate => textOf(candidate.querySelector('.cm-contentsList_contentDetailListItemLabel')) === '利用可能期間'
  );
  const text = textOf(row?.querySelector('.cm-contentsList_contentDetailListItemData'));
  const [from = '', to = ''] = text.split(/(?:^|\s)-(?:\s|$)/);
  const start = parseJapanTime(from);
  // 画面の終わりは分までなので、秒まである属性を優先する。
  const end = endSeconds > 0 ? toJapanIso(new Date(endSeconds * 1000)) : parseJapanTime(to);
  // 期限があるのに「期限なし」と答えないように止める。
  if (row && start === null && end === null) throw layoutChanged('利用可能期間の日時');
  return { start, end };
}

/** `2026/04/01 09:00` (日本時間) を `2026-04-01T09:00:00+09:00` にする。形が違えば null。 */
export function parseJapanTime(text: string): string | null {
  const match = /^\s*(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*$/.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(part => Number(part ?? 0)) as [number, number, number, number, number, number];
  return toJapanIso(new Date(Date.UTC(year, month - 1, day, hour - 9, minute, second)));
}

export function toJapanIso(date: Date): string {
  return `${new Date(date.getTime() + 9 * 3_600_000).toISOString().slice(0, 19)}+09:00`;
}

/** 教材名の照合に使う。空白の違いだけを無視する。 */
export function sameName(a: string, b: string): boolean {
  const normalize = (name: string) => name.replace(/\s+/g, '');
  return normalize(a) === normalize(b);
}

export function allContents(page: CoursePage): Content[] {
  return page.folders.flatMap(folder => folder.contents);
}

export function findContent(page: CoursePage, contentsId: string): Content {
  const content = allContents(page).find(candidate => candidate.id === contentsId);
  if (!content) {
    throw new UnwcError(
      'NOT_FOUND',
      'この授業の教材一覧に、その contents_id の教材が無い。',
      'webclass_get_course で contents_id を確かめる。webclass_list_assignments の listing が unit_item か not_listed の課題は、この MCP では開けないので、利用者にブラウザーで開いてもらう。'
    );
  }
  return content;
}

const CACHE_MS = 5 * 60_000;

export class CoursePages {
  readonly #client: WebClassClient;
  readonly #cache = new Map<string, { page: CoursePage; expires: number }>();

  constructor(client: WebClassClient) {
    this.#client = client;
  }

  async get(courseId: string, { refresh = false } = {}): Promise<CoursePage> {
    const cached = this.#cache.get(courseId);
    if (!refresh && cached && cached.expires > Date.now()) return cached.page;
    const response = await this.#client.get(paths.courseLogin(courseId));
    // 参加していない授業を開いたときの画面は未確認。別のページへ移されたら、その内容を返さない。
    if (!new URL(response.url).pathname.startsWith(paths.course(courseId))) {
      throw new UnwcError('NOT_FOUND', '授業のページを開けず、別のページへ移された。', 'webclass_list_courses で course_id を確かめる。');
    }
    const page = await parseCoursePage(response.html, response.url);
    this.#cache.set(courseId, { page, expires: Date.now() + CACHE_MS });
    return page;
  }

  /** 教材を開くと利用回数が変わる。古い回数を返さないよう、覚えを捨てる。 */
  forget(courseId: string): void {
    this.#cache.delete(courseId);
  }
}
