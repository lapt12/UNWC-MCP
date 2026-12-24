import { layoutChanged } from '../errors.ts';
import { blockText, isHidden, oneLine, readJsConfig, textOf, withDocument } from '../html/dom.ts';
import type { QuestionBody, QuestionMedia, QuestionPart } from './types.ts';

/** 1 ページ 1 問の設問の画面 (question_url の応答)。 */
export function parseQuestionPage(html: string, url: string): Promise<QuestionBody[]> {
  return withDocument(html, url, document => {
    if (!document.querySelector('div.question')) throw layoutChanged('設問文 (div.question)');
    prepare(document);
    // 添付は div.question の外にある。設問文の中の余分な </div> で文がはみ出すこともあるので、ページ全体を読む。
    return collect([{ questionNo: null, root: document.body }], document);
  });
}

/**
 * 回答の画面にある、担当者が付けた添付。実物では、1 ページ 1 問の画面の、解答欄の前に出る。
 * questionNo は、すぐ前にある設問の番号。設問文の無い 1 ページ 1 問の画面では null。
 */
export function parseAttachments(html: string, url: string): Promise<{ questionNo: number | null; media: QuestionMedia }[]> {
  return withDocument(html, url, document => {
    const questions = [...document.querySelectorAll(QUESTION)];
    return [...document.querySelectorAll('form[name="answer_form"] a[href*="file_down.php"]')].flatMap(link => {
      // 解答欄の中のリンクは、提出したファイルかもしれない (未確認)。
      if (link.closest('fieldset[id^="QF_"], .d-and-d-upload') || [link, ...ancestorsOf(link)].some(isConcealed)) return [];
      const target = URL.parse(link.getAttribute('href')!, document.baseURI);
      const media = attachmentOf(target);
      if (!media || !['attach', null].includes(target!.searchParams.get('target_type'))) return [];
      const question = questions.findLast(candidate => candidate.compareDocumentPosition(link) & candidate.DOCUMENT_POSITION_FOLLOWING);
      return [{ questionNo: question ? questionNoOf(question) : null, media }];
    });
  });
}

function* ancestorsOf(element: Element): Generator<Element> {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) yield parent;
}

/** file_down.php のリンク。名前はクエリーにある。 */
function attachmentOf(url: URL | null): QuestionMedia | undefined {
  if (!url || !/^https?:$/.test(url.protocol) || !url.pathname.endsWith('/file_down.php')) return undefined;
  const name = oneLine(url.searchParams.get('file_name') ?? '');
  return { type: /\.pdf$/i.test(name) ? 'pdf' : 'file', url: url.href, name: name || '添付ファイル' };
}

const QUESTION = 'dl.question';
/** ここから次の設問までが解答欄。後の 2 つは、記述式とレポートの画面のための備え (未確認)。 */
const ANSWER = '.answer-form-container, fieldset[id^="QF_"], [name^="QuestionAnswer["], .d-and-d-upload';
const MEDIA = 'audio, a[href], img, object, embed, iframe, video';

/** 全問を 1 ページに出す画面 (dqstn_answer_all.php) の中の設問文。 */
export function parseAllQuestions(html: string, url: string): Promise<QuestionBody[]> {
  return withDocument(html, url, document => {
    prepare(document);
    const marks = [...document.querySelectorAll(`${QUESTION}, ${ANSWER}`)];
    const starts = marks.filter(mark => mark.matches(QUESTION));
    const numbers = starts.map(questionNoOf);
    if (numbers.length === 0 || new Set(numbers).size !== numbers.length) throw layoutChanged('設問の番号 (dl.question)');
    assertPaired(marks);

    const roots = starts.map((start, index) => {
      // 閉じ忘れのタグがあると、後の設問が前の設問の中に入る。文書の順で、解答欄か次の設問の手前までを切り出す。
      const range = document.createRange();
      range.setStartBefore(start);
      const end = marks[marks.indexOf(start) + 1];
      if (end) range.setEndBefore(end);
      else range.setEndAfter(document.body.lastChild ?? start);
      const root = range.cloneContents();
      root.querySelector(`${QUESTION} > dt`)?.remove();
      root.prepend(leadIn(start, marks[marks.indexOf(start) - 1], document));
      return { questionNo: numbers[index]!, root };
    });
    return collect(roots, document);
  });
}

