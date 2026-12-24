import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, isUnseen, oneLine, readVisible, requireElement, textOf, visibleText, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { stripToken } from '../http/urls.ts';
import { parseJapanTime } from './contents.ts';
import { isShowImage, noteShowImages } from './materials.ts';

export type MessageBox = 'inbox' | 'outbox' | 'trash';

const BOXES: Record<MessageBox, { mode: string; title: string }> = {
  inbox: { mode: 'inbox', title: '受信箱' },
  outbox: { mode: 'outbox', title: '送信済箱' },
  trash: { mode: 'recyclebox', title: 'ゴミ箱' }
};

/** 旧版の一覧 (msg_editor.php) と、スマートフォン用の一覧 (mbl.php) の 1 ページの件数。 */
const PAGE_SIZE = 30;
const MOBILE_PAGE_SIZE = 10;
const MOBILE_PER_PAGE = PAGE_SIZE / MOBILE_PAGE_SIZE;

export interface MessageSummary {
  id: string;
  subject: string;
  from: string | null;
  fromId: string | null;
  to: string | null;
  /** 日本時間の ISO 8601。スマートフォン用の一覧には年が無いので null。 */
  date: string | null;
  /** 画面のままの日付。 */
  dateText: string;
  hasAttachment: boolean | null;
  course: string | null;
  preview: string | null;
  /** 行に、空でない印があるか。 */
  marked: boolean;
}

export interface MessagePage {
  messages: MessageSummary[];
  page: number;
  totalPages: number;
  /** 分からなければ null。 */
  total: number | null;
}

export interface MessageBody {
  subject: string | null;
  from: string | null;
  to: string | null;
  date: string | null;
  /** 本文のほかに画面に出ている文字 (件名、差出人、日付など)。 */
  header: string;
  body: string;
  links: { name: string; url: string }[];
  attachments: { name: string; url: string }[];
}

/** 旧版の一覧。行の数を num_cboxes と比べ、「0 件」と「読めなかった」を分ける。 */
export function parseMessageTable(html: string, url: string, box: MessageBox): Promise<MessagePage> {
  return withDocument(html, url, document => {
    const { mode, title } = BOXES[box];
    if (![...document.querySelectorAll('h3')].some(heading => textOf(heading) === title)) throw layoutChanged(`「${title}」の見出し`);
    const count = document.querySelector('input[name="num_cboxes"]')?.getAttribute('value');
    const table = document.querySelector('table#MsgListTable');
    if (!table) {
      // 1 通も無いときの画面は未確認。その箱の画面だと分かり、行があるしるしも無いときだけ 0 件とみなす。
      const action = document.querySelector('form[name="condition"]')?.getAttribute('action') ?? '';
      const isBox = new URLSearchParams(action.split('?')[1]).get('msgappmode') === mode;
      if (isBox && Number(count ?? 0) === 0 && !document.querySelector('a[href*="uomsgid="]')) return { messages: [], page: 1, totalPages: 1, total: 0 };
      throw layoutChanged('メッセージの一覧 (#MsgListTable)');
    }

    const headings = [...table.querySelectorAll('thead th')].map(heading => textOf(heading).replace(/[▲▼\s]/g, ''));
    const column = (name: string) => headings.indexOf(name);
    if (column('件名') < 0 || column('日付') < 0 || (column('宛先') < 0 && (box === 'outbox' || column('差出人') < 0))) throw layoutChanged('メッセージの一覧の見出し');

    const rows = [...table.querySelectorAll('tbody tr')].filter(row => row.querySelector('a[href*="uomsgid="]'));
    if (count === null || count === undefined || Number(count) !== rows.length) throw layoutChanged('メッセージの件数');

    const pager = /(\d+)\s*\/\s*(\d+)/.exec(textOf(document.querySelector('input[name="pagejumpto"]')?.closest('td')));
    if (!pager) throw layoutChanged('メッセージのページ数');
    const totalPages = Number(pager[2]);
    // 2 ページ目からは別の一覧で読む。1 ページの件数が違うと、抜けや重なりが出る。
    if (Number(pager[1]) !== 1 || (totalPages > 1 && rows.length !== PAGE_SIZE)) throw layoutChanged('1 ページの件数');

    const messages = rows.map((row): MessageSummary => {
      const cells = row.querySelectorAll(':scope > td');
      if (cells.length !== headings.length) throw layoutChanged('メッセージの行');
      const cell = (name: string) => cells[column(name)];
      const text = (name: string) => (cell(name) ? textOf(cell(name)) : null);
      const link = cell('件名')!.querySelector('a[href*="uomsgid="]');
      if (!link) throw layoutChanged('メッセージの件名のリンク');
      const dateText = text('日付')!;
      const date = parseJapanTime(dateText.replace(/^(?=\d{2}\/)/, '20'));
      if (date === null) throw layoutChanged('メッセージの日付');
      const attachment = cell('添付ファイル');
      return {
        id: messageIdOf(link),
        ...subjectOf(link, 'font[color="red"]'),
        from: text('差出人'),
        fromId: text('ユーザID') || null,
        to: text('宛先'),
        date,
        dateText,
        // 添付のある行の実物は未確認。空でなければ、あるとみなす。
        hasAttachment: attachment ? textOf(attachment) !== '' || attachment.querySelector('img, a') !== null : null,
        course: null,
        preview: null
      };
    });
    return { messages, page: 1, totalPages, total: totalPages <= 1 ? messages.length : null };
  });
}

