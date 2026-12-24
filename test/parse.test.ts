import assert from 'node:assert/strict';
import { test } from 'node:test';

import { UnwcError } from '../src/errors.ts';
import { contentState, parseCoursePage, parseJapanTime, sameName } from '../src/webclass/contents.ts';
import type { Content } from '../src/webclass/contents.ts';
import { parseTopPage } from '../src/webclass/courses.ts';
import { parseContentInfo } from '../src/webclass/info.ts';
import { COURSE_ID, fakeId } from './fake-webclass/data.ts';

const TOP_URL = 'https://example.test/webclass/index.php?acs_=0a1b2c3d';
const COURSE_URL = `https://example.test/webclass/course.php/${COURSE_ID}/?acs_=0a1b2c3d`;
const INFO_URL = 'https://example.test/webclass/show_info.php?set_contents_id=1';

const isLayoutChanged = (error: unknown) => error instanceof UnwcError && error.code === 'LAYOUT_CHANGED';

const CONDITION = `<form name="condition"><select name="year"><option value="all">All</option><option value='2026' selected >2026</option></select>
<select name="semester"><option VALUE="1">前期</option><option SELECTED VALUE="2">後期</option></select></form>`;
const table = (cells: string) => `<table id="schedule-table"><thead><tr><th></th><th>月曜日</th><th>火曜日</th></tr></thead><tbody>${cells}</tbody></table>`;
const link = (id: string, label: string) => `<div><a href='/webclass/course.php/${id}/login?acs_=0a1b2c3d'>${label}</a></div>`;

test('トップ: 授業の無い学期は 0 件で、読めないページと区別する', async () => {
  const blank = '<tr data-class_order="1"><td>1限</td><td class="blank"><BR></td><td class="blank"><BR></td></tr>';
  const empty = await parseTopPage(CONDITION + table(blank) + '<div id="courses_list_left"></div>', TOP_URL);
  assert.deepEqual(empty, { year: '2026', semester: '2', semesterLabel: '後期', timetable: [], others: [] });

  await assert.rejects(parseTopPage('<p>保守中</p>', TOP_URL), isLayoutChanged);
  await assert.rejects(parseTopPage(CONDITION, TOP_URL), isLayoutChanged);
  await assert.rejects(parseTopPage(CONDITION + table(''), TOP_URL), isLayoutChanged);
});

test('トップ: 名前から印と ID を外し、どこにあるリンクも落とさない', async () => {
  const row = `<tr data-class_order="3"><td>3限</td><td>${link(COURSE_ID, `&raquo; 架空学(1X)(${COURSE_ID})<div class='course-contents-info'>締切が近い課題があります。</div>`)}<BR>
${link(fakeId('合同'), '&raquo; 架空学（合同）')}</td><td class='blank'></td></tr>`;
  const page = await parseTopPage(CONDITION + table(row) + `<p>${link(fakeId('迷子'), '&raquo; 迷子のコース')}</p>`, TOP_URL);
  assert.deepEqual(page.timetable, [
    { id: COURSE_ID, name: '架空学(1X)', slots: [{ day: '月', period: 3 }], notices: ['締切が近い課題があります。'] },
    { id: fakeId('合同'), name: '架空学（合同）', slots: [{ day: '月', period: 3 }], notices: [] }
  ]);
  assert.deepEqual(page.others.map(course => course.name), ['迷子のコース']);
});

const coursePage = (body: string) =>
  `<a class="course-name" href="#">架空学(1X)(${COURSE_ID})</a><course-learning-index><div slot="contents">${body}</div></course-learning-index>`;
const item = (attributes: string, body = '<h4 class="cm-contentsList_contentName"><div>課題</div></h4>') =>
  `<section class="cl-contentsList_listGroupItem" data-contents-id="${fakeId('課題')}" data-contents-name="課題 (link)" ${attributes}>${body}</section>`;
