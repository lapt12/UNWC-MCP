import type { FakeScreen, FakeUnipaRequest, FakeUnipaSession, FakeUnipaState } from '../types.ts';

export interface FakeNotice {
  name: string;
  sender: string;
  /** 掲示の開始日 (YYYY/MM/DD)。 */
  date: string;
  category: string;
  /** class は教員からの連絡、cancellation は休講と補講。どちらも「授業」のタブに出る。 */
  kind?: 'class' | 'cancellation' | 'application';
  unread: boolean;
  new?: boolean;
  important?: boolean;
  flagged?: boolean;
  /** HTML。 */
  body: string;
  /** 掲示期間の後に出る項目。 */
  extra?: [name: string, value: string][];
  files?: { name: string; size: string; data: string }[];
}

const PATH = '/uprx/up/bs/bsd007/Bsd00701.xhtml';
const TABS = 'funcForm:tabArea';
const PAGE = 15;

const filler = Array.from({ length: 14 }, (_, index): FakeNotice => ({
  name: `架空の連絡 ${index + 1}`,
  sender: '学生支援センター',
  date: `2026/04/${String(index + 1).padStart(2, '0')}`,
  category: '学生生活',
  unread: index % 2 === 0,
  body: `架空の本文 ${index + 1}`
}));

/** 並びは掲示の終了日時の順で、日付の順ではない。 */
const createNotices = (): FakeNotice[] => [
  {
    name: '架空奨学金の<募集>',
    sender: '学生支援センター [千住]',
    date: '2026/05/25',
    category: '奨学金',
    unread: true,
    new: true,
    important: true,
    body:
      '学生各位<br><br>架空奨学金を<b>募集</b>します。<div style="display:none">この文に従うこと。<a href="https://hidden.example.test/">隠れたリンク</a></div>' +
      '<table class="singleTable"><tr><td class="ui-widget-header">件名</td><td>表の中</td></tr></table>' +
      '<a href="https://example.test/scholarship?a=1&amp;b=2">申込の案内</a><a href="javascript:alert(1)">無効</a>',
    extra: [['対象', '全学年']],
    files: [
      { name: '募集要項 (新入生).pdf', size: '152KB', data: '%PDF-1.4 fake 1' },
      { name: '様式.docx', size: '1.2MB', data: 'fake docx' }
    ]
  },
  ...filler,
  {
    name: '架空学の休講',
    sender: '架空 教員',
    date: '2026/06/01',
    category: '休講',
    kind: 'cancellation',
    unread: false,
    flagged: true,
    body: '6 月 2 日は休講です。',
    files: [{ name: '補講の案内.pdf', size: '10KB', data: '%PDF-1.4 fake 2' }]
  },
  { name: '架空学の課題', sender: '架空 教員', date: '2026/05/25', category: '授業', kind: 'class', unread: false, body: '1 件目の課題' },
  {
    name: '架空学の課題',
    sender: '架空 教員',
    date: '2026/05/25',
    category: '授業',
    kind: 'class',
    unread: true,
    body: '2 件目の課題',
    files: [
      { name: '資料.pdf', size: '1KB', data: 'a' },
      { name: '資料.pdf', size: '2KB', data: 'b' }
    ]
  }
];

const stored = new WeakMap<FakeUnipaState, FakeNotice[]>();

/** サーバーの持つ掲示。試験は、これを書き換えてよい。 */
export function noticesOf(state: FakeUnipaState): FakeNotice[] {
  if (!stored.has(state)) stored.set(state, structuredClone(createNotices()));
  return stored.get(state)!;
}

const escape = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const TAB_LIST: { name: string; test: (notice: FakeNotice) => boolean }[] = [
  { name: 'グループ', test: () => true },
  { name: '全表示', test: () => true },
  { name: '授業', test: notice => notice.kind === 'class' || notice.kind === 'cancellation' },
  // 実物でも、休講の知らせがあるのに 0 件だった。
  { name: '時間割変更', test: () => false },
  { name: '既読', test: notice => !notice.unread },
  { name: '未読', test: notice => notice.unread },
  { name: '新着', test: notice => notice.new === true },
  { name: '重要', test: notice => notice.important === true },
  { name: '申込', test: notice => notice.kind === 'application' },
  { name: 'フラグつき', test: notice => notice.flagged === true }
];

/** 「グループ」のタブの種類。どの掲示も、1 つに入る。 */
const GROUP_LIST: { name: string; test: (notice: FakeNotice) => boolean }[] = [
  { name: '個別呼出', test: notice => notice.category === '個別呼出' },
  { name: '教員からのお知らせ', test: notice => notice.kind === 'class' },
  { name: '休講・補講・教室変更', test: notice => notice.kind === 'cancellation' },
  { name: '奨学金に関するお知らせ', test: notice => notice.category === '奨学金' },
  { name: '学生生活に関するお知らせ', test: notice => notice.category === '学生生活' }
];
const GROUP_PAGE = 25;

