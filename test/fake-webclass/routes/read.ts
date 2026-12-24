import { fakeDate } from '../data.ts';
import type { FakeContent, FakeCourse } from '../data.ts';
import { STUDENT } from '../attempt/pages.ts';
import { acs, escapeHtml, html, jsRedirect, redirect } from '../http.ts';
import type { FakeRoute, FakeSession } from '../http.ts';
import { findCourse, findFakeContent } from '../state.ts';
import type { FakeState } from '../state.ts';

interface Term {
  year: string;
  semester: string;
}

/** 選んだ年度と学期は、ログインごとに残る。新しいログインでは state の値 (既定) に戻る。 */
const chosenTerms = new WeakMap<FakeSession, Term>();

/** トップ、授業ページ、説明画面。 */
export const readRoute: FakeRoute = (request, state) => {
  const { method, path, query, session } = request;
  if (method === 'GET' && path === '/webclass/index.php') {
    const { year, semester } = chosenTerms.get(session) ?? state;
    const term = { year: query.get('year') ?? year, semester: query.get('semester') ?? semester };
    if (query.has('year') || query.has('semester')) chosenTerms.set(session, term);
    return html(topPage(state, term));
  }

  const [, courseId, rest] = /^\/webclass\/course\.php\/([^/]+)\/(.*)$/.exec(path) ?? [];
  // 今いる授業でない授業のページを開くと、本物はログアウトへ移す。
  if (courseId !== undefined && rest !== 'login' && session.courseId !== courseId) return redirect('/webclass/logout.php');
  if (method === 'GET' && courseId !== undefined && (rest === 'login' || rest === '')) {
    const course = findCourse(state, courseId);
    if (!course) return jsRedirect(`/webclass/index.php?acs_=${acs()}`);
    session.courseId = course.id;
    return rest === 'login' ? jsRedirect(`/webclass/course.php/${courseId}/?acs_=${acs()}`) : html(coursePage(course));
  }

  if (method === 'GET' && path === '/webclass/show_info.php') {
    const content = findFakeContent(state, session.lastMaterialId ?? query.get('set_contents_id'));
    if (content) return html(infoScreen(state, content, query));
  }
  return undefined;
};

const DAYS = ['月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日', '日曜日'];

function topPage(state: FakeState, term: Term): string {
  const token = acs();
  const courses = term.year === '2026' && term.semester === '2' ? state.courses : [];
  const label = (course: FakeCourse) => `&raquo; ${escapeHtml(course.name)}${course.id.length === 32 ? '' : `(${course.id})`}`;
  const href = (course: FakeCourse) => `/webclass/course.php/${course.id}/login?acs_=${token}`;
  const notice = (course: FakeCourse) => (course.notice ? `<div class='course-contents-info'>${course.notice}</div>` : '');
  const at = (day: number, period: number) => courses.filter(course => course.slots.some(slot => slot.day === day && slot.period === period));
  const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(period => {
    const cells = DAYS.map((_, index) => {
      const cell = at(index + 1, period).map(course => `<div><a href='${href(course)}' Target='_top'>${label(course)}${notice(course)}</a></div>`);
      return cell.length === 0 ? "<td class='blank'><BR></td>" : `<TD align="left" valign="top" class=''>${cell.join('<BR>')}</TD>`;
    });
    return `<tr data-class_order="${period}"><td height="55" nowrap class='schedule-table-class_order'>${period}限</td>${cells.join('')}</tr>`;
  });
  const mobile = courses
    .filter(course => course.slots.length > 0)
    .map(
      course =>
        `<a class="list-group-item course" href="${href(course)}"><h4 class='list-group-item-heading'>${label(course)}</h4><div class="list-group-item-text">${notice(course)}</div></a>`
    );
  const others = courses
    .filter(course => course.slots.length === 0)
    .map(
      course => `<li><h4 class='courseTree-levelTitle'>${course.category}</h4><ul class="courseTree courseLevelTwo"><li>
<div class="title"><h5>受講必須</h5></div><ul class="courseTree courseList" id="%s"><li><div class="course-data-box-normal">
<div class='course-title'><a href='${href(course)}' target='_top'>${label(course)} </a><span class='course-info'><SPAN class='dimgray'>&nbsp; &nbsp; ${course.term}&nbsp; </SPAN></span></div>
${course.memo ? `<div class='course-memo' style='background-color:#fff;'>${course.memo}</div>` : ''}</div></li></ul></li></ul></li>`
    );
  const option = (value: string, text: string, selected: string) => `<option value='${value}' ${value === selected ? 'selected' : ''} >${text}</option>`;
  return `<!doctype html>
<html lang="ja"><head><title>コースリスト - WebClass</title></head><body>
<h3 class="page-header">参加しているコース</h3>
<form action="/webclass/index.php?acs_=${token}" name="condition" autocomplete="off" class="form-inline">
<select name="year">${['all', '2027', '2026', '2025'].map(year => option(year, year === 'all' ? 'All' : year, term.year)).join('')}</select>
<select name="semester">${option('all', 'All', term.semester)}${option('1', '前期', term.semester)}${option('2', '後期', term.semester)}</select>
</form>
<table class="schedule-table" id="schedule-table"><thead><tr><th class=""></th>${DAYS.map(day => `<th height='30' nowrap class=''>${day}</th>`).join('')}</tr></thead>
<tbody>${rows.join('')}</tbody></table>
<div class="visible-xs list-group schedule-list">${mobile.join('')}</div>
<a href="/webclass/index.php/courses/?acs_=${token}" class="btn btn-default">コースを追加</a>
<h4>その他のコース</h4>
<div id="courses_list_left"><ul class="courseTree courseLevelOne">${others.join('')}</ul></div>
</body></html>`;
}

