import { announcementChecks } from './announcements.ts';
import { assignmentChecks } from './assignments.ts';
import { materialChecks } from './materials.ts';
import { messageChecks } from './messages.ts';
import { readChecks } from './read.ts';
import type { Check } from './run.ts';
import { submissionChecks } from './submissions.ts';
import { unipaNoticeChecks } from './unipa-notices.ts';
import { unipaSyllabusChecks } from './unipa-syllabus.ts';
import { unipaTimetableChecks } from './unipa-timetable.ts';

export const allChecks: readonly Check[] = [
  ...readChecks,
  ...assignmentChecks,
  ...submissionChecks,
  ...messageChecks,
  ...announcementChecks,
  ...materialChecks,
  ...unipaNoticeChecks,
  ...unipaTimetableChecks,
  ...unipaSyllabusChecks
];
