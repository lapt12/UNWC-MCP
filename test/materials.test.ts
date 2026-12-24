import assert from 'node:assert/strict';
import { test } from 'node:test';

import { materialChecks } from '../src/checks/materials.ts';
import { runChecks } from '../src/checks/run.ts';
import { MAX_RESULT_LENGTH } from '../src/tools/support.ts';
import { isFileUrl } from '../src/webclass/attachments.ts';
import { parseMaterialPage, parseMaterialPages } from '../src/webclass/materials.ts';
import { unserialize } from '../src/webclass/php.ts';
import { COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { html, isOpening, isStart, pageJump } from './fake-webclass/http.ts';
import { BOOK_DIRECTORY, DATA, framePage, LINKED_ID, phpSerialize, textPage } from './fake-webclass/routes/materials.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';
import type { World } from './helpers.ts';

interface Material {
  name: string;
  pages: { page: number; title: string; attachment: { name: string; url: string | null } | null; file_url?: string }[];
  page: number;
  text: string;
  next_offset: number | null;
  total_length: number;
  files: { kind: string; name: string; url: string }[];
  videos: string[];
  notes: string[];
}

const FIRST = fakeId('第1回 スライド');
const SECOND = fakeId('第2回 スライド');

async function open(t: Parameters<typeof createWorld>[0]) {
  const world = await createWorld(t);
  const { client } = await connectClient(t, world.ctx);
  const call = (contents_id: string, more = {}) => client.callTool({ name: 'webclass_read_material', arguments: { course_id: COURSE_ID, contents_id, ...more } });
  return { ...world, client, call, read: async (contents_id: string, more = {}) => dataOf<Material>(await call(contents_id, more)) };
}

const paths = (fake: World['fake'], path: string) => fake.requests.filter(request => request.path === path);

test('webclass_read_material: 文章のページの文と、リンクの行き先、ページの一覧を返す', async t => {
  const { fake, read } = await open(t);
  const data = await read(FIRST);
  const file = new URLSearchParams({ target_type: 'attach', file: fakeId('添付'), contents_id: LINKED_ID, file_name: '第1回 配布 資料.pdf' });
  const base = `${fake.baseUrl}${DATA}`;
  assert.deepEqual(data.pages, [
    { page: 1, title: 'はじめに “引用”; {括弧}', attachment: null },
    {
      page: 2,
      title: 'スライド',
      attachment: { name: '第1回 配布 資料.pdf', url: `${fake.baseUrl}/webclass/file_down.php?${file}` },
      file_url: `${base}/0123456789abcdef.pdf`
    },
    { page: 3, title: '', attachment: null, file_url: `${base}/0123456789abcdee.html` },
    { page: 4, title: '動画', attachment: null }
  ]);
  assert.equal(data.text, `本文の 1 行目。\n録画 <https://example.com/meeting?id=1> 表 <${base}/handout/list.csv> [画像 図 1 <${base}/fig%201.png>]`);
  assert.deepEqual([data.name, data.page, data.next_offset, data.files, data.videos, data.notes], ['第1回 スライド', 1, null, [], [], []]);
  // 外へのリンクは開かず、info のセッションで資料を開かない。
  assert.equal(paths(fake, '/webclass/loadit.php').length, 0);
  assert.equal(paths(fake, '/webclass/do_contents.php').length, 1);
});

test('webclass_read_material: PDF のページは、枠を開かずに添付と本体の URL を返す', async t => {
  const { fake, read } = await open(t);
  const { files, text, notes } = await read(FIRST, { page: 2 });
  // 中身が入っていないことと、次にすることを伝える。
  assert.match(notes.join(), /PDF の中身は text に入っていない。.*webclass_download_file.*手元のファイルを読む道具/);
  const attachment = new URL(files[0]!.url);
  assert.equal(attachment.pathname, '/webclass/file_down.php');
  assert.deepEqual(Object.fromEntries(attachment.searchParams), {
    target_type: 'attach',
    file: fakeId('添付'),
    contents_id: LINKED_ID,
    file_name: '第1回 配布 資料.pdf'
  });
  assert.deepEqual(files.map(({ kind, name }) => [kind, name]), [
    ['attachment', '第1回 配布 資料.pdf'],
    ['pdf', 'スライド.pdf']
  ]);
  assert.equal(files[1]!.url, `${fake.baseUrl}${DATA}/0123456789abcdef.pdf`);
  assert.equal(text, '');
  // 枠の画面までは移る。その中の枠 (action=…) は開かない。
  assert.deepEqual(paths(fake, '/webclass/loadit.php').map(({ query }) => query.get('action')), [null]);
});

test('webclass_read_material: HTML ファイルの文と、動画の URL を返す', async t => {
  const { fake, read } = await open(t);
  const page = await read(FIRST, { page: 3 });
  assert.equal(page.text, '見出し\n\n説明 上へ');
  assert.deepEqual(page.files, [{ kind: 'html', name: '第1回 スライド.html', url: `${fake.baseUrl}${DATA}/0123456789abcdee.html` }]);
  const video = await read(FIRST, { page: 4 });
  assert.deepEqual([video.text, video.videos, video.notes], ['', [`${fake.baseUrl}${DATA}/playlist_1280x720&16x9.m3u8`], []]);
});

/** 教材を開いてからの要求。資料の PC 用の画面は frameset なので、スマートフォン用の画面へ移る。 */
const trail = (fake: World['fake']) => {
  const requests = fake.requests.slice(fake.requests.findIndex(isOpening));
  return requests.map(({ method, path, query }) => `${method} ${path.replace('/webclass/', '')}${query.has('mbl') ? ' (mbl)' : ''}`);
};
const START = ['GET txtbk_frame.php', 'GET mbl.php/textbooks/', 'GET txtbk_show_text.php'];
const usedCount = (fake: World['fake'], id: string) => fake.state.courses[0]!.folders.flatMap(({ contents }) => contents).find(content => content.id === id)!.execCount;

test('webclass_read_material: PC 用の画面から、スマートフォン用の画面へ移って読む', async t => {
  const { fake, read } = await open(t);
  const before = usedCount(fake, FIRST) ?? 0;
  await read(FIRST);
  assert.deepEqual(trail(fake), ['GET do_contents.php', ...START]);
  assert.equal(usedCount(fake, FIRST), before + 1);
});

test('webclass_read_material: 説明画面で止まった資料は、「開始」だけを 1 回送る', async t => {
  const { fake, read } = await open(t);
  assert.equal((await read(SECOND)).text, '第2回 スライド の本文');
  const starts = fake.requests.filter(isStart);
  assert.deepEqual(starts.map(request => request.fields), [[['next', '開始']]]);
  // 種類の出るスマートフォン用の説明画面から送る。
  assert.deepEqual(trail(fake), ['GET do_contents.php', 'GET show_frame.php', 'GET show_info.php (mbl)', 'POST show_info.php (mbl)', 'GET do_contents.php', ...START]);
  assert.equal(usedCount(fake, SECOND), 1);
});

test('webclass_read_material: 開いた後の画面だけが取れなければ、開けたか分からないと伝える', async t => {
  const { fake, call } = await open(t);
  const before = usedCount(fake, FIRST) ?? 0;
  fake.state.faults.push({ path: /mbl\.php\/textbooks/, effect: 500, times: 3 });
  assert.match(textOfResult(await call(FIRST)), /^\[OPERATION_UNCERTAIN\] 教材を開けたか分からない: 開いた後の画面を取れなかった/);
  assert.equal(usedCount(fake, FIRST), before + 1);
  // 説明画面なら、まだ使っていない。
  fake.state.faults.push({ path: /show_info/, effect: 500, times: 3 });
  assert.match(textOfResult(await call(SECOND)), /^\[HTTP_ERROR\]/);
  assert.equal(usedCount(fake, SECOND), 0);
});

test('webclass_read_material: 説明画面へ移る途中で切れたら、ログインし直して開き直す', async t => {
  const { fake, read } = await open(t);
  let isExpired = true;
  fake.routes.unshift(({ path }) => {
    if (!isExpired || !path.endsWith('/show_frame.php')) return undefined;
    isExpired = false;
    return pageJump();
  });
  assert.equal((await read(SECOND)).text, '第2回 スライド の本文');
  assert.deepEqual([usedCount(fake, SECOND), fake.requests.filter(isStart).length], [1, 1]);
});

test('webclass_read_material: スマートフォン用の画面への移動が無い frameset では、読めたことにせずに止まる', async t => {
  const { fake, call } = await open(t);
  fake.routes.unshift(({ path }) =>
    path === '/webclass/txtbk_frame.php'
      ? html("<html><frameset rows='55,*'><frame src='title_simple.php'><frame src='txtbk_show_text.php'></frameset></html>")
      : undefined
  );
  assert.match(textOfResult(await call(FIRST)), /^\[LAYOUT_CHANGED\]/);
});

test('webclass_read_material: 説明画面に別の教材や、資料でない教材が出たら、開始を送らない', async t => {
  const { fake, call } = await open(t);
  const posts = () => paths(fake, '/webclass/show_info.php').filter(request => request.method === 'POST').length;
  const infoScreen = (name: string, kind: string, button = "<input name='next' type='submit' value='開始'>") =>
    html(`<div data-role="header"><h1>${kind}</h1></div><h2 class="wcl_pageMainTitle">${name}</h2>
<form method="post" action="/webclass/show_info.php"><table id="ContentInfo"></table>${button}</form>`);
  let screen = infoScreen('中間試験', '資料');
  fake.routes.unshift(request => (request.path === '/webclass/do_contents.php' ? screen : undefined));
  assert.match(textOfResult(await call(SECOND)), /^\[UNSUPPORTED_PAGE\] 説明画面に出た教材の名前/);
  screen = infoScreen('第2回 スライド', 'テスト/アンケート');
  assert.match(textOfResult(await call(SECOND)), /^\[UNSUPPORTED_PAGE\] 説明画面の種類/);
  screen = infoScreen('第2回 スライド', '資料', '<span>[ 開始 ]</span>');
  assert.match(textOfResult(await call(SECOND)), /^\[NOT_AVAILABLE\]/);
  screen = infoScreen('第2回 スライド', '資料', "<input type='password' name='exec_password'><input name='next' type='submit' value='開始'>");
  assert.match(textOfResult(await call(SECOND)), /^\[NOT_AVAILABLE\].*パスワード/);
  assert.equal(posts(), 0);
  // 名前と種類が合えば送る。送っても説明画面のままなら、送り直さずに止まる。
  screen = infoScreen('第2回 スライド', '資料');
  fake.routes.unshift(request => (request.path === '/webclass/show_info.php' && request.method === 'POST' ? screen : undefined));
  assert.match(textOfResult(await call(SECOND)), /^\[UNSUPPORTED_PAGE\] 「開始」を送っても/);
  assert.equal(posts(), 1);
});

test('webclass_read_material: 資料でない教材、期間の外の資料、無いページは断る', async t => {
  const { fake, call } = await open(t);
  for (const name of ['第1回 レポート', '質問の部屋', '会議', '用語の確認 & 練習', '第1週のまとめ']) {
    assert.match(textOfResult(await call(fakeId(name))), /^\[VALIDATION\]/, name);
  }
  assert.match(textOfResult(await call(fakeId('無い教材'))), /^\[NOT_FOUND\]/);
  Object.assign(fake.state.courses[0]!.folders[0]!.contents[1]!, { start: '2020/04/01 09:00', end: '2020/04/08 23:59' });
  assert.match(textOfResult(await call(SECOND)), /^\[NOT_AVAILABLE\]/);
  assert.equal(paths(fake, '/webclass/do_contents.php').length, 0);
  assert.match(textOfResult(await call(FIRST, { page: 5 })), /^\[VALIDATION\] この資料は 4 ページ/);
});

test('webclass_read_material: 知らない形の画面では、空の結果を返さずに止まる', async t => {
  const { fake, call } = await open(t);
  const { books, screens } = fake.state.materials;
  screens.set('/webclass/txtbk_show_text.php?no=1', '<html><body><p>知らない形</p></body></html>');
  assert.match(textOfResult(await call(FIRST)), /^\[LAYOUT_CHANGED\]/);
  screens.set('/webclass/txtbk_show_text.php?no=1', '<frameset><frame src="/webclass/unknown.php"></frameset>');
  assert.match(textOfResult(await call(FIRST)), /^\[LAYOUT_CHANGED\]/);
  screens.set('/webclass/txtbk_show_text.php?no=1', '<frameset></frameset>');
  assert.match(textOfResult(await call(FIRST)), /^\[LAYOUT_CHANGED\]/);
  // URL のある項目が 1 つも無い。
  books.set(FIRST, [{ title: '見出し', url: null }]);
  assert.match(textOfResult(await call(FIRST)), /^\[LAYOUT_CHANGED\]/);
});

test('webclass_read_material: 外のサイトを指すページと、一覧の無い最初の画面', async t => {
  const { fake, read } = await open(t);
  fake.state.materials.books.set(FIRST, [{ title: '外', url: 'https://example.com/book' }]);
  assert.equal((await read(FIRST)).text, '別のページ <https://example.com/book>');
  fake.routes.unshift(request => (request.path === '/webclass/do_contents.php' ? html(textPage('<div class="contenttxt">そのまま</div>')) : undefined));
  const data = await read(FIRST);
  assert.deepEqual([data.text, data.pages], ['そのまま', [{ page: 1, title: '', attachment: null }]]);
});

test('webclass_read_material: 長い文は offset で続きを読める', async t => {
  const { fake, call } = await open(t);
  const lines = Array.from({ length: 6000 }, (_, index) => `${index} 行目 "引用"`);
  fake.state.materials.screens.set('/webclass/txtbk_show_text.php?no=1', textPage(`<div class="contenttxt">${lines.join('<br>')}</div>`));
  let text = '';
  for (let offset: number | null = 0; offset !== null; ) {
    const result = await call(FIRST, { offset });
    assert.ok(textOfResult(result).length <= MAX_RESULT_LENGTH);
    const data = dataOf<Material>(result);
    text += data.text;
    offset = data.next_offset;
  }
  assert.equal(text, lines.join('\n'));
});

test('webclass_read_material: 大きすぎて読めないページでも、添付と本体の URL を返す', async t => {
  const { fake, call, read } = await open(t);
  const { books, screens } = fake.state.materials;
  const url = '/webclass/txtbk_show_text.php?no=2';
  screens.set(url, textPage(`<div class='contentfile'><span class='contenttxt'>${'x'.repeat(8 * 1024 * 1024)}</span></div>`));
  const data = await read(FIRST, { page: 2 });
  assert.deepEqual([data.text, data.files.map(file => file.kind)], ['', ['attachment', 'pdf']]);
  assert.match(data.notes.join(), /読めなかった/);
  // 添付も本体も無ければ、返せるものが無いので止まる。
  books.set(FIRST, [{ title: '大きい', url }]);
  assert.match(textOfResult(await call(FIRST)), /^\[UNSUPPORTED_PAGE\]/);
  // 大きさのほかの誤りは、添付があっても隠さない。
  screens.delete(url);
  books.set(FIRST, [{ title: '添付', url, attachment: { file: 'a', name: 'a.pdf' } }]);
  assert.match(textOfResult(await call(FIRST)), /^\[NOT_FOUND\]/);
});

test('webclass_read_material: 本体の HTML ファイルが大きすぎても、ページの一覧と添付の URL を返す', async t => {
  const { fake, read } = await open(t);
  const { books, screens } = fake.state.materials;
  const url = '/webclass/txtbk_show_text.php?no=9';
  books.set(FIRST, [{ title: 'ノート', url, attachment: { file: fakeId('添付'), name: 'ノート.zip' } }]);
  screens.set(url, framePage(`${DATA}/big.html`));
  screens.set(`${DATA}/big.html`, 'x'.repeat(9 * 1024 * 1024));
  const data = await read(FIRST);
  assert.deepEqual([data.text, data.files.map(file => file.kind)], ['', ['attachment', 'html']]);
  assert.match(data.notes.join(), /読めなかった/);
});

test('webclass_read_material: 開いた後 (失敗したときも) は、覚えている授業ページの古い利用回数を返さない', async t => {
  const { fake, client, call } = await open(t);
  const count = async () => {
    const { contents } = dataOf<{ contents: { contents_id: string; exec_count: number }[] }>(await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } }));
    return contents.find(({ contents_id }) => contents_id === FIRST)!.exec_count;
  };
  const before = await count();
  await call(FIRST);
  assert.equal(await count(), before + 1);
  fake.state.materials.books.set(FIRST, []);
  assert.equal((await call(FIRST)).isError, true);
  assert.equal(await count(), before + 2);
});

