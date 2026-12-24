import { fetchScores } from '../webclass/scores.ts';
import { fetchSubmissions } from '../webclass/submissions.ts';
import type { Check } from './run.ts';

export const submissionChecks: readonly Check[] = [
  {
    name: 'マイレポート',
    async run(ctx, state) {
      const rows = [];
      for (const courseId of state.courseIds) rows.push(...(await fetchSubmissions(ctx.info, courseId)));
      const files = rows.reduce((sum, row) => sum + row.files.length, 0);
      return `${state.courseIds.length} 授業、提出物 ${rows.length} 件 (ファイル ${files} 件、記述式 ${rows.filter(row => row.text !== null).length} 件)`;
    }
  },
  {
    name: '成績',
    async run(ctx, state) {
      const scores = [];
      for (const courseId of state.courseIds) scores.push(...(await fetchScores(ctx.info, courseId)).scores);
      return `${state.courseIds.length} 授業、${scores.length} 件 (数の得点 ${scores.filter(score => score.state === 'scored').length} 件)`;
    }
  }
];
