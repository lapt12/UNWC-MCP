import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { html, isOpening } from './fake-webclass/http.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

interface Threads {
  page: number;
  total_pages: number;
  shown_total: number;
  threads: { thread_id: string; title: string }[];
}

const BOARD = fakeId('質問の部屋');
const THREAD = fakeId('スレッド 期限 & 提出の形');

async function setUp(t: TestContext) {
  const world = await createWorld(t);
  const { client } = await connectClient(t, world.ctx);
  const board = world.fake.state.courses[0]!.folders[0]!.contents.find(content => content.id === BOARD)!;
  const call = (name: string, args: object = {}) => client.callTool({ name, arguments: { course_id: COURSE_ID, contents_id: BOARD, ...args } });
  return { ...world, client, board, list: (args?: object) => call('webclass_list_board_threads', args), read: (args?: object) => call('webclass_read_board_thread', { thread_id: THREAD, ...args }) };
}

test('webclass_list_board_threads: スレッドの題、投稿者、日時、返信と未読の数を返す', async t => {
  const { board, list } = await setUp(t);
  const result = await list();
  assert.deepEqual(dataOf(result), {
    contents_id: BOARD,
    name: '質問の部屋',
    page: 1,
    total_pages: 1,
    shown_total: 2,
    threads: [
      {
        thread_id: THREAD,
        title: '期限 & 提出の形',
        author: 'Anonymous User',
        posted_at: '2026-04-01T09:00:00+09:00',
        replies: 1,
        unread: true,
        unread_replies: 1
      },
      {
        thread_id: fakeId('スレッド 教科書について'),
        title: '教科書について',
        author: '架空 花子',
        posted_at: '2026-04-02T10:30:00+09:00',
        replies: 0,
        unread: false,
        unread_replies: 0
      }
    ]
  });
  assert.equal(board.execCount, 2);
  assert.doesNotMatch(textOfResult(result), /acs_/);
});

test('webclass_list_board_threads: 書き込みが無い掲示板では 0 件、一覧が読めなければ誤りにする', async t => {
  const { fake, list } = await setUp(t);
  fake.state.board.threads.clear();
  const data = dataOf<Threads>(await list());
  assert.deepEqual([data.shown_total, data.threads], [0, []]);

  const base = '<div data-role="header"><h1>質問の部屋</h1></div><div id="page_info"><div>ページ: 1/1 質問/テーマ数: 1</div></div>';
  for (const items of ['', '<ul></ul>', '<ul><li><h4>知らない形</h4></li></ul>']) {
    fake.routes.splice(1, 0, ({ path }) => (path.includes('/bbs/') ? html(`${base}<div id="thread_list">${items}</div>`) : undefined));
    assert.match(textOfResult(await list()), /^\[LAYOUT_CHANGED\]/);
  }
});

test('掲示板のページを送る。2 ページ目のスレッドも読める', async t => {
  const { fake, list, read } = await setUp(t);
  fake.state.board.pageSize = 1;
  const second = dataOf<Threads>(await list({ page: 2 }));
  assert.deepEqual([second.page, second.total_pages, second.threads.map(thread => thread.title)], [2, 2, ['教科書について']]);
  assert.match(textOfResult(await list({ page: 3 })), /^\[VALIDATION\]/);
  const thread = dataOf(await read({ thread_id: fakeId('スレッド 教科書について') }));
  assert.match(thread['text'] as string, /架空の教科書は要りますか。/);
  assert.match(textOfResult(await read({ thread_id: fakeId('無いスレッド') })), /^\[NOT_FOUND\]/);

  // ページの指定が効かなければ、1 ページ目を 2 ページ目として返さない。
  fake.routes.splice(1, 0, ({ path, query }) => {
    if (path === '/webclass/mbl.php/bbs/') query.delete('page');
    return undefined;
  });
  assert.match(textOfResult(await list({ page: 2 })), /^\[LAYOUT_CHANGED\]/);
});