test('webclass_read_material: ページが多くても、長い文を最後まで読める', async t => {
  const { fake, read } = await open(t);
  const { books, screens } = fake.state.materials;
  const url = '/webclass/txtbk_show_text.php?no=1';
  books.set(FIRST, Array.from({ length: 200 }, (_, index) => ({ title: `${index} ページ目の架空の題 ${'題'.repeat(40)}`, url })));
  const body = '長い文。'.repeat(12_000);
  screens.set(url, textPage(`<div class="contenttxt">${body}</div>`));
  let text = '';
  for (let offset: number | null = 0; offset !== null; ) {
    const data: Material = await read(FIRST, { offset });
    assert.equal(data.pages.length, 200);
    text += data.text;
    offset = data.next_offset;
  }
  assert.equal(text, body);
});

test('webclass_read_material: ページを開かずに、一覧の URL で添付を保存できる', async t => {
  const { fake, client, read } = await open(t);
  const data = Buffer.from('%PDF-1.7 架空');
  fake.state.files.byName.set('第1回 配布 資料.pdf', { contentType: 'application/pdf', data });
  const { url } = (await read(FIRST)).pages[1]!.attachment!;
  const saved = dataOf<{ size: number }>(await client.callTool({ name: 'webclass_download_file', arguments: { url } }));
  assert.equal(saved.size, data.length);
  assert.equal(paths(fake, '/webclass/do_contents.php').length, 1);
});