const folder = (body: string) => `<section class="cl-contentsList_folder" data-folder-id="f"><div class="panel-heading"><h4 class="panel-title"> </h4></div>${body}</section>`;
const period = (text: string) =>
  `<h4 class="cm-contentsList_contentName"><div>課題</div></h4><div class='cm-contentsList_contentDetailListItem'><div class='cm-contentsList_contentDetailListItemLabel'>利用可能期間</div><div class='cm-contentsList_contentDetailListItemData'> ${text}</div></div>`;

test('授業ページ: 教材が無い授業は 0 件で、読めないページと区別する', async () => {
  const empty = await parseCoursePage(coursePage(''), COURSE_URL);
  assert.deepEqual(empty, { courseId: COURSE_ID, courseName: '架空学(1X)', folders: [] });
  await assert.rejects(parseCoursePage('<p>保守中</p>', COURSE_URL), isLayoutChanged);
  // class が変わって一覧から外れた教材を、黙って落とさない。
  await assert.rejects(parseCoursePage(coursePage(`<section data-contents-id="${fakeId('x')}"></section>`), COURSE_URL), isLayoutChanged);
  await assert.rejects(parseCoursePage(coursePage(folder(item('data-end-date="0"'))), COURSE_URL), isLayoutChanged);
});

test('授業ページ: 期間は日本時間で読み、読めなければ「期限なし」にしない', async () => {
  const read = async (attributes: string, body?: string) =>
    (await parseCoursePage(coursePage(folder(item(attributes, body))), COURSE_URL)).folders[0]!.contents[0]!;
  // 1775660399 = 2026-04-08 23:59:59 (日本時間)
  const both = await read('data-end-date="1775660399" data-exec-count="2"', period('2026/04/01 09:00 - 2026/04/08 23:59'));
  assert.deepEqual([both.start, both.end], ['2026-04-01T09:00:00+09:00', '2026-04-08T23:59:59+09:00']);
  assert.equal(both.name, '課題 (link)');
  const open = await read('data-end-date="0" data-exec-count="0"', period('2026/04/01 09:00 - '));
  assert.deepEqual([open.start, open.end], ['2026-04-01T09:00:00+09:00', null]);
  const until = await read('data-end-date="1775660399" data-exec-count="0"', period(' - 2026/04/08 23:59'));
  assert.deepEqual([until.start, until.end], [null, '2026-04-08T23:59:59+09:00']);
  await assert.rejects(read('data-end-date="0" data-exec-count="0"', period('4 月 1 日から')), isLayoutChanged);
});

test('今開けるかは、期間とリンクの両方で決める', () => {
  const base: Content = { id: '', name: '', kind: '資料', start: null, end: null, execCount: 0, url: 'x' };
  const now = Date.parse('2026-04-05T00:00:00+09:00');
  const state = (more: Partial<Content>) => contentState({ ...base, ...more }, now);
  assert.equal(state({}), 'open');
  assert.equal(state({ url: null }), 'unavailable');
  assert.equal(state({ url: null, start: '2026-04-06T00:00:00+09:00' }), 'upcoming');
  assert.equal(state({ end: '2026-04-04T23:59:59+09:00' }), 'closed'); // 一覧を覚えている間に終わった
});

test('日時と教材名', () => {
  assert.equal(parseJapanTime('2026/01/01 00:05'), '2026-01-01T00:05:00+09:00');
  assert.equal(parseJapanTime('1/1 00:05'), null);
  assert.ok(sameName('第1回  スライド ', '第1回 スライド'));
  assert.ok(!sameName('第1回', '第2回'));
});

const infoPage = (conditions: string, more = '') => `<div><h2 class="wcl_pageMainTitle">課題</h2><p>はじめに<div>1 行目<br>2 行目</div></p>
<form method="post" action="?"><table id="ContentInfo"><tr><td>${conditions}</td></tr></table>${more}<INPUT name='giveup' type='submit' value='終了'></form></div>`;

