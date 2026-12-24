import type { FakeScreen, FakeUnipaSession } from '../types.ts';

interface Lesson {
  /** 0 が日曜日。 */
  weekday: number;
  jigen: number;
  period: [start: string, end: string];
  title: string;
  teachers: string[];
  /** 空のことがある。 */
  room: string;
  notices: { kind: string; date: string; title: string; from: string }[];
}

const LESSONS: readonly Lesson[] = [
  {
    weekday: 2,
    jigen: 1,
    period: ['09:30', '11:10'],
    title: '架空数学Ⅰ (1XX)',
    teachers: ['架空 太郎'],
    room: '【千住】1号館 10101教室',
    notices: [{ kind: '休講', date: '2026/12/07', title: '架空数学Ⅰの休講のお知らせ', from: '架空 太郎' }]
  },
  {
    weekday: 2,
    jigen: 3,
    period: ['13:20', '15:00'],
    title: '架空実験 (1XX)',
    teachers: ['架空 花子', '見本 次郎', '見本 三郎'],
    room: '【千住】2号館 20202教室',
    notices: []
  },
  { weekday: 4, jigen: 2, period: ['11:20', '13:00'], title: '架空英語 (1XX)', teachers: ['見本 次郎'], room: '', notices: [] }
];

/** ホームの「今日」。試験が動く日によらないよう、決めておく。 */
const TODAY = '2026/12/24';
const ALL_DAY = { date: '2026/11/03', title: '架空祭' };
const WEEKDAYS = '日月火水木金土';
const TABS = 'funcForm:j_id_8h';
const DATE_INPUT = `${TABS}:localDayDates:localDayDates_input`;
const DAY_PANEL = `${TABS}:j_id_e5`;
const LESSON_PANEL = `${TABS}:j_id_1tm`;

const weekdayOf = (date: string): number => new Date(`${date.replaceAll('/', '-')}T00:00:00Z`).getUTCDay();

const ajaxLink = (id: string, text: string, css = ''): string =>
  `<a id="${id}" href="#" class="ui-commandlink ui-widget ${css}" onclick="PrimeFaces.ab({s:&quot;${id}&quot;,f:&quot;funcForm&quot;,p:&quot;${id}&quot;,rv:true});return false;">${text}</a>`;

function lessonItem(base: string, index: number, lesson: Lesson, head: string): string {
  const id = `${base}:${index}`;
  const teachers = lesson.teachers.map((name, at) => ajaxLink(`${id}:j_id_1iu:${at}:j_id_1iv`, name)).join('<span class="textFrom mr-2 ml-2">／</span>');
  const notices = lesson.notices
    .map(
      ({ kind, date, title, from }, at) =>
        `<p><span class="signPortal signPortalKeiji">${kind}</span><span class="textDate">${date}</span>${ajaxLink(`${id}:j_id_1jx:${at}:j_id_1kn`, title, 'textTitle mr-2 ml-2')}<span class="textFrom">[</span><span class="textFrom mr-2 ml-2">${from}</span><span class="textFrom">]</span></p>`
    )
    .join('');
  return `<li class="ui-dataview-row"><div id="${id}:j_id_1hy" class="ui-panel lessonArea"><div class="ui-panel-content">
<div class="lessonHead"><p>${head}</p></div>
<div class="lessonMain"><p class="lessonTitle">${lesson.title}</p>
<div class="lessonDetail"><p>${teachers}</p>${lesson.room && `<div>${lesson.room}</div>`}</div>
<div class="ui-outputpanel lessonBtnArea"><button id="${id}:j_id_1jr" name="${id}:j_id_1jr" type="submit" onclick="PrimeFaces.ab({s:&quot;${id}:j_id_1jr&quot;,f:&quot;funcForm&quot;,p:&quot;${id}:j_id_1jr&quot;,u:&quot;pkx02301:dialog&quot;,rv:true});return false;"><span class="ui-button-text ui-c">シラバス照会</span></button></div>
<div class="ui-panel lessonKeijiArea dispUpdateKeiji"><div class="ui-panel-content">${notices}</div></div>
<input id="${id}:jugyoMemo" name="${id}:jugyoMemo" type="text" value=""><button id="${id}:j_id_1lw" name="${id}:j_id_1lw" type="submit" onclick="PrimeFaces.ab({s:&quot;${id}:j_id_1lw&quot;,f:&quot;funcForm&quot;});return false;"><span class="ui-button-text ui-c">登録</span></button>
</div></div></div></li>`;
}

