import { COURSE_ID, fakeId } from '../data.ts';
import { acs, escapeHtml, html, json } from '../http.ts';
import type { FakeRoute } from '../http.ts';

export interface FakeMessage {
  id: string;
  box: 'inbox' | 'outbox' | 'recyclebox';
  subject: string;
  /** 受信箱では差出人、送信済箱では宛先。 */
  person: string;
  personId: string;
  /** `2026/04/01 09:00` の形。 */
  date: string;
  body: string;
  attachment?: string;
  unread?: boolean;
  courseId?: string;
}

/** 受信箱 34 件 (未読 1 件)、送信済箱 1 件、ゴミ箱 0 件。新しい順。 */
export function createMessageState() {
  const items: FakeMessage[] = [
    {
      id: fakeId('メッセージ 休講'),
      box: 'inbox',
      subject: '休講 & 補講のお知らせ',
      person: '架空　教員',
      personId: '9001',
      date: '2026/06/10 12:30',
      body: '来週は休講です。\n補講の案内: https://example.test/hokou',
      attachment: '補講 案内.pdf',
      unread: true,
      courseId: COURSE_ID
    },
    ...Array.from({ length: 33 }, (_, index) => ({
      id: fakeId(`メッセージ ${index}`),
      box: 'inbox' as const,
      subject: `レポートを受け取りました [架空学概論 / 課題 ${index} / kadai.pdf / 1 KB]`,
      person: '架空　学生 (99zz999)',
      personId: '99zz999',
      date: `2026/05/${String(28 - Math.floor(index / 2)).padStart(2, '0')} 09:00`,
      body: `課題 ${index} のレポートを受け取りました。`,
      ...(index < 3 && { courseId: COURSE_ID })
    })),
    { id: fakeId('メッセージ 質問'), box: 'outbox', subject: '質問', person: '架空　教員', personId: '9001', date: '2026/06/01 10:00', body: '質問です。' }
  ];
  return { items, unreadAnnouncements: 2 };
}

/** メッセージの一覧、本文、未読の数。授業に入ったセッション (session.courseId) では、その授業の分だけになる。 */
export const messageRoute: FakeRoute = ({ method, path, query, session }, state) => {
  const { items, unreadAnnouncements } = state.messages;
  const visible = items.filter(item => session.courseId === undefined || item.courseId === session.courseId);
  if (method === 'POST') {
    if (path === '/webclass/mbl.php/messages/api/count' && query.get('ft[unread]') === '1') {
      const totalRecords = visible.filter(item => item.box === 'inbox' && item.unread).length;
      return json({ searchRequest: { filters: { unread: '1', group_id: session.courseId } }, responseData: { totalRecords } });
    }
    if (path === '/webclass/information.php/api/count' && query.get('UnreadOnly') === '1') return json(unreadAnnouncements);
    return undefined;
  }

  const mode = query.get('msgappmode');
  if (path === '/webclass/msg_editor.php' && (mode === 'inbox' || mode === 'outbox' || mode === 'recyclebox')) {
    return html(tablePage(visible.filter(item => item.box === mode), mode));
  }
  if (path === '/webclass/mbl.php/messages/') {
    const box = query.get('ft[msgbox]') ?? 'inbox';
    return html(mobilePage(visible.filter(item => item.box === box), box, Number(query.get('page') ?? 1)));
  }
  if (path === '/webclass/msg_viewer.php') {
    const item = items.find(({ id }) => id === query.get('uomsgid'));
    if (!item) return html('<html><head><title>メッセージ - WebClass</title></head><body>ERROR</body></html>');
    item.unread = false;
    return html(viewerPage(item));
  }
  return undefined;
};

const BOX_TITLES = { inbox: '受信箱', outbox: '送信済箱', recyclebox: 'ゴミ箱' };
/** 未読の行の実物は未確認。掲示板と同じ赤い「*」とする。 */
const mark = (item: FakeMessage) => (item.unread ? '*' : ' ');

