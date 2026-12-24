import type * as Jsdom from 'jsdom';

import { layoutChanged } from '../errors.ts';

let loading: Promise<typeof Jsdom> | undefined;

/** jsdom は読み込みに 1 秒近くかかる。サーバーの起動を遅らせないよう、最初に使うときに読む。 */
function loadJsdom(): Promise<typeof Jsdom> {
  return (loading ??= import('jsdom'));
}

/**
 * HTML を解析して read に渡し、終わったら片付ける。スクリプトは動かさず、外の資源も取らない。
 * url は取得した先の URL。相対リンクの基準になる。
 */
export async function withDocument<T>(html: string, url: string, read: (document: Document) => T): Promise<T> {
  const dom = await openDocument(html, url);
  try {
    return read(dom.window.document);
  } finally {
    dom.window.close();
  }
}

/** 続けて書き換える画面のために、開いたまま返す。使い終わったら window.close() を呼ぶ。 */
export async function openDocument(html: string, url: string): Promise<Jsdom.JSDOM> {
  const { JSDOM, VirtualConsole } = await loadJsdom();
  // 既定では、解析できなかった CSS などのページの中身を stderr に書く。クライアントの記録に残さない。
  return new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
}

/** 要素の文字を 1 行にする。 */
export function textOf(node: Node | null | undefined): string {
  return oneLine(node?.textContent ?? '');
}

