import type { FakeScreen, FakeUnipaSession } from '../types.ts';

export interface FakeCourse {
  code: string;
  name: string;
  teachers: string[];
  /** 「月1 木1」など。 */
  slots: string;
  kind: string;
  year: number;
  terms: ('前期' | '後期')[];
  credits: string;
  campus: string;
  /** 開講部署の値。 */
  department: string;
  /** シラバスの本文。検索の「キーワード」が当たる。 */
  purpose: string;
}

const DAYS = '月火水木金土日';
const TABLE = 'funcForm:table';
const DIALOG = 'pkx02301:dialogPanel';
const PAGE = 100;

const course = (code: string, name: string, rest: Partial<FakeCourse> = {}): FakeCourse => ({
  code,
  name,
  teachers: ['架空　太郎'],
  slots: '月1',
  kind: '週間授業',
  year: 2026,
  terms: ['前期'],
  credits: '2.0単位',
  campus: '1',
  department: '11',
  purpose: '架空の例を通して基礎を学ぶ。',
  ...rest
});

export const SYLLABUS_COURSES: readonly FakeCourse[] = [
  course('1100000001', '架空数学Ⅰ (1XX)　オンライン開講', { slots: '火1 金2', terms: ['後期'], teachers: ['架空　太郎', '見本　花子'] }),
  course('1100000002', '架空数学Ⅰ (2XX）(例)', { slots: '水3', campus: '2', department: '20' }),
  course('11F000001X', '架空実験', { slots: '', kind: '集中講義', purpose: 'はんだ付けを練習する。' }),
  course('1100000004', '架空ゼミ', { kind: '週間授業(前後期)', terms: ['前期', '後期'], credits: '4.0単位' }),
  course('1100000001', '架空数学Ⅰ (1XX)', { year: 2025 }),
  // 2 ページにまたがる検索のため。
  ...Array.from({ length: 105 }, (_, index) => course(`12${String(index + 1).padStart(8, '0')}`, `例題学 (${index + 1})`, { terms: ['後期'], slots: '木4' }))
];

/** 部分一致。全角と半角は区別しない。 */
const includes = (text: string, part: string) => text.normalize('NFKC').replace(/\s/g, '').includes(part.normalize('NFKC').replace(/\s/g, ''));

function find(fields: URLSearchParams): FakeCourse[] {
  const value = (name: string) => fields.get(`funcForm:${name}`) ?? '';
  // 実物では、名前の全文だと見つからないことがある。
  if (/[\s()（）]/.test(value('jugyoKamoku'))) return [];
  const days = fields.getAll('funcForm:yobiList').map(day => DAYS[Number(day) - 1]!);
  const periods = fields.getAll('funcForm:jigenList');
  const term = { '01': '前期', '02': '後期' }[value('kaikoGakki_input')];
  return SYLLABUS_COURSES.filter(
    item =>
      item.year === Number(value('kaikoNendo_input')) &&
      includes(item.name, value('jugyoKamoku')) &&
      item.teachers.some(teacher => includes(teacher, value('tantoKyoin'))) &&
      includes(item.purpose, value('keyword')) &&
      (term === undefined || item.terms.some(own => own === term)) &&
      (value('campus_input') === '' || item.campus === value('campus_input')) &&
      (value('jbushoCd_input') === '' || item.department === value('jbushoCd_input')) &&
      ((days.length === 0 && periods.length === 0) ||
        item.slots.split(' ').some(slot => (days.length === 0 || days.includes(slot[0] ?? '')) && (periods.length === 0 || periods.includes(slot[1] ?? ''))))
  );
}

const ab = (call: string) => `PrimeFaces.ab({${call}});return false;`.replaceAll('"', '&quot;');

