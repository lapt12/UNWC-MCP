import { COURSE_ID, fakeId } from '../data.ts';
import { acs, escapeHtml, html } from '../http.ts';
import type { FakeRoute } from '../http.ts';
import { openReadable } from '../opening.ts';
import { findFakeContent } from '../state.ts';

export interface FakeMaterialPage {
  title: string;
  /** ページの URL。null なら、URL の無い項目 (見出しだけなど)。 */
  url: string | null;
  /** 添付の、サーバー上の名前と元の名前。 */
  attachment?: { file: string; name: string };
  /** 本体のファイル。BOOK_DIRECTORY からの相対パス。 */
  file?: string;
}

/** 本物では、リンク教材の ID が一覧と違う。添付の URL に使うのはこちら。 */
export const LINKED_ID = fakeId('リンク元の教材');
/** 本体のファイルの置き場所。本物では、リンク元の授業のものになる。 */
export const BOOK_DIRECTORY = `/webclass/data/course/20/${COURSE_ID}/`;
export const DATA = `${BOOK_DIRECTORY}${LINKED_ID}`;
const loadit = (file: string) => `/webclass/loadit.php?${new URLSearchParams({ lang: 'JAPANESE', file })}`;

/** 「資料」の試験で使う状態。 */
export function createMaterialState() {
  return {
    /** 教材 ID ごとのページ。無い資料は、文章 1 ページになる。 */
    books: new Map<string, FakeMaterialPage[]>([
      [
        fakeId('第1回 スライド'),
        [
          { title: 'はじめに “引用”; {括弧}', url: '/webclass/txtbk_show_text.php?no=1' },
          { title: 'スライド', url: '/webclass/txtbk_show_text.php?no=2', attachment: { file: fakeId('添付'), name: '第1回 配布 資料.pdf' }, file: `${LINKED_ID}/0123456789abcdef.pdf` },
          { title: '', url: '/webclass/txtbk_show_text.php?no=3', file: `${LINKED_ID}/0123456789abcdee.html` },
          { title: '動画', url: '/webclass/txtbk_show_text.php?no=4' }
        ]
      ]
    ]),
    /** ページと、枠の中の HTML ファイル。 */
    screens: new Map<string, string>([
      [
        '/webclass/txtbk_show_text.php?no=1',
        textPage(
          `<div class="contenttxt">本文の <b>1 行目</b>。<br>
<a href="/webclass/loadit.php?action=redirect&file=https%3A%2F%2Fexample.com%2Fmeeting%3Fid%3D1&course_id=${COURSE_ID}&contents_id=${LINKED_ID}">録画</a>
<a href="handout/list.csv?acs_=${acs()}">表</a> <img src="fig 1.png" alt="図 1"></div><hr>`
        )
      ],
      ['/webclass/txtbk_show_text.php?no=2', jumpPage(loadit(`${DATA}/0123456789abcdef.pdf`))],
      [loadit(`${DATA}/0123456789abcdef.pdf`), framePage(`${DATA}/0123456789abcdef.pdf`)],
      ['/webclass/txtbk_show_text.php?no=3', framePage(`${DATA}/0123456789abcdee.html`)],
      [`${DATA}/0123456789abcdee.html`, '<!DOCTYPE html><html><head><title>題</title><style>p{}</style></head><body><h1>見出し</h1><p>説明 <a href="#top">上へ</a></p></body></html>'],
      [
        '/webclass/txtbk_show_text.php?no=4',
        textPage(`<div class='contentfile'><video id='video' controls><script>
var hls = new Hls(); hls.loadSource('${DATA}/playlist_1280x720&16x9.m3u8');
</script></video><a href='javascript:videoResize()'>&raquo; 大きさ</a></div>`)
      ]
    ])
  };
}

export function textPage(body: string): string {
  return `<html><head><script id="json-data" class="js-config" type="application/json">{"contents_id":"${LINKED_ID}"}</script>
<title> - WebClass</title><BASE href="${DATA}/" /></head>
<body>
${body}</body></html>`;
}

/** PDF のページは、JavaScript で枠の画面へ移す。 */
function jumpPage(url: string): string {
  return `<html><head><script type="text/javascript">
	window.location.href="${escapeHtml(url)}".replace(/&amp;/g,"&");
</script><title>PageJump - WebClass</title></head><body><a href="${escapeHtml(url)}"></a></body></html>`;
}