/** 子要素 (新着の印など) を除いた、直下の文字だけを 1 行にする。 */
export function ownText(element: Element): string {
  return oneLine([...element.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent ?? '').join(''));
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const SKIPPED = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const BLOCKS = new Set(
  ('ADDRESS ARTICLE ASIDE BLOCKQUOTE CAPTION DD DETAILS DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR ' +
    'LEGEND LI MAIN NAV OL OPTION P PRE SECTION SUMMARY TABLE TR UL').split(' ')
);
/** pre の行頭の空白を、後の整形から守る印。HTML を解析した文字には現れない。 */
const INDENT = '\u0000';

/** 改行と段落、pre の中の字下げを保って文字を取り出す。script と style は除く。画面に出ない文も入るので、他人の書いた文には visibleText を使う。 */
export function blockText(nodes: Node | Iterable<Node>): string {
  return render(nodes, () => false);
}

/**
 * blockText から、画面に出ない文を除く。利用者に見えない指示が、AI にだけ届くのを防ぐ。押せば開く文は残す。
 * 1 つの要素を渡したときは、その要素が隠れていても中を読む。
 */
export function readVisible(nodes: Node | Iterable<Node>): { text: string; omitted: boolean } {
  let omitted = false;
  const text = render(nodes, element => {
    if (element === nodes || !isHidden(element) || isOpenable(element)) return false;
    if (textOf(element) !== '') omitted = true;
    return true;
  });
  return { text, omitted };
}

/** readVisible の文。省いた文があれば、終わりに印を付ける。 */
export function visibleText(nodes: Node | Iterable<Node>): string {
  const { text, omitted } = readVisible(nodes);
  return omitted ? `${text}\n\n[画面に出ない文を省いた]`.trim() : text;
}

/** root の中で、画面に出ない所にある要素か。リンクや添付の名前から、隠れた文が漏れるのを防ぐ。 */
export function isUnseen(element: Element, root: Element): boolean {
  for (let part: Element | null = element; part && part !== root; part = part.parentElement) if (isHidden(part) && !isOpenable(part)) return true;
  return false;
}

/** 外の CSS は読まないので、広く使われる class は名前で見分ける。 */
const HIDDEN_CLASS = '.d-none:not([class*="d-sm-"], [class*="d-md-"], [class*="d-lg-"], [class*="d-xl-"], [class*="d-xxl-"]), .hidden, .invisible, .dispNone, .hiddenStyle, .ui-helper-hidden, .ui-helper-hidden-accessible';

/** 初めの画面に出ない要素か。親が display: none かは見ない。文書から切り離した要素では、ページの CSS は効かない。 */
export function isHidden(element: Element): boolean {
  // ルビの括弧は、ルビを出せる画面では隠れるが、文字だけにするときは要る。
  if (element.localName === 'rp') return false;
  if (element.matches(HIDDEN_CLASS)) return true;
  // jsdom は、文書から切り離した要素のスタイルを計算しない。
  const style = element.isConnected ? element.ownerDocument.defaultView!.getComputedStyle(element) : (element as HTMLElement).style;
  if (!element.isConnected && element.hasAttribute('hidden') && !style?.display) return true;
  return style?.display === 'none' || style?.visibility === 'hidden';
}

/** 隠れていても、折りたたみやタブのように、利用者が押せば見える要素か。 */
export function isOpenable(element: Element): boolean {
  if (element.matches('.collapse, .tab-pane')) return true;
  if (element.id === '') return false;
  const controls = (element.getRootNode() as ParentNode).querySelectorAll('[aria-controls], [data-target], [data-bs-target], [data-toggle], [data-bs-toggle], [onclick], a[href^="javascript:" i]');
  return [...controls].some(control => {
    const targets = ['aria-controls', 'data-target', 'data-bs-target', 'href', 'onclick'].flatMap(name => control.getAttribute(name)?.split(/[\s#'"(),;]+/) ?? []);
    if (!targets.includes(element.id)) return false;
    // 押す所も見えなければ、開けない。
    for (let part: Element | null = control; part; part = part.parentElement) if (isHidden(part)) return false;
    return true;
  });
}

function render(nodes: Node | Iterable<Node>, isOmitted: (element: Element) => boolean): string {
  let text = '';
  const visit = (node: Node, preformatted: boolean): void => {
    if (node.nodeType === 3) {
      const value = node.textContent ?? '';
      text += preformatted ? value.replace(/^(?=[^\S\n])/gm, INDENT) : value.replace(/\s+/g, ' ');
      return;
    }
    if (node.nodeType !== 1 || SKIPPED.has(node.nodeName)) return;
    if (node.nodeName === 'BR') {
      text += '\n';
      return;
    }
    if (isOmitted(node as Element)) return;
    const isBlock = BLOCKS.has(node.nodeName);
    if (isBlock) text += '\n';
    for (const child of node.childNodes) visit(child, preformatted || node.nodeName === 'PRE');
    if (isBlock) text += '\n';
    else if (node.nodeName === 'TD' || node.nodeName === 'TH') text += '\t';
  };
  for (const node of Symbol.iterator in nodes ? nodes : [nodes]) visit(node, false);
  return text
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/^ +(?=\S)/gm, '')
    .trim()
    .replaceAll(INDENT, '')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
}

/** 無ければ LAYOUT_CHANGED で止める。what は「教材名」のように、利用者に伝える名前。 */
export function requireElement(root: ParentNode, selector: string, what: string): Element {
  const element = root.querySelector(selector);
  if (!element) throw layoutChanged(`${what} (${selector})`);
  return element;
}

/** `<base>` を考えて、属性の URL を絶対 URL にする。属性が無いか、URL でなければ undefined。 */
export function absoluteUrl(element: Element, attribute: 'href' | 'src' | 'action'): string | undefined {
  const value = element.getAttribute(attribute);
  return value === null ? undefined : URL.parse(value, element.baseURI)?.href;
}

/** ページに複数ある設定の JSON を、後のものを優先して 1 つに重ねる。1 つも無ければ空。 */
export function readJsConfig(document: Document): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const script of document.querySelectorAll('script.js-config[type="application/json"]')) {
    let value: unknown;
    try {
      value = JSON.parse(script.textContent ?? '');
    } catch (error) {
      throw layoutChanged(`設定の JSON (script.js-config) (${(error as Error).name})`);
    }
    if (typeof value === 'object' && value !== null) Object.assign(merged, value);
  }
  return merged;
}
