import { layoutChanged } from '../errors.ts';
import { fetchMessages, fetchUnreadCounts } from '../webclass/messages.ts';
import type { Check } from './run.ts';

// 本文は開くと既読になるので、試さない。
export const messageChecks: readonly Check[] = [
  {
    name: '未読の数',
    async run(ctx) {
      const { messages, announcements } = await fetchUnreadCounts(ctx.top);
      if (messages === null || announcements === null) throw layoutChanged('未読の数');
      return `メッセージ ${messages} 件、お知らせ ${announcements} 件`;
    }
  },
  {
    name: 'メッセージの一覧',
    async run(ctx) {
      const inbox = await fetchMessages(ctx.top, 'inbox');
      const marked = inbox.messages.filter(message => message.marked).length;
      let text = `受信箱 ${inbox.totalPages} ページ、1 ページ目 ${inbox.messages.length} 件 (印のある行 ${marked} 件)`;
      if (inbox.totalPages > 1) {
        const second = await fetchMessages(ctx.top, 'inbox', 2);
        const known = new Set(inbox.messages.map(message => message.id));
        if (second.totalPages !== inbox.totalPages || second.messages.some(message => known.has(message.id))) throw layoutChanged('2 ページ目の続き');
        text += `、2 ページ目 ${second.messages.length} 件、全部で ${second.total} 件`;
      }
      return `${text}、送信済箱 ${(await fetchMessages(ctx.top, 'outbox')).messages.length} 件`;
    }
  }
];
