import { openSchedule, openTimetable } from '../unipa/timetable.ts';
import { toJapanIso } from '../webclass/contents.ts';
import type { Check } from './run.ts';

export const unipaTimetableChecks: readonly Check[] = [
  {
    name: 'UNIPA の時間割',
    run: ctx => ctx.unipa.run(async screen => `${(await openTimetable(screen, {})).length} コマ`)
  },
  {
    name: 'UNIPA の今日の予定',
    run: ctx =>
      ctx.unipa.run(async screen => {
        const { allDay, lessons } = await openSchedule(screen, toJapanIso(new Date()).slice(0, 10));
        return `時間別 ${lessons.length} 件、終日 ${allDay.length} 件`;
      })
  }
];
