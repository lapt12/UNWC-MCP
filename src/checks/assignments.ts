import { collectAssignments } from '../webclass/assignments.ts';
import { fetchTimeline } from '../webclass/timeline.ts';
import type { Check } from './run.ts';

export const assignmentChecks: readonly Check[] = [
  {
    name: '課題の一覧',
    async run(ctx, state) {
      const courses = state.courseIds.map(id => ({ id, name: '' }));
      const { assignments, notAssignedCount, problems } = await collectAssignments(ctx, courses, { state: 'all', includeDone: true });
      if (problems[0]) throw problems[0].error;
      const count = (status: string) => assignments.filter(assignment => assignment.status === status).length;
      return (
        `課題 ${assignments.length} 件 (提出済み ${count('submitted')}、記録だけ ${count('opened')}、記録なし ${count('none')}、不明 ${count('unknown')})、` +
        `対象外 ${notAssignedCount} 件`
      );
    }
  },
  {
    name: 'タイムライン',
    async run(ctx, state) {
      // 空の応答では投稿の形を確かめられないので、投稿のある授業に当たるまで続ける。
      for (const [index, courseId] of state.courseIds.entries()) {
        const messages = await fetchTimeline(ctx.info, ctx.config.baseUrl, courseId);
        if (messages.length > 0) return `${index + 1} 授業目で投稿 ${messages.length} 件`;
      }
      return `${state.courseIds.length} 授業とも投稿なし`;
    }
  }
];