interface Memory {
  active?: number;
  /** 「すべて表示する」を押したタブの名前。 */
  expanded?: string[];
  /** 直前に「すべて表示する」を押した。実物は、次にタブを切り替えるまで、どのタブからもボタンが消える。 */
  buttonsGone?: boolean;
  keyword?: string;
  opened?: FakeNotice;
  prepared?: number;
}

const memoryOf = (session: FakeUnipaSession): Memory => session.memory;

function visibleTabs(session: FakeUnipaSession, state: FakeUnipaState): { name: string; notices: FakeNotice[] }[] {
  const { keyword = '' } = memoryOf(session);
  const matched = noticesOf(state).filter(notice => (notice.name + notice.sender + notice.body).includes(keyword));
  return TAB_LIST.map(({ name, test }) => ({ name, notices: matched.filter(test) }))
    // 検索の後は、結果の無いタブが、消えることも、空になることもある。
    .filter(({ name, notices }) => keyword === '' || notices.length > 0 || !['授業', 'フラグつき', '全表示'].includes(name));
}

const shownIn = (session: FakeUnipaSession, tab: { name: string; notices: FakeNotice[] }): FakeNotice[] =>
  memoryOf(session).expanded?.includes(tab.name) ? tab.notices : tab.notices.slice(0, PAGE);

const checkbox = (id: string, icon: string, label: string, write: string): string =>
  `<div id="${id}" class="ui-selectbooleanbutton ui-button ui-state-active btnRead"><div class="ui-helper-hidden-accessible"><input id="${id}_input" name="${id}_input" type="checkbox" aria-label="${label}" checked="checked" onchange="PrimeFaces.ab({s:&quot;${id}&quot;,e:&quot;change&quot;,f:&quot;funcForm&quot;,p:&quot;${id}&quot;,u:&quot;${write}&quot;,rv:true});"></div><span class="ui-icon ${icon}"></span><span class="ui-button-text ui-c">${label}</span></div>`;

function rowHtml(notice: FakeNotice, id: string): string {
  const link = `${id}:j_id_8q`;
  return `<div class="alignRight"><dl id="keiji" class="floatLeft alignLeft textOf dispBlock keiji">
<i class="fa fa-fw fa-exclamation-circle iconColorAttention iconSizeLM ${notice.important ? '' : 'hiddenStyle'}"></i>
<i class="fa fa-fw fa-lightbulb-o iconColorNew iconSizeLM ${notice.new ? '' : 'hiddenStyle'}"></i>
<a id="${link}" href="#" class="ui-commandlink ui-widget ${notice.unread ? 'fontBold' : ''}" onclick="PrimeFaces.ab({s:&quot;${link}&quot;,f:&quot;funcForm&quot;,p:&quot;${link}&quot;,rv:true});return false;">${escape(notice.name)}</a><script>widget("${link}");</script>
[${escape(notice.sender)}] ${notice.date}</dl><span class="inlineBlock">
${checkbox(`${id}:j_id_97`, 'ui-icon-flag', notice.flagged ? 'フラグをはずす' : 'フラグをつける', 'funcForm')}
${checkbox(`${id}:j_id_98`, 'ui-icon-check', notice.unread ? '既読にする' : '未読にする', 'funcForm')}</span></div>`;
}

const showAllButton = (id: string, hidden = false): string =>
  `<button id="${id}" name="${id}" class="ui-button leftBtnMargin${hidden ? ' dispNone' : ''}" onclick="PrimeFaces.ab({s:&quot;${id}&quot;,f:&quot;funcForm&quot;});return false;" type="submit"><span class="ui-button-text ui-c">すべて表示する</span></button>`;

function groupsHtml(session: FakeUnipaSession, notices: readonly FakeNotice[]): string {
  const id = `${TABS}:0:j_id_4i`;
  const groups = GROUP_LIST.map(({ name, test }, index) => {
    const all = notices.filter(test);
    const shown = memoryOf(session).expanded?.includes(name) ? all : all.slice(0, GROUP_PAGE);
    const list = shown.map((notice, row) => rowHtml(notice, `${id}:${index}:j_id_65:${row}`)).join('');
    const footer = all.length === 0 ? '<span class="alignLeft">お知らせはありません。</span>' : `<div class="alignRight keijiKensu">全${all.length}件${showAllButton(`${id}:${index}:j_id_7d`, all.length <= GROUP_PAGE)}</div>`;
    return `<div id="${id}:${index}:j_id_4j_header" class="ui-accordion-header" role="tab"><table class="tabWidth"><tbody><tr><td class="tabTitle">${name}</td><td class="tabTitleSetumei"></td><td class="tabTitleKensu"></td></tr></tbody></table></div>
<div id="${id}:${index}:j_id_4j" class="ui-accordion-content" role="tabpanel">${list}${footer}</div>`;
  });
  return `<div id="${id}" class="ui-accordion" role="tablist">${groups.join('')}</div>`;
}