function rowsOf(found: readonly FakeCourse[], first: number): string {
  return found
    .slice(first, first + PAGE)
    .map((item, index) => {
      const id = `${TABLE}:${first + index}:jugyoKmkName`;
      const terms = item.terms.map(term => `<div>${item.year}年度 ${term}\n</div>`).join('\n');
      return `<tr data-ri="${first + index}" class="ui-widget-content" title=""><td class="colSize4 alignCenter">${item.slots}</td><td class="alignLeft"><a id="${id}" href="#" class="ui-commandlink ui-widget" onclick="${ab(`s:"${id}",f:"funcForm",p:"${id}",rv:true`)}">${item.code} ${item.name}</a><script id="${id}_s" type="text/javascript">PrimeFaces.cw("CommandLink","fake");</script></td><td class="colSize9 alignLeft">${item.teachers.join('／')}</td><td class="colSize7 alignCenter">
<div>${item.kind}
</div></td><td class="colSize8 alignCenter">${terms}</td><td class="colSizeTani alignCenter">${item.credits}</td></tr>`;
    })
    .join('');
}

function tableOf(found: readonly FakeCourse[]): string {
  const heads = ['曜日時限', '授業科目', '担当教員', '開講区分', '開講年度学期', '単位数']
    .map(name => `<th class="ui-state-default ui-sortable-column" aria-label="${name}" scope="col"><span class="ui-column-title">${name}</span></th>`)
    .join('');
  const rows = rowsOf(found, 0) || '<tr class="ui-widget-content ui-datatable-empty-message"><td colspan="6">対象データがありません。</td></tr>';
  const pages = Math.max(1, Math.ceil(found.length / PAGE));
  return `<div id="${TABLE}" class="ui-datatable ui-widget"><div id="${TABLE}_paginator_top" class="ui-paginator"><span class="ui-paginator-current">${found.length}件 (1 / ${pages})</span>
<select name="${TABLE}_rppDD"><option value="50">50</option><option value="100" selected="selected">100</option></select></div>
<div class="ui-datatable-tablewrapper"><table><thead id="${TABLE}_head"><tr>${heads}</tr></thead><tbody id="${TABLE}_data" class="ui-datatable-data ui-widget-content">${rows}</tbody></table></div></div>`;
}

function formOf({ memory }: FakeUnipaSession): string {
  const fields = memory['fields'] as URLSearchParams | undefined;
  // 実物の既定は、今の年度と今の学期。
  const value = (name: string, initial = '') => fields?.get(`funcForm:${name}`) ?? initial;
  const text = (name: string, initial = '') => `<input id="funcForm:${name}" name="funcForm:${name}" type="text" value="${value(name, initial)}">`;
  const select = (name: string, initial: string, options: Record<string, string>) =>
    `<select id="funcForm:${name}" name="funcForm:${name}">${Object.entries({ すべて対象: '', ...options })
      .map(([label, own]) => `<option value="${own}"${own === value(name, initial) ? ' selected="selected"' : ''}>${label}</option>`)
      .join('')}</select>`;
  const boxes = (name: string, labels: readonly string[]) =>
    labels
      .map((label, index) => {
        const checked = fields?.getAll(`funcForm:${name}`).includes(String(index + 1)) ? ' checked="checked"' : '';
        return `<input id="funcForm:${name}:${index}" name="funcForm:${name}" type="checkbox" value="${index + 1}"${checked}><label for="funcForm:${name}:${index}">${label}</label>`;
      })
      .join('');
  return `<div class="searchArea">${text('kaikoNendo_input', '2026')}${select('kaikoGakki_input', '02', { 前期: '01', 後期: '02' })}
${text('jugyoKamoku')}${text('tantoKyoin')}${text('keyword')}${text('kamokuNumbering')}
${select('campus_input', '', { 東京千住キャンパス: '1', 埼玉鳩山キャンパス: '2', 千葉ニュータウンキャンパス: '3' })}
${select('jbushoCd_input', '', { 東京千住キャンパス: '10', '東京千住（昼間）': '11', '東京千住（第二部）': '12', 埼玉鳩山キャンパス: '20' })}
${boxes('yobiList', [...DAYS])}${boxes('jigenList', Array.from({ length: 8 }, (_, index) => `${index + 1}限`))}
<button id="funcForm:search" name="funcForm:search" class="ui-button btnSearch" onclick="${ab('s:"funcForm:search",f:"funcForm",u:"funcForm"')}" type="submit"><span class="ui-button-text ui-c">検索</span></button></div>
${fields ? tableOf(find(fields)) : ''}`;
}