/** 前の解答欄と設問の間にある文 (大問の説明など)。実物では空だったが、あれば落とさずに次の設問へ付ける (未確認)。 */
function leadIn(start: Element, previous: Element | undefined, document: Document): DocumentFragment | '' {
  const answer = previous?.closest('.answer-form-container');
  // 解答欄の終わりが分からないときは、選択肢を次の設問の文と取り違えないよう、読まない。
  if (previous && !answer) return '';
  const range = document.createRange();
  if (answer) range.setStartAfter(answer);
  else range.setStart(document.body, 0);
  range.setEndBefore(start);
  const between = range.cloneContents();
  // 最初の設問の前には、WebClass の側の script がある。
  for (const element of between.querySelectorAll(answer ? '[hidden], button, noscript' : '[hidden], button, noscript, script')) element.remove();
  return blockText(between.childNodes) !== '' || between.querySelector(MEDIA) ? between : '';
}

function questionNoOf(question: Element): number {
  const no = /^id_question_(\d+)$/.exec(question.id)?.[1];
  if (no === undefined) throw layoutChanged('設問の番号 (dl.question)');
  return Number(no);
}

/** 設問文と解答欄の組がずれていたら止める。違う設問に答えるのを防ぐ。 */
function assertPaired(marks: Element[]): void {
  let current: number | undefined;
  for (const mark of marks) {
    if (mark.matches(QUESTION)) {
      current = questionNoOf(mark);
      continue;
    }
    const answer = /^QF_(\d+)$/.exec(mark.id)?.[1] ?? /^QuestionAnswer\[(\d+)\]/.exec(mark.getAttribute('name') ?? '')?.[1];
    if (answer !== undefined && Number(answer) !== current) throw layoutChanged('設問文と解答欄の対応');
  }
}

/** 設問文の切り出しの前に、画面に出る形へ近づける。 */
function prepare(document: Document): void {
  expandPreviews(document);
  markHidden(document);
}

/** 新しいエディターの本文は属性にあり、script が表示する (実物は未確認)。 */
function expandPreviews(document: Document): void {
  const places = [...document.querySelectorAll('.previewPlace')].filter(place => !place.closest(ANSWER));
  if (places.length === 0) return;
  const base = readJsConfig(document)['question_file_base_url'];
  for (const place of places) {
    const source = place.getAttribute('data-initial-source');
    if (source === null) throw layoutChanged('設問文 (.previewPlace)');
    place.innerHTML = source;
    for (const element of place.querySelectorAll('[src^="@file/"], [href^="@file/"]')) {
      if (typeof base !== 'string' || base === '') throw layoutChanged('設問の添付ファイルの場所 (question_file_base_url)');
      const attribute = element.hasAttribute('src') ? 'src' : 'href';
      // つなぎ方は未確認。
      element.setAttribute(attribute, `${base.replace(/\/$/, '')}/${element.getAttribute(attribute)!.slice('@file/'.length)}`);
    }
  }
}

/** 外の CSS (実物が読み込む Bootstrap) で閉じている要素。その CSS は取らないので、class の名前で見分ける。 */
const CLOSED = '.collapse:not(.in, .show), .hide';
const isZero = (value: string): boolean => /^0*\.?0+(?:[a-z]+|%)?$/i.test(value);