/** スマートフォン用の一覧。受信箱のほかの箱の実物は未確認。 */
export function parseMobileMessages(html: string, url: string, box: MessageBox): Promise<MessagePage> {
  return withDocument(html, url, document => {
    const list = requireElement(document, 'ul[data-role="listview"]', 'メッセージの一覧');
    const isInbox = textOf(list.querySelector('[data-role="list-divider"]')).startsWith('受信');
    if (isInbox !== (box === 'inbox')) throw layoutChanged(`「${BOXES[box].title}」の見出し`);
    const pager = [...document.querySelectorAll('p')].map(p => /^(\d+)\s*\/\s*(\d+)\s*ページ\s*（全\s*(\d+)\s*件）$/.exec(textOf(p))).find(Boolean);
    if (!pager) throw layoutChanged('メッセージのページ数');
    const [page, totalPages, total] = pager.slice(1).map(Number) as [number, number, number];

    const messages = [...list.querySelectorAll('li a[href*="uomsgid="]')].map((link): MessageSummary => {
      const heading = requireElement(link, 'h3', 'メッセージの件名');
      const dateText = textOf(requireElement(link, 'p.ui-li-aside', 'メッセージの日付'));
      const [preview, person] = link.querySelectorAll('p:not(.ui-li-aside)');
      if (!preview || !person) throw layoutChanged('メッセージの行');
      const course = textOf(person.querySelector('span'));
      const name = oneLine(textOf(person).slice(0, textOf(person).length - course.length));
      return {
        id: messageIdOf(link),
        ...subjectOf(heading, 'span[style*="red"]'),
        // ほかの箱で出る名前が、差出人か宛先かは未確認。
        from: box === 'inbox' ? name : null,
        fromId: null,
        to: null,
        date: null,
        dateText,
        hasAttachment: null,
        course: course.replace(/^\((.*)\)$/, '$1') || null,
        preview: visibleText(preview)
      };
    });
    const expected = Math.min(MOBILE_PAGE_SIZE, total - (page - 1) * MOBILE_PAGE_SIZE);
    if (totalPages !== Math.max(1, Math.ceil(total / MOBILE_PAGE_SIZE)) || (page <= totalPages && messages.length !== expected)) {
      throw layoutChanged('メッセージの件数');
    }
    return { messages, page, totalPages, total };
  });
}

function messageIdOf(link: Element): string {
  const id = new URLSearchParams(link.getAttribute('href')?.split('?')[1]).get('uomsgid');
  if (id === null || !/^[0-9a-f]{32}$/.test(id)) throw layoutChanged('メッセージの ID');
  return id;
}

/** 件名の前に赤い印の欄がある。既読では空白だけなので、要素の有無でなく中身を見る。 */
function subjectOf(element: Element, markSelector: string): { subject: string; marked: boolean } {
  const mark = textOf(element.querySelector(markSelector));
  const text = textOf(element);
  const marked = mark !== '' || [...element.querySelectorAll('b')].some(bold => textOf(bold) !== '');
  // 件名まで印の要素に入っていたら、件名を消さない。
  return { subject: mark !== text && text.startsWith(mark) ? text.slice(mark.length).trim() : text, marked };
}

/**
 * 1 ページ (30 件) を読む。
 * 2 ページ目からは、GET で読めるスマートフォン用の一覧を使う。旧版のページ送りは、削除のボタンもあるフォームの POST なので避ける。
 */
export async function fetchMessages(top: WebClassClient, box: MessageBox, page = 1): Promise<MessagePage> {
  if (page === 1) {
    const reply = await top.get(`/webclass/msg_editor.php?msgappmode=${BOXES[box].mode}`);
    return parseMessageTable(reply.html, reply.url, box);
  }
  // 2 つの一覧は、日時が同じメッセージの並びが違う。境目で抜けや重なりが出ないよう、2 ページ目では 1 ページ目に出た分を除く。
  const shown = page === 2 ? new Set((await fetchMessages(top, box)).messages.map(message => message.id)) : undefined;
  const first = (page - 1) * MOBILE_PER_PAGE + 1;
  const messages = new Map<string, MessageSummary>();
  let total = 0;
  for (let number = shown ? first - 1 : first; number < first + MOBILE_PER_PAGE; number++) {
    const part = await fetchMobilePage(top, box, number);
    total = part.total!;
    if (page > pagesOf(total)) throw new UnwcError('NOT_FOUND', `このページは無い。${pagesOf(total)} ページまで。`);
    if (part.page !== number) throw layoutChanged('指定したページ');
    for (const message of part.messages) if (!shown?.has(message.id)) messages.set(message.id, message);
    if (number === part.totalPages) break;
  }
  if (messages.size !== Math.min(PAGE_SIZE, total - (page - 1) * PAGE_SIZE)) throw layoutChanged('前のページからの続き');
  return { messages: [...messages.values()], page, totalPages: pagesOf(total), total };
}

