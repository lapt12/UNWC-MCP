import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, isHidden, readVisible, requireElement, textOf, withDocument } from '../html/dom.ts';
import { collectForm } from '../html/form.ts';
import type { FormSubmission } from '../html/form.ts';
import type { Page, WebClassClient } from '../http/client.ts';
import { paths, stripToken as withoutToken } from '../http/urls.ts';
import { isFilePath } from './attachments.ts';
import { contentState, sameName } from './contents.ts';
import type { Content } from './contents.ts';
import { infoMismatch } from './info.ts';
import { toMobile } from './mobile.ts';
import { unserialize } from './php.ts';
import type { PhpValue } from './php.ts';

export interface MaterialPage {
  /** 題の無いページでは空。 */
  title: string;
  url: string;
  attachment: MaterialFile | null;
  /** ページの本体。PDF、画像、HTML など。文だけのページと、保存できない本体では null。 */
  file: MaterialFile | null;
}

export interface MaterialFile {
  /** attachment = 担当者が付けた元のファイル、pdf と html = ページの本体。 */
  kind: 'attachment' | 'pdf' | 'html' | 'audio' | 'image' | 'other';
  name: string;
  url: string;
}

export interface MaterialPageContent {
  /** 本文。リンクの行き先は、文字の後に <URL> の形で入れる。 */
  text: string;
  files: MaterialFile[];
  videos: string[];
  /** 本文に入れなかったものと、その読み方の知らせ。 */
  notes: string[];
}

export interface OpenedMaterial {
  name: string;
  /** 最初の画面の URL。 */
  url: string;
  pages: MaterialPage[];
  /** ページの一覧が無く、最初の画面がそのまま中身だったときの画面。 */
  only: Page | undefined;
}

/**
 * 種類が「資料」の教材を開く。利用回数が増える。
 * content は、同じ client で直前に取った教材一覧のものを渡す。
 */
export async function openMaterial(client: WebClassClient, content: Content): Promise<OpenedMaterial> {
  if (content.kind !== '資料') {
    throw new UnwcError(
      'VALIDATION',
      `種類が「${content.kind}」の教材は、開くと受験が始まるおそれがあるので、資料として開かない。`,
      '掲示板は webclass_list_board_threads、ほかの種類は webclass_get_content_info で読む。'
    );
  }
  if (contentState(content) !== 'open') {
    throw new UnwcError('NOT_AVAILABLE', 'この資料は、今は開けない (利用可能期間の外か、開くリンクが無い)。', 'webclass_get_course で期間を確かめる。');
  }
  let page = await toMobile(client, await client.get(paths.openContent(content.id), { openContent: true }));
  let screen = await readFirstScreen(page, content.name);
  if ('start' in screen) {
    page = await toMobile(client, await client.post(screen.start.url, screen.start.body, { openContent: true }));
    screen = await readFirstScreen(page, content.name);
    if ('start' in screen) throw new UnwcError('UNSUPPORTED_PAGE', '「開始」を送っても、資料の説明画面から進まなかった。', 'ブラウザーで開く。');
  }
  const opened = { name: content.name, url: page.url };
  if (screen.pages) return { ...opened, pages: screen.pages, only: undefined };
  // 1 ページだけの資料で、最初の画面がそのまま中身になることがあるかは未確認。中身の形でなければ、読むときに止まる。
  return { ...opened, pages: [{ title: '', url: page.url, attachment: null, file: null }], only: page };
}

const OMITTED = '画面に出ない文があるので、text から省いた。要りそうなら、ブラウザーで確かめる。';
const NO_PARTS = '添付を表示する欄から、読める部品を見つけられなかった。ブラウザーで確かめる。';
const NO_IMAGE_URL = '拡大表示の画像は、保存できる URL が無い。要るなら、ブラウザーで見る。';

type FirstScreen = { start: FormSubmission } | { pages: MaterialPage[] | undefined };