function coursePage(course: FakeCourse): string {
  const token = acs();
  const base = `/webclass/course.php/${course.id}`;
  const folders = course.folders.map(
    folder => `<section id="${folder.title === '' ? '' : folder.id}" data-folder-id="${folder.id}" class="panel panel-default cl-contentsList_folder">
<div class="panel-heading"><h4 class="panel-title">${folder.title}</h4></div>
<div class="list-group">${folder.contents.map(content => contentItem(content, folder.id, base, token)).join('')}</div></section>`
  );
  return `<!doctype html>
<html lang="ja"><head><title>${escapeHtml(course.name)}(${course.id}) - WebClass</title>
<script class="js-config" type="application/json">{"TOP_URL":"\\/webclass\\/","language":"JAPANESE","max_upload_file_size":314572800}</script>
</head><body>
<header><div class="navbar-brand"><a class="hidden-xs course-webclass" href="${base}/logout">WebClass</a>
<a class="course-name" href="${base}/">${escapeHtml(course.name)}(${course.id})</a></div>
<ul id="menu"><li><a href="${base}/my-reports?acs_=${token}">マイレポート</a></li><li><a href="${base}/scores?acs_=${token}">集計</a></li></ul></header>
<div id="js-contents"><course-learning-index timeline_thread_id="" enable_timeline="1"><div slot="contents">${folders.join('')}</div></course-learning-index></div>
</body></html>`;
}

/** 利用可能期間の中か。 */
export function isAvailable({ start, end }: FakeContent): boolean {
  const now = fakeDate(0, new Date(Date.now() + 9 * 3_600_000).toISOString().slice(11, 16));
  return (start === undefined || start <= now) && (end === undefined || now <= end);
}

function contentItem(content: FakeContent, folderId: string, base: string, token: string): string {
  const { id, start, end, execCount = 0 } = content;
  const available = isAvailable(content);
  const name = escapeHtml(content.name);
  const endSeconds = end === undefined ? 0 : Date.parse(`${end.replaceAll('/', '-').replace(' ', 'T')}:59+09:00`) / 1000;
  const detail = (href: string, text: string) =>
    `<div class='cl-contentsList_contentDetailListItem'><div class='cl-contentsList_contentDetailListItemData'><a href="${href}?acs_=${token}">${text}</a></div></div>`;
  return `<section data-contents-id="${id}" data-contents-name="${name}" data-end-date="${endSeconds}" data-exec-count="${execCount}"
data-resubmit-available="0" data-parent-folder-id="${folderId}" class="list-group-item cl-contentsList_listGroupItem">
<div class="cl-contentsList_content"><div class="cl-contentsList_contentInfo">
<h4 class="cm-contentsList_contentName">
${available ? `<a href="/webclass/do_contents.php?reset_status=1&set_contents_id=${id}">${name}</a>` : `<div>${name}</div>`}</h4>
<div class="cl-contentsList_categoryLabel">${content.kind}</div>
${content.unitContents ? `<ol class="cl-contentsList_scenarioContents"><table>${content.unitContents.map(unit => `<tr><td align = " left ">${unit}</td></tr><tr><td></td></tr></tr>`).join('')}</table></ol>` : ''}
${start && end ? `<div class='cm-contentsList_contentDetailListItem'><div class='cm-contentsList_contentDetailListItemLabel'>利用可能期間</div><div class='cm-contentsList_contentDetailListItemData'>  ${start} - ${end}</div></div>` : ''}
${content.latestPost ? `<div class='cm-contentsList_contentDetailListItem'><div class='cm-contentsList_contentDetailListItemData'><span class="text-info" title="2026-04-01 09:00:00<br>架空 投稿者">${content.latestPost}</span></div></div>` : ''}
</div><div class="cl-contentsList_contentDetail"><div class="cl-contentsList_contentDetailList">
${detail(`${base}/contents/${id}/`, '詳細')}${execCount > 0 ? detail(`${base}/contents/${id}/history`, `利用回数 ${execCount}`) : ''}
</div></div></div></section>`;
}