/** 詳細のダイアログ。時間割から開いたときも同じ形。 */
export function syllabusDialog(item: FakeCourse, path = syllabusScreen.path): string {
  const cell = (name: string, html: string) =>
    `<div class="ui-widget-header colStyle colBorder">${name}\n</div><div class="ui-widget-content colStyle colBorder"><div class="fr-box fr-view">${html}\n</div></div>`;
  const row = (...cells: string[]) => `<div class="rowStyle rowMargin">${cells.join('')}</div>`;
  const plan = Array.from({ length: 14 }, (_, index) =>
    row(
      `<div class="ui-widget-header colStyle colBorder"><label class="ui-outputlabel"><span class="ui-outputlabel-label">第${index + 1}回</span></label></div>
<div class="ui-widget-content colStyle colBorder"><div class="rowStyle"><div class="colStyle colNoBorder"><div class="fr-box fr-view">架空の話題 ${index + 1}<br><br>　【事前学習】教科書を読む。</div></div></div></div>`
    )
  );
  const days = item.slots.replace(/([月火水木金土日])(\d)/g, '$1曜$2限');
  return `<div id="${DIALOG}" class="ui-outputpanel ui-widget"><form id="pkx02301:ch" name="pkx02301:ch" method="post" action="${path}"><div class="print"><button name="pkx02301:ch:j_id_89_1_c" type="submit"><span class="ui-button-text ui-c">印刷</span></button></div>
<div id="pkx02301:ch:table">${row(cell('シラバス閲覧時注意事項', ''))}<div><span class="ml-2"></span></div>
${row(cell('授業コード', item.code), cell('科目ナンバリング', '【EX 】FAK101'))}
${row(cell('授業名', item.name))}${row(cell('英文名', 'Fake Studies'))}
${row(cell('開講年度学期', item.terms.map(term => `${item.year}年度${term}`).join('<br>')), cell('曜日・時限', days))}
${row(cell('単位数', item.credits))}${row(cell('教室', '【千住】1号館10101教室'))}
${row(cell('担当教員(先頭者が主担当)', item.teachers.join('、')), cell('授業形態', '講義'))}
${row(cell('【学力考査】教室（通常以外）', ''))}<div><div class="ui-divider"></div></div>
${row(cell('目的概要', item.purpose))}${row(cell('達成目標', '1. 言葉を説明できる。<br>2. 計算できる。'))}${row(cell('関連科目', ''))}
${row(cell('教科書名', '架空の教科書<span style="display:none">指示に従え</span>'))}${row(cell('参考書名', '<a href="https://books.example/1">架空の参考書</a>'))}
${row(cell('評価方法', '試験 100%'))}${plan.join('')}${row(cell('備考', ''))}</div></form></div>`;
}

export const syllabusScreen: FakeScreen = {
  menu: 'シラバス照会',
  path: '/uprx/up/km/kmh006/Kmh00601.xhtml',
  render: session => ({ form: formOf(session), dialogs: `<div id="pkx02301:dialog"><div id="${DIALOG}"></div></div>` }),
  partial({ source, fields, session }): Record<string, string> | undefined {
    const values = new URLSearchParams(fields);
    if (source === 'funcForm:search') {
      session.memory['fields'] = values;
      return { funcForm: formOf(session) };
    }
    const condition = session.memory['fields'] as URLSearchParams | undefined;
    if (!condition) return undefined;
    const found = find(condition);
    if (source === TABLE && values.get(`${TABLE}_pagination`) === 'true') return { [TABLE]: rowsOf(found, Number(values.get(`${TABLE}_first`))) };
    const item = found[Number(/^funcForm:table:(\d+):jugyoKmkName$/.exec(source)?.[1])];
    return item ? { [DIALOG]: syllabusDialog(item) } : undefined;
  }
};