export function readFirstScreen({ html, url }: Page, expectedName: string): Promise<FirstScreen> {
  return withDocument(html, url, (document): FirstScreen => {
    const saved = document.querySelector<HTMLInputElement>('input[name="TxtbkSession[persistentValues]"]')?.value;
    if (saved) return { pages: parseMaterialPages(saved, url, expectedName) };

    const conditions = document.querySelector('#ContentInfo');
    if (!conditions) return { pages: undefined };
    // 別の教材の受験を始めないよう、名前と種類の両方を確かめてから開始する。
    if (!sameName(textOf(requireElement(document, 'h2.wcl_pageMainTitle', '教材名')), expectedName)) throw infoMismatch();
    if (textOf(document.querySelector('[data-role="header"] h1')) !== '資料') {
      throw new UnwcError('UNSUPPORTED_PAGE', '説明画面の種類が「資料」でないので、開始しなかった。', 'ブラウザーで確かめる。');
    }
    const form = conditions.closest('form');
    if (!form) throw layoutChanged('資料を開始するフォーム');
    if (form.querySelector('input[name="exec_password"]')) {
      throw new UnwcError('NOT_AVAILABLE', 'この資料を開くにはパスワードが要る。', 'ブラウザーで開く。');
    }
    const start = form.querySelector('input[name="next"]');
    if (!start) throw new UnwcError('NOT_AVAILABLE', 'この資料は、今は開始できない。', 'webclass_get_content_info で条件を確かめる。');
    return { start: collectForm(form, { submitter: start }) };
  });
}

/** 最初の画面の TxtbkSession[persistentValues] (PHP の serialize を base64 にしたもの) から、全ページを読む。 */
export function parseMaterialPages(saved: string, base: string, materialName: string): MaterialPage[] {
  const values = [...scalars(unserialize(Buffer.from(saved, 'base64')))];
  const find = (entries: typeof values, name: string) =>
    entries.find((entry): entry is [string, string] => entry[0] === name && typeof entry[1] === 'string')?.[1];

  // 実物は content の下にページが並び、添付はその中の ATTACH にある。入れ子の形でなく、項目が H2 (題) から始まることだけに頼る。
  const starts = values.flatMap(([key], index) => (key === 'H2' ? [index] : []));
  // リンク教材では一覧の ID と違うので、添付の URL にはここの ID を使う。
  const contentsId = find(values, 'contents_id');
  const pages: MaterialPage[] = [];
  starts.forEach((start, index) => {
    const entries = values.slice(start, starts[index + 1]);
    const url = find(entries, 'url');
    if (!url) return;
    const attached = find(entries, 'contents');
    const fileName = find(entries, 'file_name');
    let attachment: MaterialFile | null = null;
    if (attached && fileName) {
      if (!contentsId) throw layoutChanged('資料の添付の教材 ID');
      attachment = { kind: 'attachment', name: fileName, url: attachmentUrl(attached, contentsId, fileName, base) };
    }
    const title = (find(entries, 'H2') ?? '').trim();
    const page = resolve(url, base);
    pages.push({ title, url: page, attachment, file: bodyFile(title || materialName, page, find(entries, 'FILE')) });
  });
  if (pages.length === 0) throw layoutChanged('資料のページの一覧');
  return pages;
}

/**
 * ページの本体のファイル。ページの URL の contents_url (置き場所) に、一覧の FILE をつないだもの。
 * そのページを開かずに分かるので、利用回数を増やさずに取れる。webclass_download_file で取れない形なら、無いものとして扱う。
 */
function bodyFile(name: string, page: string, file: string | undefined): MaterialFile | null {
  const directory = new URL(page).searchParams.get('contents_url');
  const url = file && directory ? URL.parse(directory + file, page) : null;
  if (!url || url.origin !== new URL(page).origin || !url.pathname.startsWith('/webclass/data/') || !isFilePath(url.pathname)) return null;
  // 動画の再生リストには、映像が入っていない。ページを読むと videos に出る。
  return url.pathname.toLowerCase().endsWith('.m3u8') ? null : namedFile(name, url.href);
}

/** new URL の例外は、記録に元の文字を出すので使わない。 */
function resolve(url: string, base: string): string {
  const resolved = URL.parse(url, base);
  if (!resolved) throw layoutChanged('資料の URL');
  return resolved.href;
}

function* scalars(value: PhpValue): Generator<[string | number, PhpValue]> {
  if (!(value instanceof Map)) return;
  for (const [key, child] of value) {
    if (child instanceof Map) yield* scalars(child);
    else yield [key, child];
  }
}

