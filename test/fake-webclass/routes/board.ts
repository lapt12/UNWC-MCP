import { fakeId } from '../data.ts';
import type { FakeContent } from '../data.ts';
import { acs, escapeHtml, html } from '../http.ts';
import type { FakeRoute } from '../http.ts';
import { openReadable } from '../opening.ts';
import { findFakeContent } from '../state.ts';
import type { FakeState } from '../state.ts';

export interface FakeThread {
  id: string;
  title: string;
  author: string;
  date: string;
  /** 1 つ目が最初の投稿、残りが返信。HTML。 */
  posts: string[];
  unread: number;
  /** 添付ファイルの名前。 */
  attachment?: string;
}

const thread = (title: string, posts: string[], more: Partial<FakeThread> = {}): FakeThread => ({
  id: fakeId(`スレッド ${title}`),
  title,
  author: 'Anonymous User',
  date: '2026-04-01 09:00:00',
  posts,
  unread: 0,
  ...more
});

export function createBoardState() {
  return {
    /** 教材 ID ごとのスレッド。 */
    threads: new Map<string, FakeThread[]>([
      [
        fakeId('質問の部屋'),
        [
          thread('期限 & 提出の形', ['締切は<b>いつ</b>ですか。', '金曜日です。<br>PDF で出してください。'], { unread: 1, attachment: '第1回 配布資料.pdf' }),
          thread('教科書について', ['架空の教科書は要りますか。'], { author: '架空 花子', date: '2026-04-02 10:30:00' })
        ]
      ]
    ]),
    pageSize: 15
  };
}

/** 掲示板。開く流れは、教材の種類が「掲示板」のときだけ受け持つ。PC 用の画面の名前は未確認。 */
export const boardRoute: FakeRoute = (request, state) => {
  const { method, path, query } = request;
  const content = findFakeContent(state, query.get('set_contents_id'));
  if (content?.kind !== '掲示板') return undefined;
  if (method === 'GET' && path === '/webclass/mbl.php/bbs/') {
    return html(listPage(content, threadsOf(state, content), Number(query.get('page') ?? 1), state.board.pageSize));
  }
  if (method === 'GET' && path === '/webclass/mbl.php/bbs/showThread') {
    const found = threadsOf(state, content).find(({ id }) => id === query.get('thread_id'));
    if (!found) return undefined;
    found.unread = 0;
    return html(threadPage(content, found));
  }
  return openReadable(request, state, content, { frame: 'bbs_frame.php', mobile: '/webclass/mbl.php/bbs/' });
};

const threadsOf = (state: FakeState, content: FakeContent): FakeThread[] => state.board.threads.get(content.id) ?? [];

function listPage(content: FakeContent, threads: FakeThread[], page: number, size: number): string {
  const token = acs();
  const base = `/webclass/mbl.php/bbs/`;
  const id = `set_contents_id=${content.id}`;
  const pages = Math.max(1, Math.ceil(threads.length / size));
  const items = threads.slice((page - 1) * size, page * size).map(
    ({ id: threadId, title, author, date, posts, unread }) => `<li><a href="${base}showThread?${id}&thread_id=${threadId}&acs_=${token}">
<h4>${unread > 0 ? '<font color="red">*</font> ' : ''}${escapeHtml(title)}</h4><p>${author}</p><p>${date}</p>
<p class="ui-li-count">返信: ${posts.length - 1}${unread > 0 ? ` (<font color="red">*</font>${unread})` : ''}</p></a></li>`
  );
  const move = (to: number, disabled: boolean, text: string) =>
    `<li><a href="${base}?${id}&limit=${size}&acs_=${token}&page=${to}" ${disabled ? 'class="ui-disabled"' : ''}>${text}</a></li>`;
  return `<!DOCTYPE html>
<html lang="ja"><head><title>掲示板 - WebClass</title></head><body><div data-role="page">
<div data-role="header" data-position="fixed"><h1>${escapeHtml(content.name)}</h1>
<a href="/webclass/do_contents.php?${id}&acs_=${token}" data-ajax="false">終了</a></div>
<div data-role="content"><a href="${base}newThread?${id}&acs_=${token}" id="new_thread_button" data-role="button">新しい質問/テーマ</a>
<h2>質問/テーマの一覧</h2>
<div id="page_info"><select name="limit" id="limit"><option value="${base}?${id}&limit=${size}" selected>${size}</option></select>
<div>ページ: ${page}/${pages} 質問/テーマ数: ${threads.length}</div></div>
<div id="thread_list"><ul data-role="listview">${items.join('') || '<li><h4>まだ書き込みはありません。</h4></li>'}</ul></div>
<div data-role="footer"><div data-role="navbar"><ul>
${move(1, page === 1, '最初へ')}${move(page - 1, page === 1, '前へ')}${move(page + 1, page === pages, '次へ')}</ul></div></div>
</div></div></body></html>`;
}

/** 実物が無い (未確認)。ほかの画面と同じ枠に、投稿を並べたもの。 */
function threadPage(content: FakeContent, { title, author, date, posts, attachment }: FakeThread): string {
  const token = acs();
  const link =
    attachment === undefined
      ? ''
      : `<a href="/webclass/file_down.php?file=1&amp;file_name=${encodeURIComponent(attachment)}&amp;acs_=${token}">${attachment}</a>`;
  return `<!DOCTYPE html>
<html lang="ja"><head><title>掲示板 - WebClass</title></head><body><div data-role="page">
<div data-role="header"><h1>${escapeHtml(content.name)}</h1></div>
<div data-role="content"><h2>${escapeHtml(title)}</h2>
${posts.map(post => `<div><p>${author}</p><p>${date}</p><div>${post}</div><a data-role="button" href="#">この記事に返信する</a></div>`).join('\n')}
${link}
<form id="postMessage" method="post"><label>本文の欄</label><input name="title" value="Re"><textarea name="message">書きかけ</textarea></form>
</div></div></body></html>`;
}