test('説明画面: 条件を分ける', async () => {
  const info = await parseContentInfo(
    infoPage(
      `<ul class="restrictterms"><li>&curren; 実行回数 [3 回まで]</li><li>&curren; 制限時間 [10 分]</li><li>&curren; 合格点 [80点]</li><li>&curren; 指定されたパスワードを入力してください。</li><input type='password' name='exec_password'></ul>
<ul class="absoluteterms"><li>&curren; 利用可能時間 [2026/04/01 09:00\u301c2026/04/08 23:59]</li><li class='tips'>&curren; あと 1 回実施できます。</li><li>&curren; 知らない条件</li></ul>`,
      "<INPUT name='next' type='submit' value='開始'>"
    ),
    INFO_URL
  );
  assert.equal(info.conditions.at(-1), '知らない条件');
  const { name: _, conditions: __, ...rest } = info;
  assert.deepEqual(rest, {
    start: '2026-04-01T09:00:00+09:00',
    end: '2026-04-08T23:59:00+09:00',
    timeLimitMinutes: 10,
    maxAttempts: 3,
    remainingAttempts: 1,
    passingScore: 80,
    requiresPassword: true,
    startable: true
  });
});

/** 教材を開いて着く PC 用の画面。教材名、説明文、条件が、すべて 1 つの表の中にある。 */
const framedInfoPage = (description: string, conditions: string) => `<table class="layouter"><tr><td class="navi"><div id="WsTitle"><h1><a href="/webclass/login.php">&raquo; 架空学</a></h1><h2 class="">&nbsp;</h2></div></td><td>
<FORM METHOD="POST" ACTION="show_info.php?set_contents_id=1&amp;acs_=0" name="info"><table id="ContentInfo" align="center" width="50%"><TR><th>架空の課題(1)</th></TR><TR><TD>
${description}${conditions}            </td></tr></table><TABLE><TR><TD><INPUT name="next" type="submit" value="開始" onClick="startContent()"> <INPUT name='giveup' type='submit' value='終了'></TD></TR></TABLE></FORM><td></tr></table>`;

test('説明画面: 教材を開いて着く PC 用の画面からも、同じ条件を読む', async () => {
  const conditions = `<ul class="restrictterms"><li>&curren; 実行回数 [3 回まで]</li><li>&curren; 指定されたパスワードを入力してください。</li><input type='password' name='exec_password'></ul>
<ul class="absoluteterms"><li>&curren; 利用可能時間 [2026/04/01 09:00\u301c2026/04/08 23:59]</li></ul><ul><li class='attention'>&curren; 知らせ</li></ul>`;
  const framed = await parseContentInfo(framedInfoPage('<p>1 行目<br />2 行目</p><ul><li>担当者の箇条書き</li></ul>', conditions), INFO_URL);
  assert.equal(framed.name, '架空の課題(1)');
  assert.deepEqual([framed.requiresPassword, framed.startable, framed.maxAttempts], [true, true, 3]);
  // 直に開いた説明画面で確かめた条件と、文字まで同じになる。
  const direct = await parseContentInfo(infoPage(conditions, "<INPUT name='next' type='submit' value='開始'>"), INFO_URL);
  assert.deepEqual(framed.conditions, direct.conditions);
  assert.equal(framed.conditions.length, 4);
});

test('説明画面: 条件が無いことと、開始できないことと、読めないことを区別する', async () => {
  const none = await parseContentInfo(infoPage('', "<INPUT name='next' type='submit' value='開始'>"), INFO_URL);
  assert.deepEqual([none.conditions, none.maxAttempts, none.startable], [[], null, true]);
  const used = await parseContentInfo(infoPage("<ul><li class='attention'>&curren; 利用可能な回数に達しました</li></ul>", '<SPAN class=dimgray>[ 開始 ]</SPAN>'), INFO_URL);
  assert.deepEqual([used.remainingAttempts, used.startable], [0, false]);
  await assert.rejects(parseContentInfo('<p>エラー</p>', INFO_URL), isLayoutChanged);
  await assert.rejects(parseContentInfo(infoPage('<ul><li>&curren; 制限時間 [少し]</li></ul>'), INFO_URL), isLayoutChanged);
});
