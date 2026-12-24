import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, isUnseen, oneLine, readVisible, requireElement, textOf, visibleText, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { stripToken } from '../http/urls.ts';
import { parseJapanTime } from './contents.ts';
import { isShowImage, noteShowImages } from './materials.ts';

export interface Announcement {
  id: string;
  title: string;
  /** 授業名か「システム管理者」など。 */
  from: string;
  /** 授業からのお知らせなら、その授業。 */
  courseId: string | null;
  date: string;
  /** 公開期限。無ければ null。 */
  expires: string | null;
  markedUnread: boolean;
}

export interface AnnouncementPage {
  announcements: Announcement[];
  page: number;
  pageCount: number;
  total: number;
}

export interface AnnouncementBody {
  text: string;
  /** 本文の中のリンク、添付、画像。 */
  links: { name: string; url: string }[];
}

const LIST = '/webclass/information.php/';
const postPath = (id: string) => `${LIST}post/${id}/`;
const TITLE = 'a.title[href*="/information.php/post/"]';

export function parseAnnouncementList(html: string, url: string): Promise<AnnouncementPage> {
  return withDocument(html, url, document => {
    const list = document.querySelector('ul.info-list');
    // 0 件の画面は、公開されているコードにある形 (未確認)。
    if (document.querySelector('div.empty') && !document.querySelector(TITLE)) return { announcements: [], page: 1, pageCount: 1, total: 0 };
    if (!list) throw layoutChanged('お知らせの一覧 (ul.info-list)');

    // 「ページ 1 / 2 ( No.1 - No.30 : 全 45 件)」
    const head = textOf(list.querySelector('li.head'));
    const total = Number(/全\s*(\d+)\s*件/.exec(head)?.[1] ?? Number.NaN);
    const [, page, pageCount] = (/ページ\s*(\d+)\s*\/\s*(\d+)/.exec(head) ?? []).map(Number);
    const announcements = [...list.children].filter(item => !item.classList.contains('head')).map(readAnnouncement);
    if (total === 0 && announcements.length === 0) return { announcements, page: 1, pageCount: 1, total };

    const [, first, last] = (/No\.\s*(\d+)\s*-\s*No\.\s*(\d+)/.exec(head) ?? []).map(Number);
    if (page === undefined || pageCount === undefined || first === undefined || last === undefined || Number.isNaN(total)) {
      throw layoutChanged('お知らせのページと件数 (li.head)');
    }
    if (announcements.length !== last - first + 1) throw layoutChanged(`お知らせの一部 (${last - first + 1} 件のうち ${announcements.length} 件)`);
    return { announcements, page, pageCount, total };
  });
}

function readAnnouncement(item: Element): Announcement {
  const link = requireElement(item, TITLE, 'お知らせの題');
  const id = /\/post\/(\d+)/.exec(link.getAttribute('href') ?? '')?.[1];
  const title = textOf(link);
  // 「架空学概論(1X)(<授業 ID>) - 2026/04/01 09:00 - 公開期限 : 2026/05/01 09:00」。実物では .date は空。
  const info = /^(.*?)\s*-\s*(\d{4}\/\d\d?\/\d\d? \d\d?:\d\d)(.*)$/.exec(textOf(item.querySelector('.exhibitionInfo')));
  const date = parseJapanTime(info?.[2] ?? '');
  if (id === undefined || title === '' || !info || date === null) throw layoutChanged('お知らせの題、差出人、日付');
  const rest = info[3]!.replace(/^[\s-]+/, '');
  const expires = parseJapanTime(/公開期限\s*[:：]\s*(\d{4}\/\d\d?\/\d\d? \d\d?:\d\d)/.exec(rest)?.[1] ?? '');
  // 期限があるのに「無い」と答えないように止める。
  if (rest !== '' && expires === null) throw layoutChanged('お知らせの公開期限');
  const course = /^(.*?)\s*\(((?:20\d{2}[0-9A-Z]{14})|[0-9a-f]{32})\)$/.exec(info[1]!);
  return {
    id,
    title,
    from: course?.[1] ?? info[1]!,
    courseId: course?.[2] ?? null,
    date,
    expires,
    markedUnread: link.classList.contains('unread')
  };
}

export async function fetchAnnouncements(top: WebClassClient, page = 1): Promise<AnnouncementPage> {
  const response = await top.get(page === 1 ? LIST : `${LIST}?page=${page}`);
  const result = await parseAnnouncementList(response.html, response.url);
  if (result.page !== page) {
    throw new UnwcError('NOT_FOUND', `お知らせの ${page} ページ目は無い (全 ${result.pageCount} ページ)。`, 'page を変えて呼び直す。');
  }
  return result;
}

/**
 * 本文の画面の実物は無い (未確認)。一覧と同じ外枠 (div.content > div.infopkg) に入ると考えて読む。
 * 外枠の中の文字をそのまま返すので、題や日付も文に混ざる。
 */
export function parseAnnouncementBody(html: string, url: string): Promise<AnnouncementBody> {
  return withDocument(html, url, document => {
    // 無い番号や公開期限の過ぎた番号で、一覧が出たとき。
    if (document.querySelector('ul.info-list')) throw notFound();
    const frame = document.querySelector('div.infopkg') ?? document.querySelector('div.content');
    if (!frame) throw layoutChanged('お知らせの本文 (div.infopkg)');
    noteShowImages(frame);
    const links: AnnouncementBody['links'] = [];
    for (const element of frame.querySelectorAll('a[href], img[src]')) {
      const target = linkTarget(element);
      if (target === undefined || isUnseen(element, frame)) continue;
      const link = { name: oneLine(readVisible(element).text) || (element.getAttribute('alt') ?? ''), url: target };
      if (!links.some(known => known.url === link.url)) links.push(link);
    }
    const text = visibleText(frame);
    if (text === '' && links.length === 0) throw layoutChanged('お知らせの本文 (空だった)');
    return { text, links };
  });
}

function linkTarget(element: Element): string | undefined {
  if (element.localName === 'img') return webUrl(absoluteUrl(element, 'src'));
  // 一覧の画面のスクリプトにある filedownload('<URL>')。本文の添付が使うかは未確認。
  const script = `${element.getAttribute('href')} ${element.getAttribute('onclick') ?? ''}`;
  const download = /filedownload\(\s*['"]([^'"]+)['"]/.exec(script)?.[1];
  return webUrl(download === undefined ? absoluteUrl(element, 'href') : URL.parse(download, element.baseURI)?.href);
}

function webUrl(url: string | undefined): string | undefined {
  return url !== undefined && /^https?:/.test(url) && !isShowImage(url) ? stripToken(url) : undefined;
}

/** 本文を開く。既読になりうる。 */
export async function fetchAnnouncementBody(top: WebClassClient, id: string): Promise<AnnouncementBody> {
  const response = await top.get(postPath(id));
  if (!new URL(response.url).pathname.startsWith(postPath(id))) throw notFound();
  return parseAnnouncementBody(response.html, response.url);
}

function notFound(): UnwcError {
  return new UnwcError('NOT_FOUND', 'そのお知らせを開けず、別のページが出た。', 'webclass_list_announcements で announcement_id を確かめる。');
}
