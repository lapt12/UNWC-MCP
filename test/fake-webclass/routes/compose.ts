import { randomUUID } from 'node:crypto';

import { fakeId } from '../data.ts';
import { acs, escapeHtml, field, html } from '../http.ts';
import type { FakeReply, FakeRoute, UploadedFile } from '../http.ts';

interface FakeSent {
  id: string;
  courseId: string;
  to: string;
  subject: string;
  /** `26/04/01 09:00` の形。 */
  date: string;
}

export function createComposeState() {
  const outbox: FakeSent[] = [];
  const formHashes = new Set<string>();
  return {
    outbox,
    formHashes,
    /** 届いたメッセージ。 */
    delivered: [] as { courseId: string; to: string; subject: string; message: string; attachment: UploadedFile | undefined }[],
    /** false にすると、受け取っても送信済箱に出さない。 */
    listed: true
  };
}

/** 今の、画面と同じ形の日時 (日本時間)。 */
export const composeDate = (time = Date.now()): string =>
  new Date(time + 9 * 3_600_000).toISOString().slice(2, 16).replaceAll('-', '/').replace('T', ' ');

/** メッセージの作成と送信、送信済箱。授業に入ったセッションだけに答える。 */
export const composeRoute: FakeRoute = (request, { compose }): FakeReply | undefined => {
  const { method, path, query, session } = request;
  const { courseId } = session;
  if (path !== '/webclass/msg_editor.php' || courseId === undefined) return undefined;
  const mode = query.get('msgappmode');
  if (method === 'GET' && mode === 'outbox') return html(outboxPage(compose.outbox.filter(sent => sent.courseId === courseId)));
  if (mode !== 'editmsg') return undefined;
  if (method === 'GET') {
    const hash = randomUUID().replaceAll('-', '');
    compose.formHashes.add(hash);
    return html(composePage(courseId, hash));
  }
  const attachment = request.fields.find(([name]) => name === 'attachment')?.[1];
  const accepted =
    /^multipart\/form-data/.test(request.headers['content-type'] ?? '') &&
    compose.formHashes.delete(field(request, 'datacheck_hash') ?? '') &&
    field(request, 'editmsgdata') === editmsgdata(courseId) &&
    field(request, 'command') === 'send' &&
    field(request, 'MAIL_SEND') === '送信' &&
    field(request, 'clr_attach') === '' &&
    field(request, 'msgtype') === 'normal' &&
    field(request, 'withmail') === 'true' &&
    // 選んでいないファイル欄も、ブラウザーは filename="" を付けて送る。
    typeof attachment === 'object';
  // 送信の応答は未確認。
  if (!accepted) return html('<html><body><p>送信できませんでした。</p></body></html>');
  const message = { courseId, to: field(request, 'to') ?? '', subject: field(request, 'subject') ?? '' };
  const file = attachment.fileName !== '' ? attachment : undefined;
  compose.delivered.push({ ...message, message: field(request, 'message') ?? '', attachment: file });
  if (compose.listed) compose.outbox.unshift({ ...message, id: fakeId(randomUUID()), to: '架空 先生', date: composeDate() });
  return html('<html><body><p>受け付けました。</p></body></html>');
};

const editmsgdata = (courseId: string) =>
  Buffer.from(
    `a:2:{s:7:"msgdata";a:3:{s:7:"subject";s:0:"";s:7:"groupid";s:${courseId.length}:"${courseId}";s:10:"group_name";s:12:"架空学";}s:6:"to_str";s:0:"";}`
  ).toString('base64');

const composePage = (courseId: string, hash: string) => `<!DOCTYPE html>
<html><head><title>メッセージ - WebClass</title></head><body>
<form method='post' action='/webclass/msg_editor.php?msgappmode=editmsg&amp;acs_=${acs()}' name='condition'
 enctype="multipart/form-data" autocomplete="off" >
<input type="hidden" name="editmsgdata" value="${editmsgdata(courseId)}">
<input type="hidden" name="datacheck_hash" value="${hash}">
<div class="actions"><span id="sendButtonWrapper"><button type="button" id="sendButton" onclick="sendCmd('send')">送信</button></span>
<input type="hidden" name="command" value="" /><input type="hidden" name="MAIL_SEND" value="" /><input type="hidden" name="clr_attach" value="" /></div>
<div><table class="header_compose"><tr><th>宛先</th><td><textarea name="to" cols="37" rows="2" wrap="soft"></textarea></td></tr>
<tr><th>件名</th><td><input type="text" name="subject" value=""></td></tr>
<input type="hidden" name="msgtype" value="normal">
<tr><th>添付ファイル</th><td><input type="file" name="attachment"></td></tr></table></div>
<div><textarea name="message" rows="14" cols="45"></textarea><div><input type="hidden" name="withmail" value="true"></div></div>
</form></body></html>`;

function outboxPage(sent: readonly FakeSent[]): string {
  const heading = (text: string) => `<th nowrap><span class="size3"><font color="#FFFFFF">${text}</font><a href="#"><span class="sorticon">▲</span></a><a href="#"><span class="sorticon">▼</span></a></span></th>`;
  const cell = (content: string) => `<td nowrap><span class="dimgray">${content}</span></td>`;
  const rows = sent.map(
    ({ id, to, subject, date }, index) => `<tr class="${index % 2 === 0 ? 'odd' : 'eve'}"><td><input type="checkbox" name="id[${index}]" value="${id}"></td>
${cell(escapeHtml(to))}${cell(`<a href="/webclass/msg_viewer.php?uomsgid=${id}&amp;acs_=${acs()}" target="msgeditor"><font color="red"><font size="+1"><b> </b></font></font>${escapeHtml(subject)}</a>`)}${cell('')}${cell(date)}</tr>`
  );
  return `<!DOCTYPE html><html><head><title>メッセージ - WebClass</title></head><body><h3>送信済箱</h3>
<form method="POST" action="/webclass/msg_editor.php?msgappmode=outbox&amp;acs_=${acs()}&amp;page=0" name="condition" enctype="multipart/form-data">
<table width="100%"><tr><td nowrap align="right"><input type="hidden" name="pagejumpto" value=""><font size=3><b>1</b>/1</font></td></tr></table>
<table id="MsgBox"><tr><td><table id="MsgListTable"><thead><tr><th><input type="checkbox" name="autochecker"></th>
${['宛先', '件名', '添付ファイル', '日付'].map(heading).join('')}</tr></thead>${rows.join('')}</table></td></tr></table>
<input type="hidden" name="num_cboxes" value="${sent.length}">
</form></body></html>`;
}
