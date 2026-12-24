import { createHash } from 'node:crypto';

import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, isUnseen, ownText, textOf, visibleText } from '../html/dom.ts';
import type { SavedFile } from '../http/files.ts';
import { parseJapanTime, sameName } from '../webclass/contents.ts';
import type { Screen, UnipaClient } from './client.ts';

const TABS_ID = 'funcForm:tabArea';
const KEYWORD_ID = 'funcForm:keyword';
const ALL = '全表示';
const GROUPS = 'グループ';
/** 一覧を取った画面から、そのまま本文を開いてよい時間。行の番号で開くので、間に掲示が増えるとずれるおそれがある。 */
const REUSE_MS = 60_000;

/** 行の印だけで選べるもの。タブの件数と比べて確かめる。 */
const MARKS = {
  unread: { tab: '未読', test: (row: Notice) => row.unread },
  read: { tab: '既読', test: (row: Notice) => !row.unread },
  new: { tab: '新着', test: (row: Notice) => row.new },
  important: { tab: '重要', test: (row: Notice) => row.important },
  flagged: { tab: 'フラグつき', test: (row: Notice) => row.flagged }
};
/** 行の印では選べず、タブを開くもの。 */
const TABS = { all: ALL, my_class: '授業', application: '申込' };

export type NoticeFilter = keyof typeof MARKS | keyof typeof TABS;

export interface Notice {
  ref: string;
  name: string;
  sender: string;
  /** 掲示の開始日 (YYYY-MM-DD)。 */
  date: string;
  unread: boolean;
  new: boolean;
  important: boolean;
  flagged: boolean;
}

export interface NoticeRow extends Omit<Notice, 'ref'> {
  /** 押すと本文が開く (既読になる)。 */
  link: Element;
}

/** 「グループ」のタブの見出し。どの掲示も、1 つの種類に入る。 */
export interface NoticeGroup {
  name: string;
  total: number;
}

interface NoticeList {
  rows: NoticeRow[];
  /** 画面に書かれた全部の件数。rows はその一部のことがある。 */
  total: number;
  /** 「すべて表示する」。 */
  showAll: Element | null;
}

export interface NoticeTab extends NoticeList {
  index: number;
}

export interface NoticeDetail {
  name: string;
  sender: string;
  category: string | null;
  body: string;
  links: { name: string; url: string }[];
  period: { start: string | null; end: string | null };
  extra: { name: string; value: string }[];
  /** 「添付資料を確認」。無ければ null。 */
  attachmentsButton: Element | null;
}

export interface NoticeFile {
  name: string;
  /** 画面のままの大きさ (152KB など)。 */
  size: string;
  row: Element;
}

/** groups は、絞り込む前 (keyword を渡せば、その検索の結果) の種類ごとの件数。group は、種類の名前の一部。 */
export function fetchNotices(
  client: UnipaClient,
  { filter = 'all', group, keyword }: { filter?: NoticeFilter | undefined; group?: string | undefined; keyword?: string | undefined } = {}
): Promise<{ notices: Notice[]; groups: NoticeGroup[] }> {
  const mark = filter in MARKS ? MARKS[filter as keyof typeof MARKS] : undefined;
  if (group !== undefined && filter !== 'all' && !mark) throw new UnwcError('VALIDATION', `group と filter=${filter} は一緒に使えない。`, 'どちらか 1 つにする。');
  return client.run(async screen => {
    await openBoard(screen);
    const searched = keyword !== undefined;
    // 検索の後は、結果の無い種類が消えることがある。名前の誤りを「0 件」と答えないよう、先に決める。
    const chosen = group === undefined ? undefined : chooseGroup(screen.document, group);
    if (searched) await search(screen, keyword);
    const groups = readGroups(screen.document, searched).map(({ name, total }) => ({ name, total }));

    if (chosen !== undefined) {
      const notices = withRefs((await openGroup(screen, chosen, searched)).rows, false);
      return { notices: newestFirst(mark ? notices.filter(mark.test) : notices), groups };
    }
    if (!mark) {
      const { rows } = await openTab(screen, TABS[filter as keyof typeof TABS], searched);
      return { notices: newestFirst(withRefs(rows, filter === 'all' && !searched)), groups };
    }
    const notices = withRefs((await openTab(screen, ALL, searched)).rows, !searched).filter(mark.test);
    // 印の読み方が変わったら、既読と未読を取り違えずに止まる。
    if (notices.length !== readTab(screen.document, mark.tab, searched).total) throw layoutChanged(`UNIPA の掲示の「${mark.tab}」の印`);
    return { notices: newestFirst(notices), groups };
  });
}