/** 説明画面。query はこの画面の URL のもの。 */
export function infoScreen(state: FakeState, content: FakeContent, query: URLSearchParams): string {
  const kept = new URLSearchParams([...query].filter(([name]) => name !== 'acs_' && name !== 'mbl')).toString();
  if (query.has('mbl')) return infoPage(content, kept);
  const course = state.courses.find(({ folders }) => folders.some(({ contents }) => contents.includes(content)))!;
  return framedInfoPage(content, course, kept);
}

function conditionLists(content: FakeContent): string {
  const list = (name: string, items: string[] = [], extra = '') =>
    items.length === 0 ? '' : `<ul class="${name}">${items.map(item => `<li>&curren; ${item}</li>`).join('')}${extra}</ul>`;
  const password = content.password === undefined ? '' : " <input type='password' name='exec_password' size='10' maxlength='10'>";
  return list('restrictterms', content.restrict, password) + list('absoluteterms', content.absolute);
}

const DISABLED_START = '<SPAN class=dimgray>[ 開始 ]</SPAN>';

/** show_frame.php の枠の中に出る、PC 用の説明画面。実物はレポート 1 件で、回数、パスワード、開始できないときの形は、スマートフォン用の画面からの推測。 */
function framedInfoPage(content: FakeContent, course: FakeCourse, query: string): string {
  const start = content.notStartable ? DISABLED_START : '<INPUT name="next" type="submit" value="開始" onClick="startContent()">';
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd">
<html lang="ja"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<title>${escapeHtml(content.name)} - WebClass</title></head>
<body>
<div id="PageBody"><table class="layouter"><tr>
<td class="navi" VALIGN="top" height="100%"><div id="WsTitle" class="bgc_sub">
  <h1><a href="/webclass/login.php?acs_=${acs()}" title="コースメニュートップに戻ります" target="_top">&raquo; ${escapeHtml(course.name)}(${course.id})</a></h1>
  <h2 class="">&nbsp;</h2></div>
<div id="User">${STUDENT} さんがログイン中</div><hr/><TABLE id='ScenarioNavi'></TABLE> &nbsp;</td><td valign="top">
<FORM METHOD="POST" ACTION="show_info.php?${escapeHtml(query)}&amp;acs_=${acs()}" autocomplete="off" name="info">
    <table id="ContentInfo" align="center" width="50%">
        <TR><th>${escapeHtml(content.name)}</th></TR>
        <TR><TD>
          <p>${content.description ?? ''}</p>${conditionLists(content)}            </td></tr></table>
    <TABLE BORDER=0 ALIGN="CENTER"><TR><TD align=center>
      ${start}&nbsp;  &nbsp&nbsp; <INPUT name='giveup' type='submit' value='終了'>            </TD></TR></TABLE>
</FORM><td></tr></table></div><div id="PageFoot"></div></body></html>`;
}

/** スマートフォン用の説明画面。mbl=1 を付けて直に開くか、幅の狭い端末で教材を開くと出る。 */
export function infoPage(content: FakeContent, query: string): string {
  const start = content.notStartable ? DISABLED_START : "<INPUT name='next' type='submit' value='開始' data-theme='b' onclick='startContent()'>";
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<script type="text/javascript">
function startContent() {
}
function openScorm12RuntimeWindow() {
    var windowStyle = "toolbar=no,location=no,directories=no,status=yes,menubar=no,scrollbars=yes,resizable=yes";
    var url = '';
    return window.open(url, 'scorm12Runtime', windowStyle);
}
</script><title>ContentStart -  - WebClass</title></head>
<body><div data-role="page"><div data-role="header" data-position="fixed"><h1>${content.kind === '資料' ? '資料' : 'テスト/アンケート'}</h1></div>
<div data-role="content">
<h2 class="wcl_pageMainTitle">${escapeHtml(content.name)}</h2>
<p>${content.description ?? ''}</p>

<form method="post" action="/webclass/show_info.php?${escapeHtml(query)}&amp;mbl=1&amp;acs_=${acs()}" autocomplete="off">
<table id="ContentInfo"><tr><td>
${conditionLists(content)}</td></tr></table>
${start}&nbsp;  &nbsp;&nbsp; <INPUT name='giveup' type='submit' value='終了'></form>
</div></div></body></html>`;
}