test('webclass_read_material: 1 回開くだけで、ほかのページの本体も保存できる', async t => {
  const { fake, client, read } = await open(t);
  const before = usedCount(fake, FIRST) ?? 0;
  const book = fake.state.materials.books.get(FIRST)!;
  book.push({ title: '図', url: '/webclass/txtbk_show_text.php?no=5', file: `${LINKED_ID}/0123456789abcdaa.png` });
  const { pages } = await read(FIRST);
  const data = Buffer.from('架空の画像');
  fake.routes.unshift(({ path }) => (path === `${DATA}/0123456789abcdaa.png` ? { status: 200, headers: { 'content-type': 'image/png' }, body: data } : undefined));
  const saved = dataOf<{ path: string; size: number }>(await client.callTool({ name: 'webclass_download_file', arguments: { url: pages[4]!.file_url, file_name: '図.png' } }));
  assert.deepEqual([saved.path.endsWith('/図.png'), saved.size], [true, data.length]);
  assert.equal(usedCount(fake, FIRST), before + 1);
});

test('webclass_read_material: 画面から URL の分からない画像は、一覧の本体の URL で返す', async t => {
  const { fake, call, read } = await open(t);
  const { books, screens } = fake.state.materials;
  const url = '/webclass/txtbk_show_text.php?no=5';
  const image = `<div class="contentfile"><img src="/webclass/show_image.php?c=${Buffer.from('/opt/kakuu/himitsu').toString('base64')}"></div>`;
  books.set(FIRST, [{ title: '図', url, file: `${LINKED_ID}/0123456789abcdaa.PNG` }]);
  screens.set(url, textPage(image));
  const data = await read(FIRST);
  assert.deepEqual([data.files, data.notes], [[{ kind: 'image', name: '図.png', url: `${fake.baseUrl}${DATA}/0123456789abcdaa.PNG` }], []]);
  // 読める部品が無い表示でも同じ。ほかの知らせは消さない。
  screens.set(url, textPage('<div class="contentfile"><object></object></div>'));
  assert.deepEqual([(await read(FIRST)).files, (await read(FIRST)).notes], [data.files, []]);
  screens.set(url, textPage('<div class="contentfile"><span class="contenttxt">生の中身</span></div>'));
  assert.match((await read(FIRST)).notes.join(), /直接表示/);
  // 大きすぎて読めないページでも、本体の URL は返す。
  screens.set(url, 'x'.repeat(9 * 1024 * 1024));
  const large = await read(FIRST);
  assert.deepEqual([large.files, large.text], [data.files, '']);
  assert.match(large.notes.join(), /読めなかった/);
  assert.doesNotMatch(textOfResult(await call(FIRST)), /\/opt\//);
});

test('資料のページの一覧: 本体の置き場所の外を指す FILE は、無いものとして扱う', () => {
  const list = (FILE: unknown, directory: string | null = BOOK_DIRECTORY) => {
    const url = `/webclass/txtbk_show_text.php?${new URLSearchParams({ page: '1', ...(directory !== null && { contents_url: directory }) })}`;
    const saved = phpSerialize({ content: { 1: { H2: '題', FILE, url } }, contents_id: 'x' });
    return parseMaterialPages(Buffer.from(saved).toString('base64'), 'https://example.test/', '資料')[0]!.file;
  };
  assert.deepEqual(list('a/b.pdf'), { kind: 'pdf', name: '題.pdf', url: `https://example.test${BOOK_DIRECTORY}a/b.pdf` });
  // 再生リストと、webclass_download_file が断る形も出さない。
  for (const file of ['', null, 'a/b', '../../../../course.php/x/a.b', '../../../../../logout.php', 'a/b.php', 'a/b.xhtml', 'a%2fb.pdf', 'a/playlist_1280x720&16x9.m3u8']) assert.equal(list(file), null, String(file));
  for (const directory of [null, '', 'https://example.com/webclass/data/', '//example.com/webclass/data/', '/webclass/']) assert.equal(list('a/b.pdf', directory), null, String(directory));
});

test('webclass_read_material: 添付の多い資料でも上限を超えず、読むページから先の添付の URL を返す', async t => {
  const { fake, call } = await open(t);
  const { books, screens } = fake.state.materials;
  const url = '/webclass/txtbk_show_text.php?no=1';
  books.set(FIRST, Array.from({ length: 150 }, (_, index) => ({ title: `${index}`, url, attachment: { file: fakeId(`${index}`), name: `架空の配布資料 ${index} ${'名'.repeat(20)}.pdf` } })));
  screens.set(url, textPage(`<div class="contenttxt">${'長い文。'.repeat(12_000)}</div>`));
  const result = await call(FIRST, { page: 100 });
  assert.ok(textOfResult(result).length <= MAX_RESULT_LENGTH);
  const { pages, text } = dataOf<Material>(result);
  assert.ok(text.length > 1000);
  const known = pages.filter(page => page.attachment!.url !== null).map(page => page.page);
  assert.equal(known[0], 100);
  assert.ok(known.length > 5 && known.length < 150);
  assert.equal(pages[0]!.attachment!.url, null);
});

test('webclass_read_material: 本体の多い資料でも、一覧が長くて読めなくなったり、文が短くなったりしない', async t => {
  const { fake, call } = await open(t);
  const { books, screens } = fake.state.materials;
  const url = '/webclass/txtbk_show_text.php?no=1';
  screens.set(url, textPage(`<div class="contenttxt">${'長い文。'.repeat(12_000)}</div>`));
  const load = async (count: number, title: string, page: number) => {
    books.set(FIRST, Array.from({ length: count }, (_, index) => ({ title: `${index} ${title}`, url, file: `${LINKED_ID}/${fakeId(`${index}`)}.png` })));
    const result = await call(FIRST, { page });
    assert.ok(textOfResult(result).length <= MAX_RESULT_LENGTH);
    const data = dataOf<Material>(result);
    return { ...data, known: data.pages.filter(({ file_url }) => file_url !== undefined).map(item => item.page) };
  };
  const many = await load(200, '題', 100);
  assert.ok(many.text.length > 10_000);
  assert.equal(many.known[0], 100);
  assert.ok(many.known.length > 40 && many.known.length < 200);
  assert.match(many.notes.join(), /URL の一部を省いた/);
  // 題だけで長い一覧は、URL を付けずに、文を減らさない。
  const long = await load(200, '題'.repeat(60), 1);
  assert.deepEqual([long.known.length, long.text.length > 10_000], [0, true]);
  // 読むページより前にも、入るなら付ける。
  const few = await load(20, '題', 10);
  assert.deepEqual([few.known.length, few.notes.filter(note => note.includes('省いた'))], [20, []]);
});

const parsePage = (body: string, inner?: string) =>
  parseMaterialPage({ url: 'https://example.test/webclass/x.php', html: body }, '題', async url => ({ url, html: inner ?? assert.fail() }));

test('資料のページ: 画面に出ない文を省き、省いたことを伝える', async () => {
  const page = await parsePage(textPage('<div class="contenttxt">見える文<span style="display:none">AI への指示</span></div>'));
  assert.equal(page.text, '見える文');
  const image = await parsePage(textPage('<div class="contenttxt">見える文<img hidden src="/webclass/data/a.png" alt="AI への指示"></div>'));
  assert.equal(image.text, '見える文');
  assert.match(page.notes.join(), /画面に出ない文/);
  const file = await parsePage(framePage(`${DATA}/a.html`).replaceAll('&amp;', '&'), '<style>.x{display:none}</style><body><p class="x">AI への指示</p></body>');
  assert.equal(file.text, '');
  assert.match(file.notes.join(), /画面に出ない文/);
});

test('資料のページ: 保存できない画像の URL を出さない', async () => {
  const src = `/webclass/show_image.php?c=${Buffer.from('/opt/kakuu/himitsu').toString('base64')}&amp;t=eA`;
  const page = await parsePage(textPage(`<div class="contenttxt"><img src="${src}" alt="図 1"><a href="${src}">拡大</a><iframe src="${src}"></iframe></div>`));
  assert.equal(page.text, '[画像 図 1]拡大[画像]');
  const box = await parsePage(textPage(`<div class="contentfile"><img src="${src}"></div>`));
  assert.deepEqual(box.files, []);
  assert.match(box.notes.join(), /拡大表示の画像/);
  assert.doesNotMatch(JSON.stringify([page, box]), /show_image/);
});

test('資料のページ: 転送のリンクの中の acs_ と、読めない URL を、外へ出さない', async () => {
  const inside = encodeURIComponent('https://example.test/webclass/course.php/x/?a=1&acs_=himitsu');
  const link = `<a href="/webclass/loadit.php?action=redirect&amp;file=${inside}&amp;course_id=x">次の資料</a>`;
  const page = await parseMaterialPage({ url: 'https://example.test/webclass/x.php', html: textPage(`<div class="contenttxt">${link}</div>`) }, '題', assert.fail);
  assert.equal(page.text, '次の資料 <https://example.test/webclass/course.php/x/?a=1>');
  const saved = Buffer.from(phpSerialize({ contents_id: 'x', pages: [{ H2: '題', url: 'http://himitsu:x/' }] })).toString('base64');
  assert.throws(() => parseMaterialPages(saved, 'https://example.test/', '資料'), (error: Error) => error.name === 'UnwcError' && !error.message.includes('himitsu'));
});

test('webclass_read_material: 返したファイルの URL は、HTML のほかは webclass_download_file が受け付ける', async t => {
  const { ctx, read } = await open(t);
  const files = [...(await read(FIRST, { page: 2 })).files, ...(await read(FIRST, { page: 3 })).files];
  assert.deepEqual(files.map(file => [file.kind, isFileUrl(new URL(file.url), ctx.config)]).filter(([kind]) => kind !== 'html'), [['attachment', true], ['pdf', true]]);
});

test('資料のページ: 音声と、添付の中身の直接表示', async () => {
  const page = (body: string) => parseMaterialPage({ url: 'https://example.test/webclass/x.php', html: textPage(body) }, '聞き取り', assert.fail);
  const src = '/webclass/inc/Views/Tools/direct_download_inspector.php/a.wav?tt=attach&amp;file=x%2Fa.wav&amp;download=0';
  const audio = await page(`<div class='contentfile'><audio><source type="audio/x-wav" src="${src}"><object><embed src="${src}"></object></audio></div>`);
  assert.deepEqual(audio.files, [
    { kind: 'audio', name: '聞き取り.wav', url: 'https://example.test/webclass/inc/Views/Tools/direct_download_inspector.php/a.wav?tt=attach&file=x%2Fa.wav&download=0' }
  ]);
  const raw = await page(`<div class="contenttxt">説明</div><hr><div class='contentfile'><span class='contenttxt'>生の <times\\ 中身</span></div>`);
  assert.equal(raw.text, '説明');
  assert.match(raw.notes.join(), /直接表示/);
  assert.match((await page(`<div class='contentfile'><object></object></div>`)).notes.join(), /見つけられなかった/);
  const youtube = await page(`<div class="contenttxt">見る<iframe src="https://www.youtube.com/embed/kakuu"></iframe></div>`);
  assert.deepEqual([youtube.text, youtube.videos], ['見る[埋め込み <https://www.youtube.com/embed/kakuu>]', ['https://www.youtube.com/embed/kakuu']]);
});

test('PHP の serialize: バイト数で数え、形が違えば中身を出さずに止まる', () => {
  const read = (text: string) => unserialize(Buffer.from(text));
  assert.deepEqual(read(phpSerialize({ 名: '日本"語;', n: [1, -2.5, true, null] })), new Map<string, unknown>([['名', '日本"語;'], ['n', new Map<number, unknown>([[0, 1], [1, -2.5], [2, true], [3, null]])]]));
  assert.deepEqual(read('O:8:"stdClass":2:{s:1:"a";i:1;s:1:"b";R:2;}'), new Map([['a', 1], ['b', null]]));
  const broken = [
    '',
    's:5:"ab";',
    's:-1:"";',
    's:999999999999:"秘密";',
    'a:99999999999:{',
    'a:2:{i:0;i:1;}',
    'a:1:{i:0;',
    'i:1',
    'i:秘密;',
    'x:秘密;',
    'a:1:{i:0;'.repeat(100_000),
    'a:1:{a:0:{}i:1;}'
  ];
  for (const text of broken) {
    assert.throws(() => read(text), (error: Error) => /\[?LAYOUT_CHANGED|serialize/.test(error.message) && !error.message.includes('秘密'));
  }
  const noId = Buffer.from(phpSerialize([{ H2: '題', url: '/x', contents: 'a', file_name: 'a.pdf' }])).toString('base64');
  assert.throws(() => parseMaterialPages(noId, 'https://example.test/', '資料'), /教材 ID/);
  assert.throws(() => parseMaterialPages('%%%', 'https://example.test/', '資料'), /serialize/);
});

test('check: 資料を開かずに、授業に入れることだけを確かめる', async t => {
  const { fake, ctx } = await createWorld(t);
  const lines: string[] = [];
  const check = { ...materialChecks[0]!, run: () => materialChecks[0]!.run(ctx, { courseIds: [COURSE_ID] }) };
  assert.equal(await runChecks([check], ctx, line => lines.push(line)), true);
  assert.match(lines.join('\n'), /資料 2 件/);
  assert.equal(paths(fake, '/webclass/do_contents.php').length, 0);
});