async function fetchMobilePage(top: WebClassClient, box: MessageBox, page: number): Promise<MessagePage> {
  const reply = await top.get(`/webclass/mbl.php/messages/?${new URLSearchParams({ 'ft[msgbox]': BOXES[box].mode, page: String(page) })}`);
  return parseMobileMessages(reply.html, reply.url, box);
}

const pagesOf = (total: number): number => Math.max(1, Math.ceil(total / PAGE_SIZE));

/**
 * 行ごとの未読。確かでなければ null。
 * 未読が 0 件なら、すべて既読。印のある行の実物は未確認なので、印の数が未読の数と合うかも見る。
 */
export function unreadStates(messages: readonly MessageSummary[], unreadTotal: number | null): (boolean | null)[] {
  if (unreadTotal === 0) return messages.map(() => false);
  const marked = messages.filter(message => message.marked).length;
  if (unreadTotal === null || marked > unreadTotal) return messages.map(() => null);
  return messages.map(message => message.marked || (marked === unreadTotal ? false : null));
}

/** 本文の画面。実物の HTML は未確認で、公開の CSS にある #MessageData と .messageBody (大文字始まりもある) を頼りに読む。 */
export function parseMessageBody(html: string, url: string): Promise<MessageBody> {
  return withDocument(html, url, document => {
    const data = requireElement(document, '#MessageData', 'メッセージの本文の画面');
    const bodies = [...data.querySelectorAll('[class~="messageBody" i]')];
    const body = bodies.find(element => !bodies.some(other => other !== element && other.contains(element)));
    if (!body || bodies.some(other => !body.contains(other))) throw layoutChanged('メッセージの本文');
    noteShowImages(data);
    const bodyLinks = linksIn(body);
    const text = visibleText(body);
    body.remove();

    const fields = [...data.querySelectorAll('th')].map(heading => ({
      label: textOf(heading).replace(/[\s:：]/g, ''),
      cell: heading.nextElementSibling
    }));
    const find = (label: RegExp) => fields.find(field => field.cell?.tagName === 'TD' && label.test(field.label))?.cell;
    const value = (label: RegExp) => textOf(find(label)) || null;
    const date = value(/^(?:日付|日時|送信日時?|受信日時?)$/);
    const attached = find(/^添付/);
    return {
      subject: value(/^(?:件名|題名|タイトル)$/),
      from: value(/^(?:差出人|送信者)$/),
      to: value(/^(?:宛先|受信者)$/),
      date: date && (parseJapanTime(date.replace(/^(?=\d{2}\/)/, '20')) ?? date),
      header: visibleText(data),
      body: text,
      links: bodyLinks,
      // 添付の欄の形と場所も未確認。見出しで見つからなければ、枠の外も含めて、ファイルらしいリンクを拾う。
      attachments: attached ? linksIn(attached) : linksIn(document.body).filter(link => /down|attach|file/i.test(link.url))
    };
  });
}

function linksIn(root: Element): { name: string; url: string }[] {
  return [...root.querySelectorAll('a[href]')].flatMap(link => {
    const url = absoluteUrl(link, 'href');
    if (url === undefined || !/^https?:/.test(url) || isShowImage(url) || isUnseen(link, root)) return [];
    return [{ name: oneLine(readVisible(link).text), url: stripToken(url) }];
  });
}

/** 開くと既読になる。 */
export async function fetchMessage(top: WebClassClient, messageId: string): Promise<MessageBody> {
  const reply = await top.get(`/webclass/msg_viewer.php?${new URLSearchParams({ uomsgid: messageId })}`);
  return parseMessageBody(reply.html, reply.url);
}

/** 授業に入っていない top のセッションで数える。読めなければ null。ログインできないときだけは誤りにする。 */
export async function fetchUnreadCounts(top: WebClassClient): Promise<{ messages: number | null; announcements: number | null }> {
  const messages = await countUnread(
    top,
    '/webclass/mbl.php/messages/api/count?ft%5Bunread%5D=1',
    reply => (reply as { responseData?: { totalRecords?: unknown } } | null)?.responseData?.totalRecords
  );
  return { messages, announcements: await countUnread(top, '/webclass/information.php/api/count?UnreadOnly=1', reply => reply) };
}

async function countUnread(top: WebClassClient, url: string, read: (reply: unknown) => unknown): Promise<number | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      const value = read(await top.postJson(url, new URLSearchParams()));
      return (typeof value === 'number' || typeof value === 'string') && /^\d+$/.test(String(value)) ? Number(value) : null;
    } catch (error) {
      if (!(error instanceof UnwcError) || error.code === 'NO_CREDENTIALS' || error.code === 'AUTH_FAILED') throw error;
      // 数えるだけの POST なので、セッションが切れていたら 1 回だけやり直してよい。
      if (error.code !== 'SESSION_EXPIRED' || attempt > 0) return null;
    }
  }
}