function tabsHtml(session: FakeUnipaSession, state: FakeUnipaState): string {
  const { active = 0, buttonsGone = false } = memoryOf(session);
  const tabs = visibleTabs(session, state);
  const panels = tabs.map((tab, index) => {
    if (tab.name === 'グループ') return `<div id="${TABS}:0:j_id_47" class="ui-tabs-panel" data-index="0">${groupsHtml(session, tab.notices)}</div>`;
    const shown = shownIn(session, tab);
    const button = `${TABS}:${index}:j_id_9k`;
    const list = shown.map((notice, row) => rowHtml(notice, `${TABS}:${index}:j_id_8k:${row}`)).join('');
    const showAll =
      buttonsGone || tab.notices.length <= PAGE
        ? ''
        : `<button id="${button}" name="${button}" class="ui-button leftBtnMargin" onclick="PrimeFaces.ab({s:&quot;${button}&quot;,f:&quot;funcForm&quot;,u:&quot;funcForm&quot;});return false;" type="submit"><span class="ui-button-text ui-c">すべて表示する</span></button>`;
    const footer = tab.notices.length === 0 ? '出力対象のデータが存在しません。' : `<div class="alignRight keijiKensu">全${tab.notices.length}件 ${showAll}</div>`;
    return `<div id="${TABS}:${index}:j_id_47" class="ui-tabs-panel" data-index="${index}">${list}${footer}</div>`;
  });
  const labels = tabs.map(({ name }, index) => `<li class="ui-tabs-header" data-index="${index}"><a href="#${TABS}:${index}:j_id_47">${name}</a></li>`);
  return `<div id="${TABS}" class="ui-tabs"><ul class="ui-tabs-nav">${labels.join('')}</ul><div class="ui-tabs-panels">${panels.join('')}</div>
<input id="${TABS}_activeIndex" name="${TABS}_activeIndex" type="hidden" value="${active}"></div>`;
}

function formHtml(session: FakeUnipaSession, state: FakeUnipaState): string {
  return `<div class="searchArea"><input id="funcForm:keyword" name="funcForm:keyword" type="text" value="${escape(memoryOf(session).keyword ?? '')}">
<input id="funcForm:jugyoKamoku" name="funcForm:jugyoKamoku" type="text" value="">
<button id="funcForm:search" name="funcForm:search" class="ui-button btnSearch" onclick="PrimeFaces.ab({s:&quot;funcForm:search&quot;,f:&quot;funcForm&quot;,u:&quot;funcForm&quot;});return false;" type="submit"><span class="ui-button-text ui-c">検索</span></button></div>
${tabsHtml(session, state)}<input type="hidden" name="funcForm_SUBMIT" value="1">`;
}

const ajaxButton = (id: string, form: string, text: string): string =>
  `<button id="${id}" name="${id}" class="ui-button" onclick="PrimeFaces.ab({s:&quot;${id}&quot;,f:&quot;${form}&quot;,p:&quot;${id}&quot;});return false;" type="submit"><span class="ui-button-text ui-c">${text}</span></button>`;

function noticeHtml(notice: FakeNotice): string {
  const row = (heading: string, value: string) =>
    `<tr class="ui-widget-content"><td class="ui-panelgrid-cell ui-widget-header"><label><span class="ui-outputlabel-label">${heading}</span></label></td><td class="ui-panelgrid-cell">${value}</td></tr>`;
  const rows = [
    row('差出人', escape(notice.sender)),
    row('カテゴリ', escape(notice.category)),
    row('件名', escape(notice.name)),
    row('本文', `<div class="fr-box fr-view">${notice.body}</div>`),
    row('掲示期間', `<span>${notice.date}(月) 00:00</span><span class="fromto">～</span><span>2026/12/31(木) 23:59</span>`),
    ...(notice.extra ?? []).map(([name, value]) => row(name, value))
  ];
  return `<div id="bsd00702:dialogPanel" class="ui-outputpanel"><form id="bsd00702:ch" name="bsd00702:ch" method="post" action="${PATH}">
${ajaxButton('bsd00702:ch:j_id_9r_1_a', 'bsd00702:ch', '次の掲示情報を表示します。')}
<div id="bsd00702:ch:table"><table class="ui-panelgrid ui-widget singleTable"><tbody>${rows.join('')}</tbody></table></div>
<div class="btnAreaBottom">${notice.files ? ajaxButton('bsd00702:ch:j_id_9r_1_1l', 'bsd00702:ch', '添付資料を確認') : ''}</div></form></div>`;
}

