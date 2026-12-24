import { fetchNotices } from '../unipa/notices.ts';
import type { Check } from './run.ts';

export const unipaNoticeChecks: readonly Check[] = [
  {
    name: 'UNIPA の掲示',
    async run(ctx) {
      const { notices, groups } = await fetchNotices(ctx.unipa);
      return `掲示 ${notices.length} 件 (未読 ${notices.filter(notice => notice.unread).length} 件)、種類 ${groups.length}`;
    }
  }
];
