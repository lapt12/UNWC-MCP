import { UnwcError } from '../errors.ts';
import { allContents, contentState, isMaterialKind } from '../webclass/contents.ts';
import { fetchTopPage } from '../webclass/courses.ts';
import { fetchAttemptResults, fetchContentDetail } from '../webclass/detail.ts';
import type { Check } from './run.ts';

export const readChecks: readonly Check[] = [
  {
    name: '授業の一覧',
    async run(ctx, state) {
      const page = await fetchTopPage(ctx.top);
      state.courseIds = page.timetable.map(course => course.id);
      return `時間割 ${page.timetable.length} 件、その他 ${page.others.length} 件`;
    }
  },
  {
    name: '教材の一覧',
    async run(ctx, state) {
      let total = 0;
      let open = 0;
      for (const courseId of state.courseIds) {
        const contents = allContents(await ctx.coursePages.get(courseId));
        total += contents.length;
        open += contents.filter(content => contentState(content) === 'open').length;
      }
      return `${state.courseIds.length} 授業、教材 ${total} 件 (今開けるもの ${open} 件)`;
    }
  },
  {
    name: '教材の詳細',
    async run(ctx, state) {
      for (const courseId of state.courseIds) {
        const content = allContents(await ctx.coursePages.get(courseId)).find(candidate => !isMaterialKind(candidate.kind));
        if (!content) continue;
        const detail = await fetchContentDetail(ctx.info, courseId, content.id);
        const history = detail.hasResults
          ? await fetchAttemptResults(ctx.info, courseId, content.id).then(
              results => `回答の履歴 ${results.length} 件`,
              (error: unknown) => {
                if (error instanceof UnwcError && error.code === 'NOT_AVAILABLE') return '回答の履歴は見せない教材';
                throw error;
              }
            )
          : '回答の履歴の無い教材';
        return `条件 ${detail.conditions.length} 件、開始${detail.startable ? 'できる' : 'できない'}、${history}`;
      }
      return '課題が 1 件も無いので、試していない';
    }
  }
];
