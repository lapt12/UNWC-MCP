import { UnwcError } from '../errors.ts';
import { blockText, requireElement, withDocument } from '../html/dom.ts';
import { collectForm } from '../html/form.ts';
import type { FormSubmission } from '../html/form.ts';
import type { WebClassClient } from '../http/client.ts';
import type { UploadFile } from './attachments.ts';
import { parseMessageTable } from './messages.ts';

export interface OutgoingMessage {
  courseId: string;
  to: readonly string[];
  subject: string;
  message: string;
  attachment?: UploadFile;
}

export interface SentMessage {
  id: string;
  /** 画面の表記のまま。ユーザ ID でなく氏名が出る。 */
  to: string;
  subject: string;
  date: string | null;
}

const COMPOSE = '/webclass/msg_editor.php?msgappmode=editmsg';
const OUTBOX = '/webclass/msg_editor.php?msgappmode=outbox';

/** 作成のフォームの項目と、開いたときの値。null は、毎回変わる空でない値。 */
const FORM_FIELDS: Readonly<Record<string, string | null>> = {
  editmsgdata: null,
  datacheck_hash: null,
  command: '',
  MAIL_SEND: '',
  clr_attach: '',
  to: '',
  subject: '',
  msgtype: 'normal',
  attachment: '',
  message: '',
  withmail: 'true'
};

type Field = HTMLInputElement | HTMLTextAreaElement;

/** 作成のフォームに書き込んで、送る項目を集める。知っている形と少しでも違えば、送らないように止める。 */
export function fillComposeForm(html: string, url: string, message: OutgoingMessage): Promise<FormSubmission> {
  return withDocument(html, url, document => {
    const form = requireElement(document, 'form[name="condition"]', 'メッセージの作成のフォーム') as HTMLFormElement;
    const fields = new Map<string, Field>();
    for (const element of form.querySelectorAll<Field>('[name]')) {
      const name = element.getAttribute('name') ?? '';
      const initial = FORM_FIELDS[name];
      if (initial === undefined || fields.has(name)) throw unknownForm(`知らない項目 (${name})`);
      if (initial === null ? element.value === '' : element.value !== initial) throw unknownForm(`初めから入っている値 (${name})`);
      fields.set(name, element);
    }
    const missing = Object.keys(FORM_FIELDS).filter(name => !fields.has(name));
    if (missing.length > 0) throw unknownForm(`足りない項目 (${missing.join('、')})`);
    const field = (name: string) => fields.get(name)!;
    const attachment = field('attachment');
    if (attachment.type !== 'file') throw unknownForm('添付の欄の種類');
    assertCourse(field('editmsgdata').value, message.courseId);

    field('to').value = message.to.join(',');
    field('subject').value = message.subject;
    field('message').value = message.message;
    // 画面の JavaScript の checkMsg() と同じ。
    field('command').value = 'send';
    field('MAIL_SEND').value = '送信';
    const submission = collectForm(form, message.attachment && { files: new Map([[attachment, message.attachment.file]]) });
    const target = new URL(submission.url);
    if (
      submission.method !== 'post' ||
      !(submission.body instanceof FormData) ||
      submission.entries.length !== fields.size ||
      target.pathname !== '/webclass/msg_editor.php' ||
      target.searchParams.get('msgappmode') !== 'editmsg'
    ) {
      throw unknownForm('送り方か送り先');
    }
    return submission;
  });
}

/** editmsgdata は PHP の serialize を base64 にしたもの。途中でログインし直すと授業の外になるので、送る先の授業を確かめる。 */
function assertCourse(editmsgdata: string, courseId: string): void {
  const groupId = /"groupid";s:\d+:"([^"]*)"/.exec(Buffer.from(editmsgdata, 'base64').toString('utf8'))?.[1];
  if (groupId !== courseId) throw unknownForm('送る元の授業');
}

function unknownForm(what: string): UnwcError {
  return new UnwcError('UNSUPPORTED_PAGE', `メッセージの作成のフォームが知っている形と違うので、送らずに止めた: ${what}`, 'ブラウザーで送る。');
}

/** 送信済箱の 1 ページ目 (新しい順) を読む。授業に入った後は、その授業の分だけが出る。 */
export async function parseOutbox(html: string, url: string): Promise<SentMessage[]> {
  const { messages } = await parseMessageTable(html, url, 'outbox');
  return messages.map(({ id, to, subject, date }) => ({ id, to: to ?? '', subject, date }));
}

export async function fetchOutbox(info: WebClassClient): Promise<SentMessage[]> {
  const page = await info.get(OUTBOX);
  return parseOutbox(page.html, page.url);
}

/** 先に授業に入っておくこと。URL に授業が無いので、client は自動で入らない。 */
export async function prepareMessage(info: WebClassClient, message: OutgoingMessage): Promise<FormSubmission> {
  const page = await info.get(COMPOSE);
  return fillComposeForm(page.html, page.url, message);
}

// 日付は分までで、手元とサーバーの時計もずれる。
const CLOCK_TOLERANCE_MS = 10 * 60_000;

/** 送った後に増えた、同じ件名の行。 */
export function findSent(before: readonly SentMessage[], after: readonly SentMessage[], subject: string, sentAt: number): SentMessage[] {
  const known = new Set(before.map(message => message.id));
  const normalize = (text: string) => text.replace(/\s+/g, '');
  return after.filter(
    message =>
      !known.has(message.id) &&
      normalize(message.subject) === normalize(subject) &&
      // ログインし直すと、ほかの授業で前に送った同じ件名も出る。
      message.date !== null &&
      Date.parse(message.date) >= sentAt - CLOCK_TOLERANCE_MS
  );
}

/** 送信の応答の画面は未確認。成否の判断には使わず、照合できなかったときに文だけを見せる。 */
export function readResponse(html: string, url: string): Promise<string> {
  return withDocument(html, url, document => blockText(document.body).slice(0, 500));
}