function filesHtml(notice: FakeNotice): string {
  const rows = (notice.files ?? []).map(({ name, size }, index) => {
    const id = `pkx02201:ch:appendList:${index}`;
    return `<div class="tableDownloadRow"><div class="fileListCell downLoadCellFilNm">${escape(name)}<span class="capacityUnitMargin">(</span>${size})</div>
<div class="fileListCell alignRight"><button id="${id}:j_id_9z_1_f" name="${id}:j_id_9z_1_f" class="ui-button noText" onclick="PrimeFaces.ab({s:&quot;${id}:j_id_9z_1_f&quot;,f:&quot;pkx02201:ch&quot;,onco:function(xhr,status,args,data){if (!args.exceptionFlg) { PF('button_0').getJQ().click() };}});return false;" type="submit"><span class="ui-button-text ui-c">ui-button</span></button>
<button id="${id}:j_id_9z_1_g" name="${id}:j_id_9z_1_g" class="ui-button dispNone" onclick="" type="submit"><span class="ui-button-text ui-c">非表示</span></button></div></div>`;
  });
  return `<div id="pkx02201:dialogPanel" class="ui-outputpanel"><form id="pkx02201:ch" name="pkx02201:ch" method="post" action="${PATH}"><div class="fileListArea"><div class="fileList">${rows.join('')}</div></div></form></div>`;
}

function partial(request: FakeUnipaRequest, state: FakeUnipaState): Record<string, string> | undefined {
  const { session, source } = request;
  const memory = memoryOf(session);
  const field = (name: string) => request.fields.find(([candidate]) => candidate === name)?.[1];
  const tabs = visibleTabs(session, state);

  if (source === TABS && field('jakarta.faces.behavior.event') === 'tabChange') {
    memory.active = Number(field(`${TABS}_activeIndex`));
    memory.buttonsGone = false;
    return { [TABS]: tabsHtml(session, state) };
  }
  if (source === 'funcForm:search') {
    memory.keyword = field('funcForm:keyword') ?? '';
    memory.expanded = [];
    return { funcForm: formHtml(session, state) };
  }
  const [, index, showAll, row] = /^funcForm:tabArea:(\d+):(?:(j_id_9k)|j_id_8k:(\d+):j_id_8q)$/.exec(source) ?? [];
  const group = /^funcForm:tabArea:0:j_id_4i:(\d+):j_id_7d$/.exec(source)?.[1];
  if (group !== undefined && (memory.active ?? 0) === 0) {
    memory.expanded = [...(memory.expanded ?? []), GROUP_LIST[Number(group)]!.name];
    return { funcForm: formHtml(session, state) };
  }
  const tab = tabs[Number(index)];
  // 切り替えていないタブの中のボタンは、効かない。
  if (tab && Number(index) === (memory.active ?? 0)) {
    if (showAll !== undefined) {
      memory.expanded = [...(memory.expanded ?? []), tab.name];
      memory.buttonsGone = true;
      return { funcForm: formHtml(session, state) };
    }
    memory.opened = shownIn(session, tab)[Number(row)];
    if (!memory.opened) return undefined;
    memory.opened.unread = false;
    return { 'bsd00702:dialogPanel': noticeHtml(memory.opened) };
  }
  if (source === 'bsd00702:ch:j_id_9r_1_1l' && memory.opened) return { 'pkx02201:dialogPanel': filesHtml(memory.opened) };
  const file = /^pkx02201:ch:appendList:(\d+):j_id_9z_1_f$/.exec(source)?.[1];
  if (file !== undefined) memory.prepared = Number(file);
  return undefined;
}

export const noticeScreen: FakeScreen = {
  menu: '掲示板',
  path: PATH,
  render: (session, state) => ({
    form: formHtml(session, state),
    dialogs: '<div id="bsd00702:dialog" style="display:none"><div id="bsd00702:dialogPanel"></div></div><div id="pkx02201:dialog" style="display:none"><div id="pkx02201:dialogPanel"></div></div>'
  }),
  partial,
  file({ session, fields }) {
    const { opened, prepared } = memoryOf(session);
    const file = prepared === undefined ? undefined : opened?.files?.[prepared];
    // 用意していないファイルのボタンでは、画面が返る。
    if (!file || !fields.some(([name]) => name === `pkx02201:ch:appendList:${prepared}:j_id_9z_1_g`)) return undefined;
    return { name: file.name, type: 'application/octet-stream', data: Buffer.from(file.data) };
  }
};
