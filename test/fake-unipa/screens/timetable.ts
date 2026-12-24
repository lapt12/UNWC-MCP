import type { FakeScreen, FakeUnipaSession } from '../types.ts';

export interface FakeClass {
  term: '前期' | '後期';
  day: string;
  period: number;
  code: string;
  name: string;
  /** 実物と同じく、複数の教員がいても 1 人だけ。 */
  teacher: string;
  /** 空のことがある。 */
  room: string;
  /** 週に複数回ある授業に付く印。 */
  repeated?: boolean;
}

const YEAR = 2026;
const DAYS = '月火水木金土';
const PERIODS = 8;
const TERMS = { '1': '前期', '2': '後期' } as const;
const DIALOG = 'pkx02301:dialogPanel';

export const TIMETABLE: readonly FakeClass[] = [
  { term: '前期', day: '月', period: 1, code: '1100000003', name: '架空英語 (1XX)', teacher: '見本 次郎', room: '' },
  { term: '後期', day: '火', period: 1, code: '1100000001', name: '架空数学Ⅰ (1XX)', teacher: '架空 太郎', room: '【千住】1号館10101教室', repeated: true },
  { term: '後期', day: '金', period: 2, code: '1100000001', name: '架空数学Ⅰ (1XX)', teacher: '架空 太郎', room: '【千住】1号館10101教室', repeated: true },
  { term: '後期', day: '火', period: 3, code: '11A000001A', name: '架空実験 (1XX)', teacher: '架空 花子', room: '【千住】2号館20202教室' },
  { term: '後期', day: '木', period: 2, code: '1100000003', name: '架空英語 (1XX)', teacher: '見本 次郎', room: '' },
  { term: '後期', day: '木', period: 2, code: '1100000004', name: '架空演習', teacher: '見本 三郎', room: '【千住】2号館20203教室' }
];

const buttonId = (index: number) => `funcForm:j_id_59:0:j_id_5l:0:j_id_5p:0:j_id_5t:${index}:j_id_6d`;

function classInfo(item: FakeClass): string {
  const id = buttonId(TIMETABLE.indexOf(item));
  return `<div class="jugyo-info jugyo-normal ">
<div class="fontB">${item.name}</div><div class="">${item.teacher}</div><div class=""><span>${item.room}</span></div><div class="">${item.code}</div><div class="taniSu">2.0単位</div>
${item.repeated ? '<div class="sign signClass">複数回</div>' : ''}<div><div class="noTextIconLine alignRight"><button id="${id}" name="${id}" class="ui-button noText" onclick="PrimeFaces.ab({s:&quot;${id}&quot;,f:&quot;funcForm&quot;,p:&quot;${id}&quot;,u:&quot;@none&quot;});return false;" title="シラバスを照会します。" type="submit"><span class="ui-button-text ui-c">シラバスを照会します。</span></button></div></div></div>`;
}

function termTable(year: number, term: string, index: number): string {
  const classes = TIMETABLE.filter(item => year === YEAR && item.term === term);
  const cell = (day: string, period: number) => {
    const found = classes.filter(item => item.day === day && item.period === period);
    return `<td class="colYobi">${found.map(classInfo).join('') || '<div class="jugyo-info jugyo-normal noClass"></div>'}</td>`;
  };
  const rows = Array.from({ length: PERIODS }, (_, row) => `<tr><td class="colJigen ui-widget-header">${row + 1}</td>${[...DAYS].map(day => cell(day, row + 1)).join('')}</tr>`);
  const credits = new Set(classes.map(item => item.code)).size * 2;
  return `<fieldset id="funcForm:j_id_59:${index}:j_id_5b" class="ui-fieldset colGakki"><legend class="ui-fieldset-legend"><span class="ui-fieldset-toggler"></span>${year}年度 ${term}</legend><div class="ui-fieldset-content">
<div class="ui-outputpanel exampleJugyoStatus"> <span class="jugyoError"></span>エラー</div><div class="alignRight">${term}合計単位 ${credits}.0</div>
<table class="table table-bordered classTable"><thead><tr><th class="ui-widget-header headerJigen"></th>${[...DAYS].map(day => `<th class="ui-widget-header headerYobi">${day}曜日</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div></fieldset>`;
}

function form({ memory }: FakeUnipaSession): string {
  const year = (memory['year'] as number | undefined) ?? YEAR;
  const gakki = (memory['gakki'] as string | undefined) ?? '';
  const terms = Object.entries(TERMS).filter(([value]) => gakki === '' || gakki === value);
  const option = (value: string, text: string) => `<option value="${value}"${value === gakki ? ' selected="selected"' : ''}>${text}</option>`;
  const judge = 'funcForm:j_id_50';
  return `<input id="funcForm:nendo_input" name="funcForm:nendo_input" type="text" value="${year}">
<select id="funcForm:gakki_input" name="funcForm:gakki_input">${option('', 'すべて対象')}${option('1', '前期')}${option('2', '後期')}</select>
<button id="funcForm:search" name="funcForm:search" onclick="PrimeFaces.ab({s:&quot;funcForm:search&quot;,f:&quot;funcForm&quot;,u:&quot;funcForm&quot;});return false;" type="submit"><span class="ui-button-text ui-c">表示</span></button>
<button id="${judge}" name="${judge}" onclick="PrimeFaces.confirm({source:&quot;${judge}&quot;});return false;" type="submit"><span class="ui-button-text ui-c">進級見込判定</span></button>
${terms.map(([, term], index) => termTable(year, term, index)).join('')}`;
}

/** シラバスのボタンを押すと入る詳細。項目は、実物の見出しから少しだけ選んだもの。 */
function syllabusDialog(item: FakeClass): string {
  const row = (...pairs: [heading: string, value: string][]) =>
    `<div class="rowStyle">${pairs.map(([heading, value]) => `<div class="ui-widget-header">${heading}</div><div class="ui-widget-content"><div class="fr-box fr-view">${value}</div></div>`).join('')}</div>`;
  return `<div id="${DIALOG}"><form id="pkx02301:j_id_8v" name="pkx02301:j_id_8v" method="post" action="${timetableScreen.path}"><div id="pkx02301:ch:table">
${row(['授業コード', item.code], ['科目ナンバリング', ''])}${row(['授業名', item.name])}${row(['英文名', 'Fake Course'])}
${row(['開講年度学期', `${YEAR}年度 ${item.term}`], ['曜日・時限', `${item.day}${item.period}`])}${row(['単位数', '2.0'], ['教室', item.room])}${row(['担当教員(先頭者が主担当)', item.teacher])}
${row(['目的概要', `<p>${item.name}の目的。</p>`])}${row(['教科書名', '架空の教科書'])}${row(['評価方法', '架空の試験 100%'])}${row(['第1回', '架空のガイダンス'])}
</div></form></div>`;
}

export const timetableScreen: FakeScreen = {
  menu: '学生時間割表',
  path: '/uprx/up/km/kmd008/Kmd00801.xhtml',
  render: session => ({ form: form(session), dialogs: `<div id="${DIALOG}"></div>` }),
  partial({ source, fields, session }): Record<string, string> | undefined {
    const chosen = TIMETABLE.find((_, index) => buttonId(index) === source);
    if (chosen) return { [DIALOG]: syllabusDialog(chosen) };
    if (source !== 'funcForm:search') return undefined;
    const field = (name: string) => fields.find(([candidate]) => candidate === name)?.[1] ?? '';
    session.memory['year'] = Number(field('funcForm:nendo_input'));
    session.memory['gakki'] = field('funcForm:gakki_input');
    return { funcForm: form(session) };
  }
};