/** ファイルでなく、ファイルへのリンクのある HTML が返る URL。webclass_download_file がそのリンクをたどる。 */
export function attachmentUrl(file: string, contentsId: string, fileName: string, base: string): string {
  const query = new URLSearchParams({ target_type: 'attach', file, contents_id: contentsId, file_name: fileName });
  return new URL(`/webclass/file_down.php?${query}`, base).href;
}

export async function readMaterialPage(client: WebClassClient, material: OpenedMaterial, index: number): Promise<MaterialPageContent> {
  const { title, url, attachment, file } = material.pages[index]!;
  const name = title || material.name;
  const external = externalTarget(new URL(url), material.url);
  if (external) return { text: `別のページ <${external}>`, files: attachment ? [attachment] : [], videos: [], notes: [] };
  let page: Page;
  try {
    page = material.only ?? (await client.get(url));
  } catch (error) {
    // 添付の中身を直接表示するページは、実物で 15 MB あり、読み込む上限を超える。ファイルの URL は一覧からも分かるので返す。
    const known = [attachment, file].filter(item => item !== null);
    if (known.length === 0 || !(error instanceof UnwcError) || error.code !== 'UNSUPPORTED_PAGE') throw error;
    return { text: '', files: known, videos: [], notes: [`このページの文は読めなかった (${error.message})。ファイルは files にある。文はブラウザーで見る。`] };
  }
  const content = await parseMaterialPage(page, name, async inner => client.get(inner));
  // 画像は、画面では URL を渡せない形のことがある。一覧の本体の URL なら保存できる。
  const isMissing = file !== null && content.files.length === 0;
  return {
    ...content,
    files: uniqueFiles([...(attachment ? [attachment] : []), ...content.files, ...(isMissing ? [file] : [])]),
    notes: isMissing ? content.notes.filter(note => note !== NO_IMAGE_URL && note !== NO_PARTS) : content.notes
  };
}

/** 1 ページの中身を読む。本体が HTML ファイルのときだけ、getHtml でそのファイルを取る。 */
export async function parseMaterialPage(page: Page, name: string, getHtml: (url: string) => Promise<Page>): Promise<MaterialPageContent> {
  const { inner, ...content } = await withDocument(page.html, page.url, document =>
    document.querySelector('frameset') ? readFrames(document, name) : { ...readText(document, name), inner: undefined }
  );
  if (inner === undefined) return content;
  let file: Page;
  try {
    file = await getHtml(inner);
  } catch (error) {
    // 利用回数はもう増えている。大きすぎる本体のために、添付の URL とページの一覧まで失わない。
    if (!(error instanceof UnwcError) || error.code !== 'UNSUPPORTED_PAGE') throw error;
    return { ...content, notes: [`本体の HTML ファイルの文は読めなかった (${error.message})。ブラウザーで見る。`] };
  }
  return withDocument(file.html, file.url, document => {
    // showTargets は iframe を文字に替えるので、先に動画を探す。
    const videos = findVideos(document);
    showTargets(document.body);
    const { text, omitted } = readVisible(document.body);
    const empty = 'HTML ファイルに文が無い。JavaScript で表示する資料かもしれないので、ブラウザーで開く。';
    return {
      ...content,
      text: [content.text, text].filter(part => part !== '').join('\n\n'),
      videos,
      notes: omitted ? [OMITTED] : text === '' ? [empty] : []
    };
  });
}

/** PDF か HTML ファイルのページ。上の枠が本体へのリンク、下の枠が表示。 */
function readFrames(document: Document, name: string): MaterialPageContent & { inner: string | undefined } {
  const files: MaterialFile[] = [];
  const texts: string[] = [];
  let inner: string | undefined;
  for (const frame of document.querySelectorAll('frame[src]')) {
    const url = new URL(absoluteUrl(frame, 'src') ?? '', document.URL);
    const external = externalTarget(url, document.URL);
    if (external) {
      texts.push(`別のページ <${external}>`);
    } else if (/\/loadit\.php$/.test(url.pathname)) {
      const action = url.searchParams.get('action');
      // 表示用の画面で、中身を持たない。
      if (action === 'pdfViewer') continue;
      // 開かなくても、file= に本体のパスが入っている。
      const file = action === 'providePDF' ? url.searchParams.get('file') : null;
      if (!file) throw layoutChanged('資料の枠の中のファイル');
      files.push(namedFile(name, resolve(file, url.href)));
    } else if (/^\/webclass\/data\//.test(url.pathname)) {
      files.push(namedFile(name, url.href));
      if (/\.html?$/i.test(url.pathname)) inner = url.href;
    } else {
      throw layoutChanged('資料の枠の種類');
    }
  }
  if (files.length === 0 && texts.length === 0) throw layoutChanged('資料の枠の中身');
  return { text: texts.join('\n'), files: uniqueFiles(files), videos: [], notes: [], inner };
}