/** 初めの画面で見えない要素か。押せば開く文も、見えないものとする。文書から切り離すと読めない。 */
export function isConcealed(element: Element): boolean {
  if (element.localName === 'rp') return false;
  if (isHidden(element) || element.matches(CLOSED)) return true;
  const styleOf = (target: Element) => target.ownerDocument.defaultView!.getComputedStyle(target);
  const { opacity, fontSize } = styleOf(element);
  if (isZero(opacity)) return true;
  // 空白を消すために親だけを 0 にし、中の文の大きさを戻す書き方がある。
  return isZero(fontSize) && [...element.querySelectorAll('*')].every(child => ['', fontSize].includes(styleOf(child).fontSize));
}

/** 画面に出ない文を除く。スタイルは文書から切り離すと読めないので、先に hidden の印を付ける。 */
function markHidden(document: Document): void {
  const hidden = [...document.body.querySelectorAll('*')].filter(element => {
    if (element.matches('script, style, noscript, template, rp, audio') || element.closest(ANSWER)) return false;
    if (textOf(element) === '' && !element.matches('img, :has(img)')) return false;
    if (element.matches(`.question, :has(.question, ${ANSWER})`)) return false;
    return isConcealed(element);
  });
  for (const element of hidden) element.setAttribute('hidden', '');
}

type Root = HTMLElement | DocumentFragment;

function collect(roots: { questionNo: number | null; root: Root }[], document: Document): QuestionBody[] {
  return roots.map(({ questionNo, root }) => {
    const parts = hasScript(root) ? [SCRIPT_NOTICE] : [];
    for (const element of root.querySelectorAll('noscript')) element.remove();

    const lost = new Set<string>();
    const media = takeMedia(root, document, lost);
    for (const element of root.querySelectorAll('[hidden]')) {
      if (textOf(element) !== '' || element.matches('img, :has(img)')) lost.add('初めは画面に出ない文か画像');
      element.remove();
    }
    for (const raw of root.querySelectorAll('textarea, xmp')) {
      // 閉じ忘れると、後ろの要素の属性までが文字になる。
      if (!/<\/\w/.test(raw.textContent)) continue;
      lost.add('HTML の入った入力欄');
      raw.remove();
    }
    markUp(root);
    const text = blockText(root.childNodes);
    return { questionNo, text, parts: lost.size > 0 ? [...parts, lostNotice(lost)] : parts, media };
  });
}

/** script で動く部品 (読み上げ、並べ替えなど)。形が教材ごとに違うので、中身を読まない。 */
const SCRIPT_NOTICE: QuestionPart = {
  kind: 'notice',
  label: '読めない部品',
  text: 'この設問には、画面の script で動く部品がある。ここからは中身を読めず、設問文や音声、選択肢が欠けているおそれがあるので、ブラウザーで確かめる。'
};

function hasScript(root: Root): boolean {
  return [...root.querySelectorAll('script, button[onclick], input[onclick]')].some(element => {
    if (!isInQuestion(element, root)) return false;
    if (element.localName !== 'script') return true;
    if (!/^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script)$/i.test(element.getAttribute('type')?.trim() ?? '')) return false;
    return element.hasAttribute('src') || element.textContent?.trim() !== '';
  });
}

/** root がページ全体のときに、WebClass の側の script と分ける。設問文の中の余分な閉じタグではみ出した部品は、設問と同じ表のセルに残る。 */
function isInQuestion(element: Element, root: Root): boolean {
  const question = root.nodeType === root.DOCUMENT_FRAGMENT_NODE ? null : root.querySelector('.question');
  if (!question || question.contains(element)) return true;
  return question.parentElement?.localName === 'td' && question.parentElement.contains(element);
}

/** 渡せるものが何も無い設問に、そのことを書く。 */
export function noteEmpty(questions: readonly QuestionBody[]): void {
  for (const { text, parts, media } of questions) {
    if (text || parts.length + media.length > 0) continue;
    parts.push(lostNotice(new Set(['文も画像も音声も見つからない設問'])));
  }
}

function lostNotice(lost: ReadonlySet<string>): QuestionPart {
  return {
    kind: 'notice',
    label: '渡せない内容',
    text: `この設問には、ここから渡せない内容 (${[...lost].join('、')}) がある。答えるのに要りそうなら、ブラウザーで確かめる。`
  };
}