function tablePage(items: FakeMessage[], mode: FakeMessage['box']): string {
  const token = acs();
  const sort = (name: string) =>
    `<a href="javascript:sortMessageListTable('${name}')"><span class="sorticon">&#9650;</span></a><a href="javascript:sortMessageListTable('${name}_desc')"><span class="sorticon">&#9660;</span></a>`;
  const names = mode === 'outbox' ? ['宛先', '件名', '添付ファイル', '日付'] : ['差出人', 'ユーザID', '件名', '添付ファイル', '日付'];
  const shown = items.slice(0, 30);
  const rows = shown.map((item, index) => {
    const cell = (value: string) => `<td nowrap><span class=dimgray>${value}</span></td>`;
    return `<tr class='${index % 2 === 0 ? 'odd' : 'eve'}'>
<td style="text-align: center;"><input type="checkbox" name="id[${index}]" value="${item.id}"></td>
${cell(escapeHtml(item.person))}
${mode === 'outbox' ? '' : cell(item.personId)}
${cell(`<a href='/webclass/msg_viewer.php?uomsgid=${item.id}&amp;acs_=${token}' target='msgeditor'><font color="red"><font size="+1"><b>${mark(item)}</b></font></font>${escapeHtml(item.subject)}</a>`)}
${cell(item.attachment ? escapeHtml(item.attachment) : '&nbsp;')}
<td style='text-align: center; padding: 0;' nowrap><span class=dimgray>${item.date.slice(2)}</span></td>
</tr>`;
  });
  return `<!DOCTYPE html>
<html lang="ja"><head><title>メッセージ - WebClass</title></head><body>
<h1 class="pkgtitle bgc_main">メッセージ</h1>
<div class="navi"><dl><dt class="bgc_main">メッセージ</dt>
${Object.entries(BOX_TITLES).map(([key, title]) => `<dd${key === mode ? ' class="active"' : ''}><a href="/webclass/msg_editor.php?msgappmode=${key}&acs_=${token}">&raquo; ${title}</a></dd>`).join('')}</dl></div>
<div class="content"><div></div><div class="msg"><h3>${BOX_TITLES[mode]}</h3>
<form method="POST" action="/webclass/msg_editor.php?msgappmode=${mode}&acs_=${token}&page=0" name="condition" enctype="multipart/form-data">
<table width="100%"><tr><td><input type="submit" name="COMFIRM_SELECTED" value="削除"><input type="submit" name="UNSET_UNREADFLAG" value="既読にする"></td>
<td nowrap align="right"><input type="hidden" name="pagejumpto" value=""><font size=3>&lt;&lt; &lt;前へ</font> <font size=3><b>1</b>/${Math.max(1, Math.ceil(items.length / 30))}</font>
<a href="javascript:changePage('2')"><font size=3>次へ&gt;</font></a></td></tr></table>
<table id="MsgBox"><tr><td bgcolor="#EEEEEE"><table id="MsgListTable" width="100%"><thead><tr>
<th nowrap class="bgc_main"><span class="size3"><input type="checkbox" name="autochecker" value=""></span></th>
${names.map(name => `<th nowrap class="bgc_main"><span class="size3"><FONT COLOR=#FFFFFF>${name}</font>${sort('x')}</span></th>`).join('')}</tr></thead>
${rows.join('\n')}
</table></td></tr></table>
<input type="hidden" name="msgtable_sortorder" value="date_desc"><input type="hidden" name="num_cboxes" value="${shown.length}">
</form></div></div></body></html>`;
}

/** 旧版の一覧と違い、学生の名前に学籍番号が付かない。 */
function mobilePage(items: FakeMessage[], box: string, page: number): string {
  const pages = Math.max(1, Math.ceil(items.length / 10));
  const pager = `<p>${page} /${pages} ページ （全 ${items.length}件）</p>`;
  const rows = items.slice((page - 1) * 10, page * 10).map(
    item => `<li><a href="/webclass/mbl.php/messages/view?uomsgid=${item.id}" style="padding-top:0; padding-bottom:0">
<p class="ui-li-aside" style="width:auto;">${item.date.slice(5)}</p><h3 style="font-size:18px;"><span style="color:red; font-weight: bold;">${mark(item)}</span>${escapeHtml(item.subject)}</h3>
<p>${escapeHtml(item.body)}</p><p>${escapeHtml(item.person.replace(/ \(.*\)$/, ''))}<span style="padding-left:5px;">${item.courseId ? '(架空学概論)' : ''}</span></p></a></li>`
  );
  return `<!DOCTYPE html>
<html lang="ja"><head><title>メッセージ - WebClass</title></head><body><div data-role="page"><div data-role="content">
${pager}<ul data-role="listview"><li data-role="list-divider">${box === 'inbox' ? '受信' : '送信'}メッセージ一覧</li>${rows.join('')}</ul>${pager}
</div></div></body></html>`;
}

/** 実物は未確認。公開の CSS にある名前 (#MessageData、.messageHead、.MessageBody) だけを頼りにした形。 */
function viewerPage(item: FakeMessage): string {
  const token = acs();
  const body = escapeHtml(item.body)
    .replaceAll('\n', '<br>')
    .replace(/https:\/\/\S+/, url => `<a href="${url}">${url}</a>`);
  const attachment = item.attachment ? `<a href="/webclass/file_down.php?file=${item.id}&amp;acs_=${token}">${escapeHtml(item.attachment)}</a>` : '';
  return `<!DOCTYPE html>
<html lang="ja"><head><title>メッセージ - WebClass</title></head><body><h1 class="pkgtitle bgc_main">メッセージ</h1>
<div class="content"><table id="MessageData"><thead class="messageHead">
<tr><th>件名</th><td>${escapeHtml(item.subject)}</td></tr><tr><th>差出人</th><td>${escapeHtml(item.person)}</td></tr>
<tr><th>日付</th><td>${item.date}</td></tr><tr><th>添付ファイル</th><td>${attachment}</td></tr></thead>
<tbody><tr><td colspan="2" class="MessageBody">${body}</td></tr></tbody></table>
<a href="/webclass/msg_editor.php?msgappmode=reply&acs_=${token}">返事を書く</a></div></body></html>`;
}