/** 文章のページ。.contenttxt が本文、.contentfile が動画、音声、添付の表示。片方だけのこともある。 */
function readText(document: Document, name: string): MaterialPageContent {
  const texts = [...document.querySelectorAll('.contenttxt')].filter(element => !element.parentElement?.closest('.contenttxt, .contentfile'));
  const box = document.querySelector('.contentfile');
  if (texts.length === 0 && !box) throw layoutChanged('資料の本文 (.contenttxt、.contentfile)');

  const notes: string[] = [];
  const files: MaterialFile[] = [];
  let raw = '';
  if (box) {
    // 文字のファイルを付けると、中身がそのまま入る。数 MB になることもあるので、読む前に外す。
    for (const element of box.querySelectorAll('.contenttxt')) {
      raw += element.textContent ?? '';
      element.remove();
    }
    if (raw !== '') notes.push(`添付ファイルの中身 (${raw.length} 文字) がページに直接表示されている。text には入れていないので、添付を webclass_download_file で取って読む。`);
    for (const element of box.querySelectorAll('audio[src], audio source[src], embed[src], img[src]')) {
      const url = absoluteUrl(element, 'src');
      if (!url?.startsWith('http')) continue;
      if (isShowImage(url)) {
        if (!notes.includes(NO_IMAGE_URL)) notes.push(NO_IMAGE_URL);
        continue;
      }
      const kind = element.matches('img') ? 'image' : element.closest('audio') ? 'audio' : 'other';
      files.push({ ...namedFile(name, url), kind });
    }
    for (const link of box.querySelectorAll('a[href]')) {
      const url = linkTarget(link);
      if (url) files.push({ kind: 'other', name: textOf(link) || name, url });
    }
  }
  const videos = findVideos(document);
  for (const element of texts) showTargets(element);
  const { text, omitted } = readVisible(texts);
  if (omitted) notes.push(OMITTED);
  if (box && raw === '' && files.length === 0 && videos.length === 0 && !notes.includes(NO_IMAGE_URL)) {
    notes.push(NO_PARTS);
  }
  return { text, files: uniqueFiles(files), videos, notes };
}

/** 行き先や画像の URL を、文字だけにしても分かるように本文へ書き込む。 */
function showTargets(root: Element): void {
  for (const image of root.querySelectorAll('img')) {
    if (isHidden(image)) continue;
    const url = absoluteUrl(image, 'src');
    image.replaceWith(imageLabel(image, url?.startsWith('http') && !isShowImage(url) ? ` <${stripToken(url)}>` : ''));
  }
  for (const frame of root.querySelectorAll('iframe[src]')) {
    const url = absoluteUrl(frame, 'src');
    if (!url?.startsWith('http')) continue;
    const target = externalTarget(new URL(url), frame.baseURI) ?? stripToken(url);
    frame.replaceWith(isShowImage(target) ? '[画像]' : `[埋め込み <${target}>]`);
  }
  for (const link of root.querySelectorAll('a[href]')) {
    const url = linkTarget(link);
    if (url && !link.textContent?.includes(url)) link.append(` <${url}>`);
  }
}

function imageLabel(image: Element, target = ''): string {
  const alt = image.getAttribute('alt')?.trim() ?? '';
  return `[画像${alt && ` ${alt}`}${target}]`;
}

/** show_image.php の画像とリンクは、URL を渡せない。画像があることだけを文に残す。 */
export function noteShowImages(root: Element): void {
  const isTarget = (url: string | undefined) => url !== undefined && isShowImage(url);
  for (const image of root.querySelectorAll('img')) {
    if (!isHidden(image) && isTarget(absoluteUrl(image, 'src'))) image.replaceWith(imageLabel(image));
  }
  for (const link of root.querySelectorAll('a[href]')) {
    if (isTarget(absoluteUrl(link, 'href')) && !link.textContent?.includes('[画像')) link.append('[画像]');
  }
}

