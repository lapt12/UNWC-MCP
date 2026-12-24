import type { AppContext } from '../context.ts';
import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, isUnseen, oneLine, readVisible, requireElement, textOf, visibleText, withDocument } from '../html/dom.ts';
import { collectForm } from '../html/form.ts';
import type { Page } from '../http/client.ts';
import { isSameOrigin, paths, stripToken } from '../http/urls.ts';
import { isFileUrl } from './attachments.ts';
import { contentState, CoursePages, findContent, parseJapanTime, sameName } from './contents.ts';
import type { Content } from './contents.ts';
import { parseContentInfo } from './info.ts';
import { toMobile } from './mobile.ts';

export interface BoardThread {
  id: string;
  title: string;
  /** 匿名なら「Anonymous User」。 */
  author: string;
  postedAt: string;
  replies: number;
  unreadReplies: number;
  unread: boolean;
  /** acs_ が付いたままの URL。道具の結果に出さない。 */
  url: string;
}

export interface BoardPage {
  name: string;
  page: number;
  pages: number;
  /** 画面に出る件数。実物に、並ぶスレッドより多いものがある (理由は未確認)。 */
  shownTotal: number;
  threads: BoardThread[];
  /** ページ送りのリンク。page を書き換えて使う。 */
  pageUrl: string | null;
}

export interface BoardThreadBody {
  title: string;
  /** 投稿と返信を、画面の順に続けた文。 */
  text: string;
  attachments: { name: string; url: string }[];
}

const BOARD_PATH = '/webclass/mbl.php/bbs';

export function parseBoardPage(html: string, url: string): Promise<BoardPage> {
  return withDocument(html, url, document => {
    const name = textOf(requireElement(document, '[data-role="header"] h1', '掲示板の名前'));
    const list = requireElement(document, '#thread_list', 'スレッドの一覧');
    const counts = /ページ\s*:\s*(\d+)\s*\/\s*(\d+)\s*質問\/テーマ数\s*:\s*(\d+)/.exec(textOf(document.querySelector('#page_info')));
    if (!counts) throw layoutChanged('掲示板のページ数と件数 (#page_info)');
    const [page, pages, shownTotal] = counts.slice(1).map(Number) as [number, number, number];

    const items = [...list.querySelectorAll('li')];
    const empty = items.length === 1 && !items[0]!.querySelector('a') && textOf(items[0]).includes('書き込みはありません');
    if (items.length === 0) throw layoutChanged('スレッドの一覧 (#thread_list li)');
    const pager = [...document.querySelectorAll('[data-role="footer"] a[href]')]
      .map(link => absoluteUrl(link, 'href'))
      .find(href => href !== undefined && new URL(href).pathname.startsWith(BOARD_PATH) && new URL(href).searchParams.has('page'));
    return { name, page, pages, shownTotal, threads: empty ? [] : items.map(readThread), pageUrl: pager ?? null };
  });
}

function readThread(item: Element): BoardThread {
  const link = item.querySelector('a[href*="showThread"]');
  const url = link ? absoluteUrl(link, 'href') : undefined;
  const id = url === undefined ? null : new URL(url).searchParams.get('thread_id');
  const heading = item.querySelector('h4');
  const count = item.querySelector('p.ui-li-count');
  const replies = /返信\s*:\s*(\d+)(?:\s*\(\s*\*\s*(\d+)\s*\))?/.exec(textOf(count));
  const lines = [...item.querySelectorAll('p')].filter(line => line !== count).map(textOf);
  const time = lines.map(parseJapanTime).find(value => value !== null);
  if (url === undefined || id === null || !heading || !replies || !time) throw layoutChanged('スレッドの題、日時、返信の数');
  const mark = heading.querySelector('font');
  const unread = textOf(mark) === '*';
  if (unread) mark!.remove();
  return {
    id,
    title: textOf(heading),
    author: lines.find(line => parseJapanTime(line) === null) ?? '',
    postedAt: time,
    replies: Number(replies[1]),
    unreadReplies: Number(replies[2] ?? 0),
    unread,
    url
  };
}

/**
 * スレッドの画面を読む。実物を見ていない (未確認) ので、投稿ごとに分けず、本文の領域の文をまとめて取る。
 * 一覧で見た題が画面に無ければ、別の画面とみなして止める。
 */
function parseBoardThread(
  html: string,
  url: string,
  { title, author }: Pick<BoardThread, 'title' | 'author'>,
  isFile: (url: URL) => boolean
): Promise<BoardThreadBody> {
  return withDocument(html, url, document => {
    const content = requireElement(document, '[data-role="content"]', 'スレッドの本文');
    const compact = (text: string) => text.replace(/\s+/g, '');
    // 題が長いと一覧で省略されるかもしれない (未確認)。
    const expected = compact(title).replace(/(?:\.{3}|…)$/, '');
    const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5')];
    if (!headings.some(heading => compact(textOf(heading)).includes(expected))) throw layoutChanged('スレッドの題');

    content.querySelector('#postMessage')?.remove();
    // 添付のリンクがボタンの形でも落とさないよう、ボタンを消す前に集める。
    const attachments = [...content.querySelectorAll('a[href]')].flatMap(link => {
      const href = absoluteUrl(link, 'href');
      if (href === undefined || !isFile(new URL(href)) || isUnseen(link, content)) return [];
      return [{ name: oneLine(readVisible(link).text), url: stripToken(href) }];
    });
    // 書き込みの欄と操作のボタンは、投稿ではない。
    for (const part of content.querySelectorAll('#pageReport, input, textarea, select, button, a[data-role="button"], [data-role="navbar"]')) part.remove();
    const text = visibleText(content);
    // 題、投稿者、日時だけなら、投稿の文を読めていない。
    const rest = compact(text)
      .replace(expected, '')
      .replaceAll(compact(author), '')
      .replace(/\d{4}[-/]\d{2}[-/]\d{2}\d{2}:\d{2}(?::\d{2})?/g, '');
    if (attachments.length === 0 && rest === '') throw layoutChanged('投稿の文');
    return { title, text, attachments };
  });
}