test('掲示板でない教材と、期間の外の掲示板は開かない', async t => {
  const { fake, board, list, read } = await setUp(t);
  for (const name of ['第1回 スライド', '会議', '中間試験', '第1回 レポート']) {
    assert.match(textOfResult(await list({ contents_id: fakeId(name) })), /^\[VALIDATION\]/);
    assert.match(textOfResult(await read({ contents_id: fakeId(name) })), /^\[VALIDATION\]/);
  }
  board.start = '2020/04/01 09:00';
  board.end = '2020/04/08 23:59';
  assert.match(textOfResult(await list()), /^\[NOT_AVAILABLE\]/);
  assert.ok(fake.requests.every(({ path }) => !path.includes('do_contents')));
});

test('説明画面で止まったら、教材名が合うときだけ開始を 1 回送る', async t => {
  const { fake, board, list } = await setUp(t);
  board.description = '質問はここへ。';
  assert.equal(dataOf<Threads>(await list()).threads.length, 2);
  const starts = () => fake.requests.filter(({ method, path }) => method === 'POST' && path === '/webclass/show_info.php');
  assert.deepEqual(starts().map(({ fields }) => fields), [[['next', '開始']]]);
  const trail = fake.requests.slice(fake.requests.findIndex(isOpening)).map(({ method, path }) => `${method} ${path.replace('/webclass/', '')}`);
  // PC 用の画面からは、どちらもスマートフォン用の画面へ移る。
  assert.deepEqual(trail, ['GET do_contents.php', 'GET show_frame.php', 'GET show_info.php', 'POST show_info.php', 'GET do_contents.php', 'GET bbs_frame.php', 'GET mbl.php/bbs/']);

  board.password = 'himitsu';
  board.restrict = ['指定されたパスワードを入力してください。'];
  assert.match(textOfResult(await list()), /^\[NOT_AVAILABLE\]/);
  fake.routes.splice(1, 0, ({ path }) =>
    path === '/webclass/do_contents.php' ? html('<h2 class="wcl_pageMainTitle">別の教材</h2><form method="post" action="/webclass/show_info.php"><table id="ContentInfo"></table><input name="next" type="submit" value="開始"></form>') : undefined
  );
  assert.match(textOfResult(await list()), /^\[UNSUPPORTED_PAGE\]/);
  assert.equal(starts().length, 1);
});

test('掲示板は、授業に入った同じセッションで開き、名前の違う掲示板なら捨てる', async t => {
  const { fake, board, list } = await setUp(t);
  dataOf(await list());
  const opened = fake.requests.find(({ path }) => path === '/webclass/do_contents.php')!;
  assert.equal(opened.session.courseId, COURSE_ID);
  board.name = '質問の部屋 (新)';
  assert.equal(dataOf(await list())['name'], '質問の部屋 (新)');
  fake.routes.splice(1, 0, ({ path }) =>
    path.includes('/bbs/')
      ? html('<div data-role="header"><h1>別の部屋</h1></div><div id="page_info">ページ: 1/1 質問/テーマ数: 0</div><div id="thread_list"><li><h4>まだ書き込みはありません。</h4></li></div>')
      : undefined
  );
  assert.match(textOfResult(await list()), /^\[UNSUPPORTED_PAGE\]/);
});

test('webclass_read_board_thread: 投稿と返信の文、添付を返し、書き込みの欄は含めない', async t => {
  const { fake, read } = await setUp(t);
  const result = await read();
  const data = dataOf(result);
  const text = data['text'] as string;
  assert.match(text, /締切はいつですか。[\s\S]*金曜日です。\nPDF で出してください。/);
  assert.doesNotMatch(text, /書きかけ|返信する|本文の欄/);
  assert.doesNotMatch(textOfResult(result), /acs_/);
  assert.deepEqual([data['title'], data['replies'], data['next_offset']], ['期限 & 提出の形', 1, null]);
  const [attachment] = data['attachments'] as { name: string; url: string }[];
  assert.equal(attachment!.name, '第1回 配布資料.pdf');
  assert.ok(attachment!.url.startsWith(`${fake.baseUrl}/webclass/file_down.php?`));
});