/** 開くと既読になる。 */
export function fetchNotice(client: UnipaClient, ref: string): Promise<Omit<NoticeDetail, 'attachmentsButton'> & { date: string; attachments: { name: string; size: string }[] }> {
  return client.run(async screen => {
    const { date, detail } = await openNotice(screen, ref);
    const { attachmentsButton, ...rest } = detail;
    const files = attachmentsButton ? await openAttachments(screen, attachmentsButton) : [];
    return { ...rest, date, attachments: files.map(({ name, size }) => ({ name, size })) };
  });
}

/** 開くと既読になる。fileName は、添付が 1 つなら省ける。 */
export function downloadNoticeFile(client: UnipaClient, ref: string, fileName: string | undefined, directory: string): Promise<SavedFile> {
  return client.run(async screen => {
    const { detail } = await openNotice(screen, ref);
    if (!detail.attachmentsButton) throw new UnwcError('NOT_FOUND', 'この掲示には添付が無い。');
    const file = chooseFile(await openAttachments(screen, detail.attachmentsButton), fileName);
    // 見えるボタンで用意させてから、隠れたボタンで受け取る。
    const buttons = [...file.row.querySelectorAll('button')];
    const visible = buttons.filter(button => !button.classList.contains('dispNone'));
    const hidden = buttons.filter(button => button.classList.contains('dispNone'));
    if (visible.length !== 1 || hidden.length !== 1) throw layoutChanged('UNIPA の添付のダウンロードのボタン');
    await screen.click(visible[0]!);
    const button = screen.byId(hidden[0]!.id);
    if (!button) throw layoutChanged('UNIPA の添付のダウンロードのボタン');
    return screen.download(button, { directory, fileName: file.name });
  });
}

function chooseFile(files: readonly NoticeFile[], name: string | undefined): NoticeFile {
  const found = name === undefined ? files : files.filter(file => file.name === name);
  if (found.length === 1) return found[0]!;
  const names = files.map(file => `${file.name} (${file.size})`).join('、');
  if (found.length === 0) throw new UnwcError('NOT_FOUND', `この名前の添付は無い。添付: ${names}`, 'unipa_get_notice の attachments の name を、そのまま渡す。');
  if (name === undefined) throw new UnwcError('VALIDATION', `添付が ${files.length} 個ある: ${names}`, 'file_name で 1 つを選ぶ。');
  throw new UnwcError('VALIDATION', `「${name}」という名前の添付が ${found.length} 個あり、どれかを決められない。`, 'ブラウザーで UNIPA を開いて保存する。');
}

/** 掲示板を開いた時刻。 */
const openedAt = new WeakMap<Screen, number>();

async function openBoard(screen: Screen): Promise<void> {
  await screen.openMenu('掲示板');
  openedAt.set(screen, Date.now());
}

async function search(screen: Screen, keyword: string): Promise<void> {
  screen.fill(KEYWORD_ID, keyword);
  await press(screen, screen.byId('funcForm:search'), 'funcForm', '検索');
  const message = [...screen.document.querySelectorAll('.ui-messages-error')].map(textOf).join(' ').trim();
  if (message !== '') throw new UnwcError('VALIDATION', `UNIPA が検索を受け付けなかった: ${message.slice(0, 200)}`, 'keyword を変えてやり直す。');
}

/** 押した後に、updated の要素が新しくなったかを確かめる。サーバーが何もしないとき、誤りにならず、前の中身が残るため。 */
async function press(screen: Screen, button: Element | null, updated: string, what: string): Promise<void> {
  if (!button) throw layoutChanged(`UNIPA の「${what}」のボタン`);
  const before = screen.byId(updated);
  await screen.click(button);
  const after = screen.byId(updated);
  if (!after || after === before) throw layoutChanged(`UNIPA の「${what}」を押した後の画面`);
}

