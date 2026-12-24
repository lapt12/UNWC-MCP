import { currentSchoolYear, findSyllabus, searchSyllabus } from '../unipa/syllabus.ts';
import type { Check } from './run.ts';

export const unipaSyllabusChecks: readonly Check[] = [
  {
    name: 'UNIPA のシラバス',
    async run(ctx) {
      return ctx.unipaGuest.run(async screen => {
        const year = currentSchoolYear();
        const { rows, total } = await searchSyllabus(screen, { name: '数学', year, term: 'all' }, 0);
        const [first] = rows;
        if (!first) return '検索 0 件';
        const { sections, plan } = await findSyllabus(screen, first.code, first.name, first.year);
        return `検索 ${total} 件、先頭の詳細 ${sections.length} 項目と ${plan.length} 回`;
      });
    }
  }
];
