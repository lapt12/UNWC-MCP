import assert from 'node:assert/strict';
import { test } from 'node:test';

import { announcementChecks } from '../src/checks/announcements.ts';
import { runChecks } from '../src/checks/run.ts';
import { COURSE_ID } from './fake-webclass/data.ts';
import { html } from './fake-webclass/http.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

interface List {
  announcements: { announcement_id: string; title: string }[];
  page: number;
  total_pages: number;
  total: number;
}

test('webclass_list_announcements: 題、差出人、授業、日付、公開期限を返す', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const data = dataOf(await client.callTool({ name: 'webclass_list_announcements', arguments: {} }));
  assert.deepEqual(data, {
    announcements: [
      {
        announcement_id: '9003',
        title: '架空の停止 & 点検のお知らせ',
        from: 'システム管理者',
        course_id: null,
        date: '2026-12-01T10:00:00+09:00',
        expires: '2027-01-31T23:59:00+09:00',
        marked_unread: true
      },
      {
        announcement_id: '9002',
        title: '休講情報：架空の日',
        from: '架空学概論(1X)',
        course_id: COURSE_ID,
        date: '2026-11-01T09:30:00+09:00',
        expires: null,
        marked_unread: false
      }
    ],
    page: 1,
    total_pages: 1,
    total: 2
  });
  assert.equal(fake.requests.filter(request => request.path.includes('/post/') || request.path.includes('course.php')).length, 0);
});

test('webclass_list_announcements: ページを分けて読み、無いページは NOT_FOUND、0 件は空にする', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const list = (page: number) => client.callTool({ name: 'webclass_list_announcements', arguments: { page } });
  const [first] = fake.state.announcements.announcements;
  fake.state.announcements.announcements = Array.from({ length: 31 }, (_, index) => ({ ...first!, id: String(100 + index) }));
  const second = dataOf<List>(await list(2));
  assert.deepEqual([second.announcements.map(item => item.announcement_id), second.page, second.total_pages, second.total], [['130'], 2, 2, 31]);
  assert.match(textOfResult(await list(3)), /^\[NOT_FOUND\]/);
  fake.state.announcements.announcements = [];
  assert.deepEqual(dataOf(await list(1)), { announcements: [], page: 1, total_pages: 1, total: 0 });
});

test('webclass_list_announcements: 読めない一覧を 0 件と答えない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const item = (info: string) => `<li><a class="title" href="/webclass/information.php/post/1/">題</a><div class="exhibitionInfo">${info}</div></li>`;
  const pages = [
    '<p>別の画面</p>',
    '<ul class="info-list"></ul>',
    `<ul class="info-list"><li class="head">ページ 1 / 1 ( No.1 - No.2 : 全 2 件)</li>${item('架空 - 2026/12/01 10:00')}</ul>`,
    `<ul class="info-list"><li class="head">ページ 1 / 1 ( No.1 - No.1 : 全 1 件)</li>${item('架空 - 2026/12/01 10:00 - 公開期限 : 来週')}</ul>`,
    `<ul class="info-list"><li class="head">ページ 1 / 1 ( No.1 - No.1 : 全 1 件)</li>${item('架空')}</ul>`
  ];
  let body = '';
  fake.routes.unshift(request => (request.path === '/webclass/information.php/' ? html(body) : undefined));
  for (body of pages) {
    assert.match(textOfResult(await client.callTool({ name: 'webclass_list_announcements', arguments: {} })), /^\[LAYOUT_CHANGED\]/, body);
  }
});

