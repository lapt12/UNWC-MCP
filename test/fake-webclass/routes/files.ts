import { acs, escapeHtml, html, pageJump } from '../http.ts';
import type { FakeReply, FakeRoute } from '../http.ts';
import type { FakeState } from '../state.ts';
import { submittedFileId } from './submissions.ts';

export interface FakeFile {
  contentType: string;
  data: Buffer;
}

export function createFileState() {
  return {
    /** 名前で引く、サーバーにあるファイル。 */
    byName: new Map<string, FakeFile>([
      ['第1回 配布資料.pdf', { contentType: 'application/pdf', data: Buffer.from('%PDF-1.7 架空の資料') }],
      ['解答用紙.pdf', { contentType: 'application/pdf', data: Buffer.from('%PDF-1.7 架空の解答用紙') }],
      ['書き方.docx', { contentType: 'application/octet-stream', data: Buffer.from('PK 架空の書き方') }]
    ])
  };
}

/**
 * 添付ファイル (file_down.php、download.php) と、マイレポートのダウンロード。どちらの HTML も実物が無く、形は未確認。
 * 設問の添付を取っても、受験は切れないものとする (未確認)。
 */
export const fileRoute: FakeRoute = (request, state) => {
  const { method, path, query } = request;
  if (method !== 'GET') return undefined;

  if (path === '/webclass/file_down.php') {
    const name = query.get('file_name') ?? '';
    if (!state.files.byName.has(name)) return html('<html><body><p>ファイルが見つかりません。</p></body></html>');
    const href = `/webclass/download.php/${encodeURIComponent(name)}?file=${encodeURIComponent(query.get('file') ?? '')}&acs_=${acs()}`;
    return html(`<html><body><p>ダウンロード</p><a href="${escapeHtml(href)}">${escapeHtml(name)}</a></body></html>`);
  }

  const download = /^\/webclass\/download\.php\/([^/]+)$/.exec(path)?.[1];
  if (download !== undefined) return send(state.files.byName.get(download), download);

  if (/^\/webclass\/course\.php\/[^/]+\/my-reports\/download$/.test(path)) {
    // acs_ が無いときの動きは未確認。開けないほうに合わせる。
    if (!query.get('acs_')) return pageJump();
    const id = query.get('file') ?? '';
    // サーバーの側の名前を返して、それを使わないことを試す。
    return send(submittedFile(state, id, query.get('filename') ?? ''), `${id}.bin`);
  }
  return undefined;
};

function submittedFile(state: FakeState, id: string, name: string): FakeFile | undefined {
  const row = state.submissions.submitted.find(item => submittedFileId(item, name) === id);
  if (!row || ![...(row.files ?? []), ...(row.reviewed ?? [])].includes(name)) return undefined;
  const sent = state.attempt.submissions.find(({ contentsId, questionNo, file }) => contentsId === row.contentsId && questionNo === row.questionNo && file?.fileName === name);
  return { contentType: 'application/octet-stream', data: sent?.file?.data ?? Buffer.from(`架空の提出物: ${name}`) };
}

function send(file: FakeFile | undefined, name?: string): FakeReply | undefined {
  if (!file) return undefined;
  return {
    headers: {
      'content-type': file.contentType,
      ...(name !== undefined && { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` })
    },
    body: file.data
  };
}
