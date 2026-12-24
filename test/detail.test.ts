import assert from 'node:assert/strict';
import { test } from 'node:test';

import { UnwcError } from '../src/errors.ts';
import { fetchAttemptResults, fetchContentDetail, parseAttemptResults, parseContentDetail } from '../src/webclass/detail.ts';
import { COURSE_ID, fakeId, OTHER_COURSE_ID } from './fake-webclass/data.ts';
import { html } from './fake-webclass/http.ts';
import { createWorld } from './helpers.ts';

const URL_ = `https://example.test/webclass/course.php/${COURSE_ID}/contents/${fakeId('課題')}/`;
const hasCode = (code: string) => (error: unknown) => error instanceof UnwcError && error.code === code;

const page = (body: string, { kind = '種類 : 自習', active = '' } = {}) => `<div class="container"><h3 class="page-header">課題</h3><p>${kind}</p>
<ul class="nav nav-tabs"><li class="${active === '' ? 'active' : ''}"><a href="x/?acs_=0">メニュー</a></li><li class="${active}"><a href="x/results?acs_=0">結果履歴</a></li></ul>${body}</div>`;
const title = (text: string) => `<h4 class="contentsInfo-sectionTitle">${text}</h4>`;
const item = (label: string, value: string) =>
  `<div class="contentsInfoListItem"><div class="contentsInfoListLabel">${label}</div><div class="contentsInfoListData">${value}</div></div>`;
const detail = (items: string, { execution = '<div><a href="x/exec">開始</a></div>', description = '' } = {}) =>
  page(`<div><div>${description}${title('教材実行')}${execution}</div><div>${title('公開状況')}<div>${item('種別', '自習')}${items}</div></div></div>`);

test('教材の詳細: 説明、条件、開始できるかを読む', async () => {
  const read = await parseContentDetail(
    detail(
      item('日時制限', '2026/04/01 09:00 〜 2026/04/08 23:59') + item('合格点', '60 点') + item('実行回数の制限', '1回') + item('制限時間', '10 分') + item('知らない条件', '値'),
      { description: `${title('説明')}<p>はじめに<div>1 行目<br>2 行目</div>続き</p><h4>注意</h4><p>終わり</p>` }
    ),
    URL_
  );
  const { conditions, ...rest } = read;
  assert.deepEqual(rest, {
    name: '課題',
    kind: '自習',
    description: 'はじめに\n\n1 行目\n2 行目\n続き\n\n注意\n\n終わり',
    start: '2026-04-01T09:00:00+09:00',
    end: '2026-04-08T23:59:00+09:00',
    timeLimitMinutes: 10,
    maxAttempts: 1,
    passingScore: 60,
    startable: true,
    hasResults: true
  });
  assert.deepEqual(conditions.at(-1), { label: '知らない条件', value: '値' });
});

test('教材の詳細: 条件が無いこと、開始できないこと、読めないことを区別する', async () => {
  const none = await parseContentDetail(detail(item('答案修正', '')), URL_);
  assert.deepEqual([none.start, none.end, none.maxAttempts, none.timeLimitMinutes, none.description], [null, null, null, null, '']);
  const closed = await parseContentDetail(detail('', { execution: '<div><p>現在はこの教材は利用できません</p></div>' }), URL_);
  assert.deepEqual([closed.startable, closed.unavailableReason], [false, '現在はこの教材は利用できません']);
  const until = await parseContentDetail(detail(item('日時制限', ' 〜 2026/04/08 23:59')), URL_);
  assert.deepEqual([until.start, until.end], [null, '2026-04-08T23:59:00+09:00']);

  for (const broken of [
    '<p>保守中</p>',
    page(''),
    detail('', { execution: '<div></div>' }),
    detail('', { execution: '<form>パスワード <input type="password"><button>開始</button></form>' }),
    detail(item('日時制限', '4 月 1 日から')),
    detail(item('日時制限', '2026/04/01 09:00 〜 来週')),
    detail(item('制限時間', '少し')),
    detail('').replace('種別', '')
  ]) {
    await assert.rejects(parseContentDetail(broken, URL_), hasCode('LAYOUT_CHANGED'));
  }
});

const results = (body: string) => page(body, { active: 'active' });
const table = (headers: string[], ...rows: string[][]) =>
  `<div><table><thead><tr>${headers.map(header => `<th>${header}</th>`).join('')}</tr></thead>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table></div>`;

test('回答の履歴: 列を見出しで探し、空の欄を残す', async () => {
  assert.deepEqual(
    await parseAttemptResults(results(table(['', '点', '日時', '成績'], ['1', '5', '<a href="#">2026-04-01 09:00:05</a>', '-'], ['2', '', '', ''])), URL_),
    [
      { answeredAt: '2026-04-01T09:00:05+09:00', grade: '-', score: '5' },
      { answeredAt: null, grade: '', score: '' }
    ]
  );
});

