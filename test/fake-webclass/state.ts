import { createCourses } from './data.ts';
import type { FakeContent, FakeCourse } from './data.ts';
import type { FakeSession } from './http.ts';
import { createAnnouncementState } from './routes/announcements.ts';
import { createAssignmentState } from './routes/assignments.ts';
import { createAttemptState } from './routes/attempt.ts';
import { createBoardState } from './routes/board.ts';
import { createComposeState } from './routes/compose.ts';
import { createDetailState } from './routes/detail.ts';
import { createFileState } from './routes/files.ts';
import { createMaterialState } from './routes/materials.ts';
import { createMessageState } from './routes/messages.ts';
import { createSubmissionState } from './routes/submissions.ts';

/** 次の要求に起こす不具合。drop は答えずに切る。 */
export interface Fault {
  method?: 'GET' | 'POST';
  path: RegExp;
  effect: 'drop' | number;
  /** 起こす回数。既定は 1。 */
  times?: number;
}

export interface FakeState {
  username: string;
  password: string;
  sessions: Map<string, FakeSession>;
  /** ログインのフォームの token。1 回だけ使える。 */
  loginTokens: Set<string>;
  faults: Fault[];
  courses: FakeCourse[];
  year: string;
  semester: string;
  announcements: ReturnType<typeof createAnnouncementState>;
  assignments: ReturnType<typeof createAssignmentState>;
  attempt: ReturnType<typeof createAttemptState>;
  board: ReturnType<typeof createBoardState>;
  compose: ReturnType<typeof createComposeState>;
  detail: ReturnType<typeof createDetailState>;
  files: ReturnType<typeof createFileState>;
  materials: ReturnType<typeof createMaterialState>;
  messages: ReturnType<typeof createMessageState>;
  submissions: ReturnType<typeof createSubmissionState>;
}

export function createState(): FakeState {
  return {
    username: '99zz999',
    password: 'kakuu-password',
    sessions: new Map(),
    loginTokens: new Set(),
    faults: [],
    courses: createCourses(),
    year: '2026',
    semester: '2',
    announcements: createAnnouncementState(),
    assignments: createAssignmentState(),
    attempt: createAttemptState(),
    board: createBoardState(),
    compose: createComposeState(),
    detail: createDetailState(),
    files: createFileState(),
    materials: createMaterialState(),
    messages: createMessageState(),
    submissions: createSubmissionState()
  };
}

export function findCourse(state: FakeState, courseId: string | undefined): FakeCourse | undefined {
  return state.courses.find(course => course.id === courseId);
}

export function findFakeContent(state: FakeState, contentsId: string | null | undefined): FakeContent | undefined {
  return state.courses.flatMap(course => course.folders.flatMap(folder => folder.contents)).find(content => content.id === contentsId);
}