export function framePage(file: string): string {
  const query = `file=${encodeURIComponent(file)}&amp;lang=JAPANESE`;
  const view = file.endsWith('.html') ? file : `/webclass/loadit.php?action=pdfViewer&amp;${query}`;
  return `<html><head>
</head>
<frameset frameborder="0" border="0" framespacing="0" rows="40,*">
  <frame src="/webclass/loadit.php?action=providePDF&amp;${query}">
  <frame src="${view}" noresize>
</frameset>
</html>`;
}

export function phpSerialize(value: unknown): string {
  if (value === null) return 'N;';
  if (typeof value === 'boolean') return `b:${Number(value)};`;
  if (typeof value === 'number') return `${Number.isInteger(value) ? 'i' : 'd'}:${value};`;
  if (typeof value === 'string') return `s:${Buffer.byteLength(value)}:"${value}";`;
  // PHP は、整数の形のキーを整数にする。
  const entries = Object.entries(value as object).map(([key, child]) => phpSerialize(/^\d+$/.test(key) ? Number(key) : key) + phpSerialize(child));
  return `a:${entries.length}:{${entries.join('')}}`;
}

/** スマートフォン用の最初の画面。persistentValues の中も、本物の 1 件と同じ形にする。 */
export function firstScreen(name: string, pages: readonly FakeMaterialPage[]): string {
  const saved = {
    bookmark: 1,
    content: Object.fromEntries(
      pages.map(({ title, url, attachment, file = '' }, index) => [
        index + 1,
        {
          H2: title,
          TEXT: fakeId(`${index + 1} ページ目`),
          FILE: file,
          ...(attachment && { ATTACH: { contents: attachment.file, file_name: attachment.name } }),
          url: url && pageUrl(url, file),
          chapter: 1,
          section: index + 1
        }
      ])
    ),
    contents_id: LINKED_ID,
    end_page: String(pages.length),
    style: { contents_id: LINKED_ID, show_content: '1', textbook_offset: '0', show_title: '1', enable_bookmark: '0' }
  };
  const encoded = Buffer.from(phpSerialize(saved)).toString('base64');
  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><base href="${DATA}/" ><title>${escapeHtml(name)} - WebClass</title></head><body>
<div data-role="page" ><div data-role="header" data-position="fixed"><h1>資料</h1><a href='javascript:TextbookClient.finish()'>終了</a></div>
<div data-role="content"><h2 class='wcl_pageMainTitle'>${escapeHtml(name)}</h2>
<form name="TextbookForm" id="Textbook" method="post" enctype="multipart/form-data" autocomplete="off">
<input type="hidden" name="TxtbkSession[cmd]" value=""><input type='hidden' name="TxtbkSession[cmdData]" value="">
<input type="hidden" name="TxtbkSession[persistentValues]" value="${encoded}"><input type="hidden" id='RemainSecondAtStart' name="RemainSeconds" value="-1" >
<h3></h3><div v-pre></div></form></div></div>
</body></html>`;
}

/** ページの URL。kakuu は、道具の結果に出てはいけない値。 */
function pageUrl(url: string, file: string): string {
  if (!url.startsWith('/webclass/')) return url;
  return `${url}&${new URLSearchParams({ file, kakuu: `/opt/kakuu${BOOK_DIRECTORY}`, contents_url: BOOK_DIRECTORY, contents_id: LINKED_ID })}`;
}

/** pageUrl が足した項目を除いた、screens のキー。項目が欠けるか変わっていれば、見つからない URL にする。 */
function screenKey(path: string, query: URLSearchParams): string {
  const key = query.size > 0 ? `${path}?${query}` : path;
  if (path !== '/webclass/txtbk_show_text.php') return key;
  const [short = ''] = key.split('&file=');
  return pageUrl(short, query.get('file') ?? '') === key ? short : 'broken';
}

/**
 * 資料のページ。開く流れは、教材の種類が「資料」のときだけ受け持ち、ほかは undefined を返す。
 */
export const materialsRoute: FakeRoute = (request, state) => {
  const { method, path, query } = request;
  const screen = method === 'GET' && state.materials.screens.get(screenKey(path, query));
  if (screen) return html(screen);

  const content = findFakeContent(state, query.get('set_contents_id'));
  if (content?.kind !== '資料') return undefined;
  if (method === 'GET' && path === '/webclass/mbl.php/textbooks/') {
    const url = `/webclass/txtbk_show_text.php?name=${content.id}`;
    const pages = state.materials.books.get(content.id);
    if (!pages) state.materials.screens.set(url, textPage(`<div class="contenttxt">${escapeHtml(content.name)} の本文</div><hr>`));
    return html(firstScreen(content.name, pages ?? [{ title: '', url }]));
  }
  return openReadable(request, state, content, { frame: 'txtbk_frame.php', mobile: '/webclass/mbl.php/textbooks/' });
};