const MEDIA_LABELS: Readonly<Record<QuestionMedia['type'], string>> = { image: '画像', audio: '音声', pdf: 'PDF', file: 'ファイル' };
const EXTENSIONS: readonly (readonly [QuestionMedia['type'], RegExp])[] = [
  ['image', /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i],
  ['audio', /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|wma)$/i],
  ['pdf', /\.pdf$/i]
];

/** 画像、音声、PDF を集め、文の中の元の場所に「[画像 1]」のような印を残す。番号は media の並び (1 から)。 */
function takeMedia(root: Root, document: Document, lost: Set<string>): QuestionMedia[] {
  const media: QuestionMedia[] = [];
  const add = (type: QuestionMedia['type'], url: URL, name = lastSegment(url)): string => {
    let index = media.findIndex(item => item.url === url.href);
    if (index < 0) index = media.push({ type, url: url.href, name }) - 1;
    return `[${MEDIA_LABELS[type]} ${index + 1}]`;
  };
  const resolve = (element: Element, attribute: string): URL | null => {
    const value = element.getAttribute(attribute)?.trim();
    const url = value ? URL.parse(value, document.baseURI) : null;
    return url && /^https?:$/.test(url.protocol) ? url : null;
  };

  for (const element of root.querySelectorAll(MEDIA)) {
    // 上で置き換えた a や audio の中身。
    if (!root.contains(element)) continue;
    const isHidden = element.closest('[hidden]') !== null;
    if (element.localName === 'audio') {
      // 自作のボタンで鳴らす音声は、audio の要素が隠れている。
      const source = [element, ...element.querySelectorAll('source')].find(candidate => candidate.hasAttribute('src'));
      const url = source ? resolve(source, 'src') : null;
      if (!url) lost.add('場所の分からない音声');
      element.replaceWith(url ? add('audio', url) : '');
    } else if (isHidden) {
      continue;
    } else if (element.localName === 'a') {
      const url = resolve(element, 'href');
      if (!url) {
        if (/^\s*javascript:/i.test(element.getAttribute('href')!)) lost.add('script で開くリンク');
        continue;
      }
      if (isShowImage(url)) {
        // href が原寸で、中の img は縮小版。
        const thumbnail = element.querySelector('img');
        const shown = thumbnail && resolve(thumbnail, 'src');
        element.replaceWith(add('image', url, shown && !isShowImage(shown) ? lastSegment(shown).replace(/^s_/, '') : '画像'));
        continue;
      }
      const attachment = attachmentOf(url);
      if (attachment) {
        element.after(add(attachment.type, url, attachment.name));
        continue;
      }
      const type = typeOf(url);
      const opens = new URL(url);
      opens.hash = '';
      if (type) element.after(add(type, url));
      else if (url.hostname !== new URL(document.URL).hostname) {
        if (oneLine(element.textContent) !== url.href) element.append(` (${url.href})`);
      } else if (opens.href !== document.URL && opens.href !== document.baseURI) lost.add('WebClass の中のファイルかページへのリンク');
    } else if (element.localName === 'img') {
      const url = resolve(element, 'src');
      if (!url) lost.add('場所の分からない画像');
      element.replaceWith(url ? add('image', url, isShowImage(url) ? '画像' : undefined) : '');
    } else {
      const url = element.localName === 'video' ? null : resolve(element, element.localName === 'object' ? 'data' : 'src');
      const type = url && typeOf(url, element.getAttribute('type'));
      if (!type) lost.add('埋め込まれた動画かページ');
      element.replaceWith(type ? add(type, url) : '');
    }
  }
  // svg と MathML は、中の文字だけを残すと、図の線や分数の形が消える。
  if ([...root.querySelectorAll('canvas, svg, math, math-field')].some(element => !element.closest('[hidden]') && !(element.localName === 'math-field' && textOf(element)))) {
    lost.add('図か数式');
  }
  return media;
}

