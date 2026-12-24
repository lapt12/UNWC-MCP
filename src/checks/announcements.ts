import { fetchAnnouncements } from '../webclass/announcements.ts';
import { fetchOutbox } from '../webclass/compose.ts';
import type { Check } from './run.ts';

export const announcementChecks: readonly Check[] = [
  {
    name: 'お知らせの一覧',
    async run(ctx) {
      // 本文は既読になりうるので開かない。
      const list = await fetchAnnouncements(ctx.top);
      return `全 ${list.total} 件、${list.pageCount} ページ`;
    }
  },
  {
    name: '送信済箱',
    async run(ctx, state) {
      const courseId = state.courseIds[0];
      if (courseId === undefined) return '授業が 1 件も無いので、試していない';
      await ctx.coursePages.get(courseId, { refresh: true });
      return `1 つの授業で ${(await fetchOutbox(ctx.info)).length} 件`;
    }
  }
];