/** タブの全部の行をそろえる。active なら、そろっていてもそのタブに切り替える。 */
async function openTab(screen: Screen, name: string, searched: boolean, active = false): Promise<NoticeTab> {
  let tab = readTab(screen.document, name, searched);
  const isActive = () => (screen.byId(`${TABS_ID}_activeIndex`) as HTMLInputElement | null)?.value === String(tab.index);
  if (tab.rows.length < tab.total || (active && tab.total > 0 && !isActive())) {
    // 切り替えずに「すべて表示する」を押しても、効かない。
    await screen.selectTab(TABS_ID, tab.index);
    tab = readTab(screen.document, name, searched);
  }
  if (tab.rows.length < tab.total) {
    await press(screen, tab.showAll, 'funcForm', 'すべて表示する');
    tab = readTab(screen.document, name, searched);
  }
  if (tab.rows.length !== tab.total) throw layoutChanged(`UNIPA の掲示の「${name}」の件数`);
  return tab;
}

/** 検索の後は、結果の無いタブが消えることがある。 */
export function readTab(document: Document, name: string, searched = false): NoticeTab {
  const tabs = document.getElementById(TABS_ID);
  const labels = [...(tabs?.querySelectorAll(':scope > ul > li') ?? [])].map(textOf);
  const panels = tabs?.querySelectorAll(':scope > .ui-tabs-panels > div') ?? [];
  if (labels.length === 0 || labels.length !== panels.length) throw layoutChanged('UNIPA の掲示板のタブ');
  const index = labels.indexOf(name);
  if (index < 0) {
    if (searched) return { index, rows: [], total: 0, showAll: null };
    throw layoutChanged(`UNIPA の掲示板の「${name}」のタブ`);
  }
  return { index, ...readList(panels[index]!, name) };
}

function readList(panel: Element, name: string): NoticeList {
  const rows = [...panel.querySelectorAll('dl.keiji')].map(readRow);
  const footer = panel.querySelector('.keijiKensu');
  if (!footer) {
    if (rows.length > 0 || !/存在しません|お知らせはありません/.test(textOf(panel))) throw layoutChanged(`UNIPA の掲示の「${name}」の件数`);
    return { rows, total: 0, showAll: null };
  }
  const total = /全\s*(\d+)\s*件/.exec(textOf(footer))?.[1];
  if (total === undefined) throw layoutChanged(`UNIPA の掲示の「${name}」の件数`);
  const showAll = [...footer.querySelectorAll('button')].find(button => textOf(button) === 'すべて表示する') ?? null;
  return { rows, total: Number(total), showAll };
}

/** 「グループ」のタブの、種類ごとの一覧。1 つの種類に並ぶのは 25 件まで。 */
export function readGroups(document: Document, searched = false): ({ name: string } & NoticeList)[] {
  const tabs = document.getElementById(TABS_ID);
  const index = [...(tabs?.querySelectorAll(':scope > ul > li') ?? [])].map(textOf).indexOf(GROUPS);
  const headings = [...(tabs?.querySelectorAll(':scope > .ui-tabs-panels > div')[index]?.querySelectorAll('.ui-accordion-header') ?? [])];
  if (headings.length === 0) {
    if (searched && tabs) return [];
    throw layoutChanged('UNIPA の掲示の種類');
  }
  return headings.map(heading => {
    const name = textOf(heading.querySelector('.tabTitle'));
    const panel = heading.nextElementSibling;
    if (name === '' || !panel?.classList.contains('ui-accordion-content')) throw layoutChanged('UNIPA の掲示の種類');
    return { name, ...readList(panel, name) };
  });
}

/** 種類を、名前の一部で選ぶ。全部が合うものがあれば、それにする。 */
function chooseGroup(document: Document, wanted: string): string {
  const names = readGroups(document).map(({ name }) => name);
  const matches = names.includes(wanted) ? [wanted] : names.filter(name => name.includes(wanted));
  if (matches.length === 1) return matches[0]!;
  throw new UnwcError('VALIDATION', `group「${wanted}」に合う種類が ${matches.length} 個ある。`, `次のどれか 1 つに決まる文字にする: ${names.join('、')}`);
}

/** 掲示板を開いた (か検索した) 直後に呼ぶ。「グループ」のタブが選ばれているので、切り替えずに「すべて表示する」が効く。 */
async function openGroup(screen: Screen, name: string, searched: boolean): Promise<NoticeList> {
  const find = () => readGroups(screen.document, searched).find(group => group.name === name);
  let group = find();
  if (!group && searched) return { rows: [], total: 0, showAll: null };
  if (!group) throw layoutChanged(`UNIPA の掲示の種類「${name}」`);
  if (group.rows.length < group.total) {
    await press(screen, group.showAll, 'funcForm', 'すべて表示する');
    group = find();
  }
  if (!group || group.rows.length !== group.total) throw layoutChanged(`UNIPA の掲示の「${name}」の件数`);
  return group;
}