type BoardContext = Pick<AppContext, 'config' | 'material'>;

/** 掲示板の、指定したページを開く。開くたびに利用回数が増える。 */
export async function openBoard(ctx: BoardContext, courseId: string, contentsId: string, page = 1): Promise<BoardPage> {
  // 掲示板も、同じセッションで授業に入ってから開く。名前の照合に使う一覧も、そのとき取り直したものになる。
  const content = findContent(await new CoursePages(ctx.material).get(courseId), contentsId);
  // ほかの種類は、開くだけで受験が始まることがある。
  if (content.kind !== '掲示板') {
    throw new UnwcError('VALIDATION', `「${content.name}」の種類は「${content.kind}」で、掲示板ではないので開かない。`, 'webclass_get_course で掲示板の contents_id を確かめる。');
  }
  if (contentState(content) !== 'open') throw new UnwcError('NOT_AVAILABLE', `掲示板「${content.name}」は、今は開けない。`, 'webclass_get_course で利用できる期間を確かめる。');

  const landed = await ctx.material.get(paths.openContent(contentsId), { openContent: true });
  const opened = await enterBoard(ctx, await toMobile(ctx.material, landed), content);
  const board = await parseBoardPage(opened.html, opened.url);
  if (!isNamed(board.name, content)) throw wrongContent();
  return page === 1 ? board : turnPage(ctx, board, page);
}

async function turnPage(ctx: BoardContext, board: BoardPage, page: number): Promise<BoardPage> {
  if (page > board.pages) throw new UnwcError('VALIDATION', `page は ${board.pages} 以下にする。`);
  if (board.pageUrl === null) throw layoutChanged('ページ送りのリンク');
  const url = new URL(board.pageUrl);
  url.searchParams.set('page', String(page));
  const response = await ctx.material.get(url.href);
  const turned = await parseBoardPage(response.html, response.url);
  if (turned.page !== page) throw layoutChanged(`掲示板の ${page} ページ目`);
  return turned;
}

/** 説明文などがある掲示板は、説明画面で止まる (資料での実物から。掲示板では未確認)。 */
async function enterBoard(ctx: BoardContext, page: Page, content: Content): Promise<Page> {
  if (isBoard(page)) return page;
  if (!/\bid=["']?ContentInfo\b/.test(page.html)) throw notBoard();
  const info = await parseContentInfo(page.html, page.url);
  // 同じセッションで前に開いた資料の説明が出ることがある。
  if (!isNamed(info.name, content)) throw wrongContent();
  if (!info.startable || info.requiresPassword) {
    throw new UnwcError('NOT_AVAILABLE', `掲示板「${content.name}」は、開始できないか、パスワードが要る。`, 'ブラウザーで開く。');
  }
  const submission = await withDocument(page.html, page.url, document => {
    const next = requireElement(document, 'input[name="next"]', '開始のボタン');
    return collectForm(next.closest('form')!, { submitter: next });
  });
  const started = await toMobile(ctx.material, await ctx.material.post(submission.url, submission.body, { openContent: true }));
  if (!isBoard(started)) throw notBoard();
  return started;
}

/** スレッドを一覧から探して開く。別の掲示板や、消えたスレッドの URL を組み立てないため。 */
export async function readBoardThread(ctx: BoardContext, courseId: string, contentsId: string, threadId: string): Promise<BoardThread & BoardThreadBody> {
  const first = await openBoard(ctx, courseId, contentsId);
  let thread = first.threads.find(({ id }) => id === threadId);
  for (let page = 2; !thread && page <= first.pages; page++) {
    thread = (await turnPage(ctx, first, page)).threads.find(({ id }) => id === threadId);
  }
  if (!thread) throw new UnwcError('NOT_FOUND', 'この掲示板に、その thread_id のスレッドが無い。', 'webclass_list_board_threads で thread_id を確かめる。');

  const response = await ctx.material.get(thread.url);
  if (!new URL(response.url).pathname.startsWith(`${BOARD_PATH}/showThread`)) throw notBoard();
  // webclass_download_file が受け付けない形の添付も、あることは伝える。添付の URL の形は未確認。
  const isFile = (url: URL) => isFileUrl(url, ctx.config) || (isSameOrigin(url, ctx.config) && /down|attach/i.test(url.pathname));
  return { ...thread, ...(await parseBoardThread(response.html, response.url, thread, isFile)) };
}

function isBoard(page: Page): boolean {
  return new URL(page.url).pathname.startsWith(BOARD_PATH);
}

/** リンク教材の名前に付く (link) は、移った先の画面に出ないかもしれない (未確認)。 */
function isNamed(shown: string, content: Content): boolean {
  const plain = (name: string) => oneLine(name).replace(/\s*\(link\)$/, '');
  return sameName(plain(shown), plain(content.name));
}

function wrongContent(): UnwcError {
  return new UnwcError('UNSUPPORTED_PAGE', '開いた画面の教材名が、教材一覧と違うので、内容を捨てた。', 'ブラウザーで掲示板を開く。');
}

function notBoard(): UnwcError {
  return new UnwcError('UNSUPPORTED_PAGE', '掲示板でない画面が開いたので、内容を捨てた。', 'ブラウザーで掲示板を開く。');
}