function linkTarget(link: Element): string | undefined {
  if (link.getAttribute('href')?.trim().startsWith('#')) return undefined;
  const href = absoluteUrl(link, 'href');
  if (!href?.startsWith('http')) return undefined;
  const target = externalTarget(new URL(href), link.baseURI) ?? stripToken(href);
  return isShowImage(target) ? undefined : target;
}

/** webclass_download_file が受け付けない画像の URL か。 */
export function isShowImage(url: string): boolean {
  return new URL(url).pathname.endsWith('/show_image.php');
}

/**
 * WebClass の外へのリンクなら、その行き先。loadit.php?action=redirect は、開かずに行き先を取り出す。
 * 行き先が WebClass の中でも取り出す。転送の URL のままでは、file= の中の acs_ が残る。
 */
function externalTarget(url: URL, base: string): string | undefined {
  const isRedirect = /\/loadit\.php$/.test(url.pathname) && url.searchParams.get('action') === 'redirect';
  const target = isRedirect ? URL.parse(url.searchParams.get('file') ?? '') : url;
  return target && /^https?:$/.test(target.protocol) && (isRedirect || target.origin !== new URL(base).origin) ? stripToken(target.href) : undefined;
}

/** 署名つきなどの URL を書き換えないよう、acs_ があるときだけ組み立て直す。 */
function stripToken(url: string): string {
  return new URL(url).searchParams.has('acs_') ? withoutToken(url) : url;
}

const VIDEO_URL = /https?:\/\/[^'"\s<>]+?\.(?:m3u8|mp4)[^'"\s<>]*/g;
const VIDEO_SITE = /^https?:\/\/(?:[\w-]+\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be|vimeo\.com)\//;

/** 動画は、script の hls.loadSource('...') に URL がある。 */
function findVideos(document: Document): string[] {
  const videos = new Set<string>();
  const add = (value: string) => {
    const url = URL.parse(value.replaceAll('\\/', '/'), document.baseURI);
    if (url) videos.add(stripToken(url.href));
  };
  for (const script of document.querySelectorAll('script:not([src])')) {
    const code = script.textContent ?? '';
    for (const [, , url] of code.matchAll(/loadSource\(\s*(['"])([^'"]+)\1/g)) add(url!);
    for (const [url] of code.replaceAll('\\/', '/').matchAll(VIDEO_URL)) add(url);
  }
  for (const element of document.querySelectorAll('video[src], video source[src]')) add(element.getAttribute('src')!);
  for (const element of document.querySelectorAll('iframe[src], embed[src], a[href]')) {
    const url = absoluteUrl(element, element.matches('a') ? 'href' : 'src') ?? '';
    const target = url.startsWith('http') ? (externalTarget(new URL(url), document.baseURI) ?? url) : '';
    if (VIDEO_SITE.test(target) || /\.(?:m3u8|mp4)(?:$|\?)/.test(target)) add(target);
  }
  return [...videos];
}

const FILE_KINDS: readonly [RegExp, MaterialFile['kind']][] = [
  [/^\.pdf$/, 'pdf'],
  [/^\.html?$/, 'html'],
  [/^\.(?:png|jpe?g|gif|webp|bmp|svg)$/, 'image'],
  [/^\.(?:wav|mp3|m4a|aac|ogg)$/, 'audio']
];

/** 本体はハッシュの名前で置かれているので、ページの題で名前を付ける。 */
function namedFile(name: string, url: string): MaterialFile {
  const extension = /\.[0-9a-z]+$/i.exec(new URL(url).pathname)?.[0].toLowerCase() ?? '';
  const kind = FILE_KINDS.find(([pattern]) => pattern.test(extension))?.[1] ?? 'other';
  return { kind, name: `${name}${extension}`, url: stripToken(url) };
}

function uniqueFiles(files: readonly MaterialFile[]): MaterialFile[] {
  return files.filter((file, index) => files.findIndex(other => other.url === file.url) === index);
}