function readRow(row: Element): NoticeRow {
  const link = row.querySelector('a.ui-commandlink');
  const [, sender, year, month, day] = /^\[(.*)\]\s*(\d{4})\/(\d{2})\/(\d{2})$/.exec(ownText(row)) ?? [];
  if (!link || sender === undefined) throw layoutChanged('UNIPA の掲示の行');

  // ボタンの文字は「押すとどうなるか」なので、今の状態とは逆になる。
  const actions = [...(row.parentElement?.querySelectorAll('input[type="checkbox"]') ?? [])].map(box => box.getAttribute('aria-label') ?? '');
  const reading = actions.filter(action => action === '既読にする' || action === '未読にする');
  const flags = actions.filter(action => action.includes('フラグ'));
  if (reading.length !== 1 || flags.length !== 1) throw layoutChanged('UNIPA の掲示の既読とフラグ');

  // 付いていない行にも要素があり、class で隠れている。
  const shows = (selector: string) => {
    const icon = row.querySelector(selector);
    if (!icon) throw layoutChanged('UNIPA の掲示の重要と新着の印');
    return !icon.classList.contains('hiddenStyle');
  };
  return {
    name: textOf(link),
    sender,
    date: `${year}-${month}-${day}`,
    unread: reading[0] === '既読にする',
    new: shows('.fa-lightbulb-o'),
    important: shows('.fa-exclamation-circle'),
    // 付いているときの文字は未確認。
    flagged: flags[0] !== 'フラグをつける',
    link
  };
}

const hashOf = ({ name, sender, date }: NoticeRow): string =>
  createHash('sha256').update(JSON.stringify([name, sender, date])).digest('hex').slice(0, 12);

/**
 * 画面の行には、変わらない番号が無い。件名、差出人、日付が同じものには、並びの番号を付ける。
 * complete は、全件のそろった一覧か。一部だけの一覧では何番目かが分からないので、番号を付けない。
 */
export function withRefs(rows: readonly NoticeRow[], complete: boolean): Notice[] {
  const hashes = rows.map(hashOf);
  const seen = new Map<string, number>();
  return rows.map(({ link: _, ...row }, index) => {
    const hash = hashes[index]!;
    const number = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, number);
    const repeated = complete && hashes.indexOf(hash) !== hashes.lastIndexOf(hash);
    return { ref: repeated ? `${hash}-${number}` : hash, ...row };
  });
}

function findRow(rows: readonly NoticeRow[], ref: string): NoticeRow | undefined {
  const [hash, number] = ref.split('-');
  const matches = rows.filter(row => hashOf(row) === hash);
  if (number === undefined && matches.length > 1) {
    throw new UnwcError(
      'VALIDATION',
      `件名、差出人、日付が同じ掲示が ${matches.length} 件あり、どれかを決められない。`,
      'unipa_list_notices を filter=all で keyword なしで呼び直し、番号の付いた notice_ref を使う。'
    );
  }
  // 数が減っていたら、番号の意味が変わっている。
  if (number !== undefined && matches.length < 2) return undefined;
  return matches[number === undefined ? 0 : Number(number) - 1];
}

const newestFirst = (notices: Notice[]): Notice[] => notices.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));

/** 今の画面が、検索していない掲示板か。 */
function isPlainBoard(screen: Screen): boolean {
  const inputs = [KEYWORD_ID, 'funcForm:jugyoKamoku'].map(id => screen.byId(id) as HTMLInputElement | null);
  return screen.byId(TABS_ID) !== null && inputs.every(input => input?.value === '');
}