const dataView = (id: string, items: readonly string[], empty: string): string =>
  `<div id="${id}" class="ui-dataview ui-dataview-list"><div class="ui-dataview-header"><span class="ui-button-text ui-c">ui-button</span></div><div id="${id}_content" class="ui-dataview-content">${
    items.length === 0 ? empty : `<ul class="ui-dataview-list-container">${items.join('')}</ul>`
  }</div></div>`;

function dayPanel(date: string): string {
  const base = `${TABS}:j_id_1he`;
  const items = LESSONS.filter(({ weekday }) => weekday === weekdayOf(date)).map((lesson, index) =>
    lessonItem(base, index, lesson, `<span class="period">${lesson.period[0]}</span><span class="period mr-2 ml-2">-</span><span class="period">${lesson.period[1]}</span>`)
  );
  // 予定があるときの実物の形は未確認。
  const allDay = date === ALL_DAY.date ? `<ul><li>${ALL_DAY.title}</li></ul>` : '<div class="ui-datalist-empty-message">予定はありません。</div>';
  return `<div id="${DAY_PANEL}" class="ui-panel portalMain"><div id="${DAY_PANEL}_content" class="ui-panel-content">
<div id="portalDate"><p><span class="dateDisp">${date}(${WEEKDAYS[weekdayOf(date)]})</span></p><p class="dateBtnArea"><span class="ctrl-calendarArea"><span id="${DATE_INPUT.replace(/_input$/, '')}" class="p-datepicker ui-calendar"><input id="${DATE_INPUT}" name="${DATE_INPUT}" type="text" value="${date}"></span></span></p></div>
<div id="portalSchedule1"><h3><span class="portalTitle letterSpaceHalf">終日</span></h3>${allDay}<div class="ui-panel myscheduleArea"><p><button type="submit"><span class="ui-button-text ui-c">マイスケジュール追加</span></button></p></div></div>
<div id="portalSchedule2"><h3><span class="portalTitle letterSpaceHalf">時間別</span></h3>${dataView(base, items, '予定はありません。')}</div></div></div>`;
}

function lessonPanel(): string {
  const base = `${TABS}:j_id_2vi`;
  const items = LESSONS.map((lesson, index) => lessonItem(base, index, lesson, `<span class="period">${WEEKDAYS[lesson.weekday]} ${lesson.jigen}</span>`));
  return `<div id="${LESSON_PANEL}" class="ui-outputpanel portalMain"><div id="portalLessonList">${dataView(base, items, '')}</div></div>`;
}

const dateOf = (session: FakeUnipaSession): string => (session.memory['date'] as string | undefined) ?? TODAY;

export const homeScreen: FakeScreen = {
  menu: '',
  path: '/uprx/up/bs/bsa001/Bsa00101.xhtml',
  render: session => ({
    form: `<div id="portalCont"><div id="${TABS}" class="ui-tabs"><div class="ui-tabs-panels"><div id="${TABS}:j_id_8i" class="ui-tabs-panel">${dayPanel(dateOf(session))}</div><div id="${TABS}:j_id_1nz" class="ui-tabs-panel ui-helper-hidden">${lessonPanel()}</div></div></div></div>`
  }),
  partial({ source, fields, session }) {
    if (source !== DATE_INPUT.replace(/_input$/, '')) return undefined;
    const date = fields.find(([name]) => name === DATE_INPUT)?.[1];
    if (date !== undefined && /^\d{4}\/\d\d\/\d\d$/.test(date)) session.memory['date'] = date;
    // 画面は @(.portalMain) を id の並びに直して送る。直さずに送ると、サーバーは何も描き直さない。
    const render = (fields.find(([name]) => name === 'jakarta.faces.partial.render')?.[1] ?? '').split(' ');
    const panels: Record<string, string> = { [DAY_PANEL]: dayPanel(dateOf(session)), [LESSON_PANEL]: lessonPanel() };
    return Object.fromEntries(Object.entries(panels).filter(([id]) => render.includes(id)));
  }
};