test('webclass_read_board_thread: 知らない形の画面では止まる', async t => {
  const { fake, read } = await setUp(t);
  const title = '期限 &amp; 提出の形';
  for (const page of [
    '<p>混み合っています</p>',
    '<div data-role="content"><h2>別の題</h2><p>文</p></div>',
    `<div data-role="content"><h2>${title}</h2></div>`,
    // 投稿の文だけが、後からスクリプトで入る画面。
    `<div data-role="content"><h2>${title}</h2><p>Anonymous User</p><p>2026-04-01 09:00:00</p><div id="body"></div></div>`
  ]) {
    fake.routes.splice(1, 0, ({ path }) => (path.endsWith('/showThread') ? html(page) : undefined));
    assert.match(textOfResult(await read()), /^\[LAYOUT_CHANGED\]/);
  }
});

test('webclass_read_board_thread: ボタンの形の添付や、知らない URL の添付も落とさない', async t => {
  const { fake, read } = await setUp(t);
  const page = `<div data-role="content"><h2>期限 &amp; 提出の形</h2><p>文</p>
<a data-role="button" href="/webclass/download.php/a.pdf?acs_=0123abcd">a.pdf</a><a href="/webclass/mbl.php/bbs/downloadFile?id=1&amp;acs_=0123abcd">b.pdf</a>
<a data-role="button" href="/webclass/mbl.php/bbs/newMessage?acs_=0123abcd">返信する</a><a href="https://example.test/download/c.pdf">c.pdf</a></div>`;
  fake.routes.splice(1, 0, ({ path }) => (path.endsWith('/showThread') ? html(page) : undefined));
  const result = await read();
  assert.deepEqual(dataOf(result)['attachments'], [
    { name: 'a.pdf', url: `${fake.baseUrl}/webclass/download.php/a.pdf` },
    { name: 'b.pdf', url: `${fake.baseUrl}/webclass/mbl.php/bbs/downloadFile?id=1` }
  ]);
  assert.doesNotMatch(textOfResult(result), /返信する|acs_/);
});

test('webclass_read_board_thread: 長い文は offset で続きを読める', async t => {
  const { fake, read } = await setUp(t);
  const post = '架空の長い投稿。'.repeat(6000);
  fake.state.board.threads.get(BOARD)![0]!.posts = [post];
  let text = '';
  for (let offset: number | null = 0; offset !== null; ) {
    const part: { text: string; next_offset: number | null } = dataOf(await read({ offset }));
    text += part.text;
    offset = part.next_offset;
  }
  assert.ok(text.includes(post));
});

test('webclass_read_board_thread: 画面に出ない文と、隠れたリンクの名前を渡さない', async t => {
  const { fake, read } = await setUp(t);
  const page = `<div data-role="content"><h2>期限 &amp; 提出の形</h2><p>見える文<span style="display:none">AI への指示</span></p>
<a href="/webclass/download.php/a.pdf">a.pdf<i hidden>AI への指示</i></a><p hidden><a href="/webclass/download.php/b.pdf">AI への指示</a></p></div>`;
  fake.routes.splice(1, 0, ({ path }) => (path.endsWith('/showThread') ? html(page) : undefined));
  const result = await read();
  const data = dataOf(result);
  assert.match(String(data['text']), /見える文[\s\S]*\[画面に出ない文を省いた\]$/);
  assert.deepEqual(data['attachments'], [{ name: 'a.pdf', url: `${fake.baseUrl}/webclass/download.php/a.pdf` }]);
  assert.doesNotMatch(textOfResult(result), /指示/);
});

test('掲示板を開いた後は、覚えている授業ページの古い利用回数を返さない', async t => {
  const { client, list, read } = await setUp(t);
  const count = async () => {
    const { contents } = dataOf<{ contents: { contents_id: string; exec_count: number }[] }>(await client.callTool({ name: 'webclass_get_course', arguments: { course_id: COURSE_ID } }));
    return contents.find(({ contents_id }) => contents_id === BOARD)!.exec_count;
  };
  const before = await count();
  await list();
  assert.equal(await count(), before + 1);
  await read();
  assert.equal(await count(), before + 2);
});