async function openNotice(screen: Screen, ref: string): Promise<{ date: string; detail: NoticeDetail }> {
  const find = async () => findRow((await openTab(screen, ALL, false, true)).rows, ref);
  const isFresh = isPlainBoard(screen) && Date.now() - (openedAt.get(screen) ?? 0) < REUSE_MS;
  let row = isFresh ? await find() : undefined;
  if (!row) {
    await openBoard(screen);
    row = await find();
  }
  if (!row) throw new UnwcError('NOT_FOUND', 'この notice_ref の掲示が見つからない。', '掲示期間が終わったか、内容が変わったおそれがある。unipa_list_notices で取り直す。');
  await press(screen, row.link, 'bsd00702:dialogPanel', '件名');
  const detail = readNotice(screen.document);
  // 行の番号で開くので、画面が古いと、別の掲示が開くおそれがある。
  if (!sameName(detail.name, row.name) || !sameName(detail.sender, row.sender) || detail.period.start?.slice(0, 10) !== row.date) {
    throw new UnwcError(
      'LAYOUT_CHANGED',
      `選んだ掲示のかわりに、別の掲示「${detail.name}」(${detail.sender}) が開いた。その掲示は、読まないまま既読になったおそれがある。`,
      '利用者に伝え、unipa_list_notices で取り直してからやり直す。'
    );
  }
  return { date: row.date, detail };
}

export function readNotice(document: Document): NoticeDetail {
  const area = document.getElementById('bsd00702:ch:table');
  const tables = [...(area?.querySelectorAll('table.singleTable') ?? [])].filter(table => !table.closest('.fr-view')) as HTMLTableElement[];
  const fields = tables.flatMap(table =>
    // table.rows には、本文の中の表の行が入らない。
    [...table.rows].map(row => {
      const [heading, cell] = row.cells;
      if (!heading?.classList.contains('ui-widget-header') || !cell) throw layoutChanged('UNIPA の掲示の内容の行');
      return { name: textOf(heading), cell };
    })
  );
  const take = (name: string): Element | undefined => {
    const index = fields.findIndex(field => field.name === name);
    return index < 0 ? undefined : fields.splice(index, 1)[0]!.cell;
  };
  const [name, sender, content, category, period] = ['件名', '差出人', '本文', 'カテゴリ', '掲示期間'].map(take);
  if (!name || !sender || !content) throw layoutChanged('UNIPA の掲示の件名、差出人、本文');
  const body = content.querySelector('.fr-view') ?? content;
  const images = body.querySelectorAll('img').length;
  return {
    name: textOf(name),
    sender: textOf(sender),
    category: textOf(category) || null,
    body: visibleText(body),
    links: linksIn(body),
    period: readPeriod(textOf(period)),
    extra: [
      ...fields.map(field => ({ name: field.name, value: visibleText(field.cell) })),
      ...(images > 0 ? [{ name: '本文の画像', value: `${images} 個 (中身は読めない。ブラウザーで見る)` }] : [])
    ],
    // 本文は他人が書いたものなので、その中のボタンは探さない。
    attachmentsButton:
      [...document.querySelectorAll('[id="bsd00702:ch"] .btnAreaBottom button')].find(button => textOf(button).startsWith('添付資料') && !button.closest('.fr-view')) ?? null
  };
}

/** `2026/05/25(月) 00:00～2026/12/31(木) 23:59` */
function readPeriod(text: string): NoticeDetail['period'] {
  const [start = '', end = ''] = text.split(/[～〜]/).map(part => part.replace(/\([^)]*\)/, ' ').trim());
  const read = (part: string) => {
    const time = parseJapanTime(part);
    if (part !== '' && time === null) throw layoutChanged('UNIPA の掲示期間');
    return time;
  };
  return { start: read(start), end: read(end) };
}

function linksIn(body: Element): NoticeDetail['links'] {
  return [...body.querySelectorAll('a[href]')].flatMap(link => {
    const url = absoluteUrl(link, 'href');
    if (url === undefined || !/^(?:https?|mailto):/.test(url)) return [];
    // 本文で省いた、画面に出ないリンクを返さない。
    if (isUnseen(link, body)) return [];
    return [{ name: visibleText(link), url }];
  });
}

async function openAttachments(screen: Screen, button: Element): Promise<NoticeFile[]> {
  await press(screen, button, 'pkx02201:dialogPanel', '添付資料を確認');
  return readAttachments(screen.document);
}

export function readAttachments(document: Document): NoticeFile[] {
  const files = [...document.querySelectorAll('[id="pkx02201:dialogPanel"] .tableDownloadRow')].map(row => {
    const [, name, size] = /^(.*\S)\s*\(\s*([^()]+?)\s*\)$/.exec(textOf(row.querySelector('.downLoadCellFilNm'))) ?? [];
    if (name === undefined || size === undefined) throw layoutChanged('UNIPA の添付の名前');
    return { name, size, row };
  });
  if (files.length === 0) throw layoutChanged('UNIPA の添付の一覧');
  return files;
}
