import { COURSE_ID } from '../data.ts';
import { acs, escapeHtml, html, redirect } from '../http.ts';
import type { FakeRoute } from '../http.ts';

interface FakeAnnouncement {
  id: string;
  title: string;
  from: string;
  date: string;
  expires?: string;
  body: string;
  unread?: boolean;
}

const PER_PAGE = 30;

export function createAnnouncementState() {
  const announcements: FakeAnnouncement[] = [
    {
      id: '9003',
      title: '架空の停止 & 点検のお知らせ',
      from: 'システム管理者',
      date: '2026/12/01 10:00',
      expires: '2027/01/31 23:59',
      body: '<p>12 月の <b>第 3 週</b> に止まります。<br>準備をしてください。</p>',
      unread: true
    },
    {
      id: '9002',
      title: '休講情報：架空の日',
      from: `架空学概論(1X)(${COURSE_ID})`,
      date: '2026/11/01 09:30',
      body: `<p>次回は休みです。</p><img src="/webclass/data/fake/map.png" alt="地図">
<a href="https://example.test/info">くわしい案内</a>
<a href="javascript:filedownload('/webclass/fake_down.php?file=plan.pdf&amp;acs_=0a0a0a0a')">予定.pdf</a>`
    }
  ];
  return { announcements };
}

/** お知らせの一覧と本文。本文の画面は実物が無いので、一覧と同じ外枠に入るものとする (未確認)。 */
export const announcementRoute: FakeRoute = ({ method, path, query }, { announcements: { announcements } }) => {
  if (method !== 'GET') return undefined;
  if (path === '/webclass/information.php/') return html(listPage(announcements, Number(query.get('page') ?? 1)));
  const id = /^\/webclass\/information\.php\/post\/(\d+)\/$/.exec(path)?.[1];
  if (id === undefined) return undefined;
  const found = announcements.find(announcement => announcement.id === id);
  if (!found) return redirect(`/webclass/information.php/?acs_=${acs()}`);
  found.unread = false;
  return html(
    popup(`<h3>${escapeHtml(found.title)}</h3><div>${escapeHtml(found.from)} - ${found.date}</div><div>${found.body}</div>`)
  );
};

const popup = (content: string) => `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>お知らせ - WebClass</title></head><body>
<a href="javascript:window.close();" class="uppernavi">&raquo; このウィンドウを閉じる</a>
<h1 class="pkgtitle bgc_main">お知らせ</h1>
<div class="navi"><dl><dd class="active"><a href="/webclass/information.php/">&raquo; 一覧</a></dd></dl></div>
<div class="content"><div class="infopkg">${content}</div></div></body></html>`;

function listPage(all: readonly FakeAnnouncement[], page: number): string {
  if (all.length === 0) return popup('<h3>お知らせ一覧</h3><div class="empty">お知らせはありません</div>');
  const pageCount = Math.ceil(all.length / PER_PAGE);
  const current = Math.min(page, pageCount);
  const first = (current - 1) * PER_PAGE;
  const shown = all.slice(first, first + PER_PAGE);
  const items = shown.map(
    ({ id, title, from, date, expires, unread }, index) => `<li class='${index % 2 === 0 ? 'odd' : 'eve'}'>
<a class="title${unread ? ' unread' : ''}" href="/webclass/information.php/post/${id}/?acs_=${acs()}">${escapeHtml(title)}</a><div class="data">
<div class="exhibitionInfo">${escapeHtml(from)} - ${date}${expires ? ` - <font color="red">公開期限 : ${expires}</font>` : ''}</div><div class="date"></div></div></li>`
  );
  return popup(`<h3>お知らせ一覧</h3>
<ol class="pager"><li><a href="/webclass/information.php/?acs_=${acs()}&amp;page=1">|&lt;</a></li><li>&lt;</li> <li><b>${current}</b></li> <li>&gt;</li></ol>
<ul class="info-list"><li class="head bgc_main">ページ ${current} / ${pageCount} ( No.${first + 1} - No.${first + shown.length} : 全 ${all.length} 件)</li>
${items.join('')}</ul>`);
}