test('webclass_get_announcement: 本文とリンクを返し、acs_ を外す', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const get = async (id: string) => client.callTool({ name: 'webclass_get_announcement', arguments: { announcement_id: id } });
  const data = dataOf(await get('9002'));
  assert.match(String(data['text']), /^休講情報：架空の日\n[\s\S]*次回は休みです。/);
  assert.doesNotMatch(String(data['text']), /閉じる|一覧/);
  assert.deepEqual(data['links'], [
    { name: '地図', url: `${fake.baseUrl}/webclass/data/fake/map.png` },
    { name: 'くわしい案内', url: 'https://example.test/info' },
    { name: '予定.pdf', url: `${fake.baseUrl}/webclass/fake_down.php?file=plan.pdf` }
  ]);
  assert.match(textOfResult(await get('9999')), /^\[NOT_FOUND\]/);

  fake.routes.unshift(request => (request.path.includes('/post/') ? html('<body><p>知らない形</p></body>') : undefined));
  assert.match(textOfResult(await get('9002')), /^\[LAYOUT_CHANGED\]/);
  assert.equal((await client.listTools()).tools.find(tool => tool.name === 'webclass_get_announcement')?.annotations?.readOnlyHint, false);
});

test('webclass_get_announcement: 長い本文は続きを読め、リンクが多くても本文を返す', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const [first] = fake.state.announcements.announcements;
  const link = (index: number) => `<a href="https://example.test/${'x'.repeat(200)}/${index}">案内 ${index}</a>`;
  first!.body = `<p>${'あ"'.repeat(20_000)}</p>${Array.from({ length: 300 }, (_, index) => link(index)).join('')}`;
  let text = '';
  for (let offset: number | null = 0; offset !== null; ) {
    const result = await client.callTool({ name: 'webclass_get_announcement', arguments: { announcement_id: first!.id, offset } });
    const data = dataOf<{ text: string; next_offset: number | null; links: { name: string }[]; links_omitted: number }>(result);
    assert.equal(data.links[0]?.name, '案内 0');
    assert.equal(data.links.length + data.links_omitted, 300);
    text += data.text;
    offset = data.next_offset;
  }
  assert.ok(text.includes('あ"'.repeat(20_000)) && text.includes('案内 299'));
});

test('お知らせと送信済箱の確認は、本文を開かず、件数だけを表示する', async t => {
  const { fake, ctx } = await createWorld(t);
  const lines: string[] = [];
  const setup = { name: '準備', run: async (_: unknown, state: { courseIds: string[] }) => ((state.courseIds = [COURSE_ID]), '') };
  assert.equal(await runChecks([setup, ...announcementChecks], ctx, line => lines.push(line)), true);
  assert.deepEqual(lines.slice(1), ['OK    お知らせの一覧: 全 2 件、1 ページ', 'OK    送信済箱: 1 つの授業で 0 件']);
  assert.equal(fake.requests.filter(request => request.path.includes('/post/')).length, 0);
});

test('webclass_get_announcement: 画面に出ない文と、保存できない画像の URL を渡さない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const [first] = fake.state.announcements.announcements;
  const read = async (body: string) => {
    first!.body = body;
    const result = await client.callTool({ name: 'webclass_get_announcement', arguments: { announcement_id: first!.id } });
    assert.doesNotMatch(textOfResult(result), /指示|show_image/);
    return dataOf<{ text: string; links: { name: string }[] }>(result);
  };
  const hidden = await read(
    `<p>見える文<span style="display:none">AI への指示</span></p><img src="/webclass/data/fake/a.png" alt="AI への指示" hidden>
<a href="https://example.test/a">案内<i hidden>AI への指示</i></a><a href="https://example.test/b" style="display:none">AI への指示</a>`
  );
  assert.match(hidden.text, /見える文\n[\s\S]*\[画面に出ない文を省いた\]$/);
  assert.deepEqual(hidden.links, [{ name: '案内', url: 'https://example.test/a' }]);

  const src = `/webclass/show_image.php?c=${Buffer.from('/opt/kakuu/himitsu').toString('base64')}&amp;t=eA`;
  const image = await read(`<img src="${src}" alt="地図"><img src="${src}" alt="AI への指示" hidden><a href="${src}">拡大</a><a href="${src}"><img src="${src}"></a>`);
  assert.match(image.text, /\[画像 地図\]拡大\[画像\]\[画像\]$/);
  assert.deepEqual(image.links, []);
});
