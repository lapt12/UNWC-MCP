import { allContents, contentState, CoursePages } from '../webclass/contents.ts';
import type { Check } from './run.ts';

export const materialChecks: readonly Check[] = [
  {
    name: '資料',
    async run(ctx, state) {
      const courseId = state.courseIds[0];
      if (courseId === undefined) return '授業が 1 件も無いので、試していない';
      const contents = allContents(await new CoursePages(ctx.material).get(courseId));
      const open = contents.filter(content => content.kind === '資料' && contentState(content) === 'open');
      return `1 つの授業に入れた。今開ける資料 ${open.length} 件 (開くと利用回数が増えるので、中身は試していない)`;
    }
  }
];