function isShowImage(url: URL): boolean {
  return url.pathname.endsWith('/show_image.php');
}

function typeOf(url: URL, contentType: string | null = null): QuestionMedia['type'] | undefined {
  if (contentType === 'application/pdf') return 'pdf';
  const major = contentType?.split('/')[0];
  if (major === 'audio' || major === 'image') return major;
  return EXTENSIONS.find(([, pattern]) => pattern.test(url.pathname))?.[0];
}

function lastSegment(url: URL): string {
  const last = url.pathname.split('/').at(-1) || url.hostname;
  try {
    return oneLine(decodeURIComponent(last));
  } catch {
    return last;
  }
}

/** 下線は「下線部を直せ」、上線は論理式の否定のように、設問の意味を持つ。 */
const MARKS: readonly (readonly [selector: string, before: string, after: string])[] = [
  ['sup', '^{', '}'],
  ['sub', '_{', '}'],
  ['u, [style*="underline"]', '<u>', '</u>'],
  ['s, del, strike, [style*="line-through"]', '<s>', '</s>'],
  ['[style*="overline"]', '<overline>', '</overline>']
];

/** 文字だけにすると意味が変わる見た目を、記号で残す。 */
function markUp(root: Root): void {
  for (const [selector, before, after] of MARKS) {
    for (const element of root.querySelectorAll(selector)) {
      const text = textOf(element);
      // 注の番号は、そのままで読める。(2) は、微分の階数のこともあるので印を付ける。
      if (before === '^{' && /^[※†①-⑳]/.test(text)) continue;
      // 10 の 2 の 3 乗のような入れ子は残し、二重の下線は 1 つにする。
      if (element.textContent === '' || (before.startsWith('<') && element.parentElement?.closest(selector))) continue;
      if (text !== '') wrap(element, before, after);
      // 下線を引いた空白は、穴埋めの空所。
      else if (before === '<u>') element.replaceWith('____');
    }
  }
  for (const input of root.querySelectorAll('input:not([type]), input[type="text"], input[type="number"], textarea:empty')) input.replaceWith('____');
  for (const select of root.querySelectorAll('select')) {
    select.replaceWith(`[${[...select.options].map(textOf).filter(Boolean).join(' / ')}]`);
  }
  // 解答欄が A、B で選ばせる選択肢が、ol の番号だけで示されていることがある。
  for (const list of root.querySelectorAll('ol')) {
    const style = /list-style(?:-type)?\s*:[^;]*?\b(none|(?:upper|lower)-(?:alpha|latin|roman))/.exec(list.getAttribute('style') ?? '')?.[1];
    if (style === 'none') continue;
    const type = (style && LIST_TYPES[style]) ?? list.getAttribute('type');
    let no = integer(list.getAttribute('start')) ?? 1;
    for (const item of list.children) {
      if (item.localName !== 'li') continue;
      no = integer(item.getAttribute('value')) ?? no;
      item.prepend(`${listNumber(no, type)}. `);
      no++;
    }
  }
}

const LIST_TYPES: Readonly<Record<string, string>> = {
  'upper-alpha': 'A',
  'upper-latin': 'A',
  'lower-alpha': 'a',
  'lower-latin': 'a',
  'upper-roman': 'I',
  'lower-roman': 'i'
};
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii'];

function integer(value: string | null): number | undefined {
  const number = Number.parseInt(value ?? '', 10);
  return Number.isNaN(number) ? undefined : number;
}

function wrap(element: Element, before: string, after: string): void {
  element.prepend(before);
  element.append(after);
}

function listNumber(no: number, type: string | null): string {
  if (type === 'i' || type === 'I') {
    const roman = ROMAN[no - 1] ?? String(no);
    return type === 'I' ? roman.toUpperCase() : roman;
  }
  if ((type !== 'A' && type !== 'a') || no < 1 || no > 26) return String(no);
  return String.fromCharCode(type.charCodeAt(0) + no - 1);
}