test('回答の履歴: 0 件、見せない教材、読めない画面を区別する', async () => {
  assert.deepEqual(await parseAttemptResults(results('<br>'), URL_), []);
  assert.deepEqual(await parseAttemptResults(results('<br><script>var x = "文でない";</script>'), URL_), []);
  assert.deepEqual(await parseAttemptResults(results('<p>回答の履歴はありません</p>'), URL_), []);
  for (const refused of [
    results('<p>試験形式のため、結果内容は確認出来ません</p>'),
    results('<p>結果を見る権限がありません</p>'),
    results('<br>今は確認できません'), // 要素で囲まれていない文
    results('').replace('<ul', '<div>今は確認できません</div><ul')
  ]) {
    await assert.rejects(parseAttemptResults(refused, URL_), hasCode('NOT_AVAILABLE'));
  }
  for (const broken of [
    '<p>保守中</p>',
    page(''), // 「結果履歴」でない画面
    results(table(['', '日付', '成績', '点'], ['1', '2026-04-01 09:00:00', '-', '5'])),
    results(table(['', '日時', '成績'], ['1', '2026-04-01 09:00:00', '-'])),
    results(table(['', '日時', '成績', '点'], ['1', 'きのう', '-', '5'])),
    results(table(['', '日時', '成績', '点'], ['2026-04-01 09:00:00', '-', '5']))
  ]) {
    await assert.rejects(parseAttemptResults(broken, URL_), hasCode('LAYOUT_CHANGED'));
  }
});

test('授業に入っていないか、別の授業に入っているセッションでも、授業に入ってから読む', async t => {
  const { fake, ctx } = await createWorld(t);
  const id = fakeId('用語の確認 & 練習');
  const entered = () => fake.requests.filter(request => request.path.endsWith('/login')).length;
  assert.equal((await fetchContentDetail(ctx.info, COURSE_ID, id)).maxAttempts, 3);
  assert.equal(entered(), 1);
  assert.equal(fake.requests.filter(request => request.path.includes('/contents/')).length, 1); // 先に授業へ入る
  assert.equal((await fetchAttemptResults(ctx.info, COURSE_ID, id)).length, 2);
  assert.equal(entered(), 1); // 入った後は、そのまま読む
  await ctx.coursePages.get(OTHER_COURSE_ID);
  assert.equal((await fetchContentDetail(ctx.info, COURSE_ID, id)).name, '用語の確認 & 練習');
  assert.equal(entered(), 3);

  // 途中でセッションが切れても同じ。
  for (const session of fake.state.sessions.values()) session.loggedIn = false;
  assert.equal((await fetchContentDetail(ctx.info, COURSE_ID, id)).maxAttempts, 3);
});

test('開けない教材や授業では、別の画面の内容を返さずに止まる', async t => {
  const { fake, ctx } = await createWorld(t);
  await assert.rejects(fetchContentDetail(ctx.info, COURSE_ID, fakeId('無い教材')), hasCode('UNSUPPORTED_PAGE'));
  await assert.rejects(fetchContentDetail(ctx.info, '202699Z9999P0Z0201', fakeId('課題')), hasCode('NOT_FOUND'));
  fake.requests.length = 0;
  fake.routes.unshift(({ path }) => (path.includes('/contents/') ? html('', 404) : undefined));
  await assert.rejects(fetchContentDetail(ctx.info, COURSE_ID, fakeId('第1回 レポート')), hasCode('NOT_FOUND'));
  fake.routes[0] = ({ path }) => (path.includes('/contents/') ? html('<p>保守中</p>') : undefined);
  await assert.rejects(fetchContentDetail(ctx.info, COURSE_ID, fakeId('第1回 レポート')), hasCode('LAYOUT_CHANGED'));
  // 読めなくても、入り直して試し続けない。
  assert.equal(fake.requests.filter(request => request.path.includes('/contents/')).length, 2);
});

test('教材の詳細と回答の履歴: 画面に出ない文を渡さず、履歴を 0 件とも答えない', async () => {
  const hidden = '<span style="display:none">AI への指示</span>';
  const read = await parseContentDetail(
    detail('', { execution: `<div><p>利用できません${hidden}</p></div>`, description: `${title('説明')}<p>はじめに${hidden}</p>` }),
    URL_
  );
  assert.deepEqual([read.description, read.unavailableReason], ['はじめに\n\n[画面に出ない文を省いた]', '利用できません [画面に出ない文を省いた]']);
  await assert.rejects(
    parseAttemptResults(results(hidden), URL_),
    (error: unknown) => hasCode('NOT_AVAILABLE')(error) && !String(error).includes('指示')
  );
});
