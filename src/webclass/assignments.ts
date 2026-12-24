import { UnwcError } from '../errors.ts';
import type { WebClassClient } from '../http/client.ts';
import { allContents, contentState, isMaterialKind, sameName } from './contents.ts';
import type { Content, ContentState, CoursePage, CoursePages } from './contents.ts';
import { fetchSubmissions } from './submissions.ts';
import type { Submission } from './submissions.ts';
import { fetchSummary } from './summary.ts';
import type { SummaryItem } from './summary.ts';

/** submitted = マイレポートにある、opened = 実施の記録だけ、none = 記録も無い、unknown = 確かめられない。 */
export type SubmissionStatus = 'submitted' | 'opened' | 'none' | 'unknown';
/** listed = 教材一覧にある、unit_item = ユニットの中、not_listed = API にだけある、unknown = 教材一覧を読めなかった。 */
export type Listing = 'listed' | 'unit_item' | 'not_listed' | 'unknown';

export interface Assignment {
  courseId: string;
  courseName: string | null;
  contentsId: string;
  name: string;
  /** 教材一覧の表記。一覧に無ければ、アンケートのほかは分からないので null。 */
  kind: string | null;
  listing: Listing;
  state: ContentState;
  start: string | null;
  end: string | null;
  status: SubmissionStatus;
  recordedAt: string | null;
  score: number | null;
}

export interface CourseRef {
  id: string;
  /** null なら、参加しているかをまだ確かめていない ID。 */
  name: string | null;
}

export interface AssignmentFilter {
  /** open には、期間の中なのに開けないもの (unavailable) も入れる。 */
  state: 'open' | 'upcoming' | 'closed' | 'all';
  /** 締切が、今日 (日本時間) の 0 時から、今からこの日数の後までにあるもの。 */
  dueWithinDays?: number;
  includeDone: boolean;
}

export type AssignmentSource = 'summary_api' | 'course_page' | 'my_reports';

export interface ReadProblem {
  course: CourseRef;
  source: AssignmentSource;
  error: Error;
}

export interface AssignmentList {
  /** 締切の早い順。締切の無いものは最後。 */
  assignments: Assignment[];
  /** 条件に合うが、済んでいるので外した数。 */
  doneCount: number;
  /** 条件に合うが、教材一覧に無く自分の記録の欄も無いので外した数。ほかの学生だけが対象と思われる。 */
  notAssignedCount: number;
  /** state: open と dueWithinDays で絞ったとき、締切は期間内だが、開始前なので外した数。 */
  upcomingCount: number;
  problems: ReadProblem[];
}

const DAY = 86_400_000;

export interface AssignmentClients {
  top: WebClassClient;
  info: WebClassClient;
  coursePages: CoursePages;
}

/**
 * 要求を減らすため、API を期間で絞り、残った授業だけ教材一覧を、確かめる課題が残った授業だけマイレポートを読む。
 * 一部を読めなくても続ける。どの授業も読めなければ、最初の誤りを投げる。
 */
export async function collectAssignments(
  clients: AssignmentClients,
  courses: readonly CourseRef[],
  filter: AssignmentFilter,
  now = Date.now()
): Promise<AssignmentList> {
  const list: AssignmentList = { assignments: [], doneCount: 0, notAssignedCount: 0, upcomingCount: 0, problems: [] };
  let readable = 0;
  for (const course of courses) if (await collectCourse(clients, course, filter, now, list)) readable++;
  if (courses.length > 0 && readable === 0) throw list.problems[0]!.error;
  const due = (assignment: Assignment) => (assignment.end === null ? Infinity : Date.parse(assignment.end));
  list.assignments.sort((a, b) => (due(a) === due(b) ? 0 : due(a) - due(b)));
  return list;
}

interface Candidate {
  item: SummaryItem | undefined;
  content: Content | undefined;
}

/** 1 つの授業の分を list に足す。API も教材一覧も読めなければ false。 */
async function collectCourse(
  clients: AssignmentClients,
  course: CourseRef,
  filter: AssignmentFilter,
  now: number,
  list: AssignmentList
): Promise<boolean> {
  const attempt = async <T>(source: AssignmentSource, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      const code = error instanceof UnwcError ? error.code : undefined;
      // ログインできなければ、ほかの授業も同じ理由で読めない。
      if (code === 'NO_CREDENTIALS' || code === 'AUTH_FAILED') throw error;
      // 直に指定された ID の授業が無いのを「課題が 0 件」と答えない。
      if (source === 'course_page' && code === 'NOT_FOUND' && course.name === null) throw error;
      list.problems.push({ course, source, error: error as Error });
      return undefined;
    }
  };

  const items = await attempt('summary_api', () => fetchSummary(clients.top, course.id));
  const isLeftOut = (candidate: Candidate) =>
    filter.state === 'open' && filter.dueWithinDays !== undefined && matches(candidate, { ...filter, state: 'upcoming' }, now);
  const matters = (candidate: Candidate) => matches(candidate, filter, now) || isLeftOut(candidate);
  if (items && course.name !== null && !items.some(item => matters({ item, content: undefined }))) return true;
  const page = await attempt('course_page', () => clients.coursePages.get(course.id));
  if (!items && !page) return false;

  const isMine = ({ item, content }: Candidate) => content !== undefined || Boolean(item?.own);
  const merged = merge(items, page);
  list.upcomingCount += merged.filter(candidate => isMine(candidate) && isLeftOut(candidate)).length;
  const candidates = merged.filter(candidate => matches(candidate, filter, now));
  const mine = candidates.filter(isMine);
  list.notAssignedCount += candidates.length - mine.length;

  const submissions = mine.some(candidate => needsSubmissions(candidate, filter))
    ? await attempt('my_reports', () => fetchSubmissions(clients.info, course.id))
    : undefined;
  for (const candidate of mine) {
    const assignment = toAssignment(candidate, course, page, submissions, filter, now);
    if (!filter.includeDone && isDone(assignment, candidate.item)) list.doneCount++;
    else list.assignments.push(assignment);
  }
  return true;
}

function merge(items: SummaryItem[] | undefined, page: CoursePage | undefined): Candidate[] {
  const contents = new Map((page ? allContents(page) : []).map(content => [content.id, content]));
  const merged: Candidate[] = [];
  for (const item of items ?? []) {
    const content = contents.get(item.contentsId);
    contents.delete(item.contentsId);
    if (!content || isAssignmentKind(content.kind)) merged.push({ item, content });
  }
  for (const content of contents.values()) {
    // API は課題をすべて返すので、そこに無い、種類が空の教材は課題でない。API を読めなかったときは落とさない。
    if (isAssignmentKind(content.kind) && (!items || content.kind !== '')) merged.push({ item: undefined, content });
  }
  return merged;
}

function isAssignmentKind(kind: string): boolean {
  return !isMaterialKind(kind) && kind !== 'ユニット';
}

/** 教材一覧は 5 分前のものかもしれないので、期間は API を優先する。 */
function periodOf({ item, content }: Candidate): { start: string | null; end: string | null } {
  return { start: item ? item.start : (content?.start ?? null), end: item ? item.end : (content?.end ?? null) };
}

function stateOf(candidate: Candidate, now: number): ContentState {
  const { start, end } = periodOf(candidate);
  if (candidate.content) return contentState({ ...candidate.content, start, end }, now);
  if (end !== null && Date.parse(end) < now) return 'closed';
  return start !== null && Date.parse(start) > now ? 'upcoming' : 'open';
}

function matches(candidate: Candidate, { state, dueWithinDays }: AssignmentFilter, now: number): boolean {
  const actual = stateOf(candidate, now);
  if (state !== 'all' && actual !== state && !(state === 'open' && actual === 'unavailable')) return false;
  if (dueWithinDays === undefined) return true;
  const { end } = periodOf(candidate);
  return end !== null && Date.parse(end) >= startOfToday(now) && Date.parse(end) <= now + dueWithinDays * DAY;
}

/** 日本時間の 0 時。「今日締切の課題」に、もう締め切られたものも入れるため。 */
function startOfToday(now: number): number {
  const offset = 9 * 3_600_000;
  return Math.floor((now + offset) / DAY) * DAY - offset;
}

function kindOf({ item, content }: Candidate): string | null {
  return content?.kind ?? (item?.isSurvey ? 'アンケート' : null);
}

/**
 * 記録があっても、開いただけのことがある。記録の欄が無い課題にも、実物では提出したものがあった。
 * 自習も、記述やファイルの問があればマイレポートに出る。得点のある自習と試験は、外すだけなら確かめなくてよい。
 */
function needsSubmissions(candidate: Candidate, { includeDone }: AssignmentFilter): boolean {
  const { item } = candidate;
  if (!item || item.own?.recordedAt === null) return false;
  return includeDone || !/^(?:自習|試験)/.test(kindOf(candidate) ?? '') || !((item.own?.score ?? 0) > 0);
}

function statusOf(candidate: Candidate, submissions: Submission[] | undefined, filter: AssignmentFilter): SubmissionStatus {
  const { item } = candidate;
  if (!item) return 'unknown';
  if (needsSubmissions(candidate, filter)) {
    if (!submissions) return 'unknown';
    const isSame = ({ contentsId, title }: Submission) => (contentsId === null ? sameName(title, item.name) : contentsId === item.contentsId);
    if (submissions.some(isSame)) return 'submitted';
    return item.own ? 'opened' : 'none';
  }
  return item.own?.recordedAt === null ? 'none' : 'opened';
}

function toAssignment(
  candidate: Candidate,
  course: CourseRef,
  page: CoursePage | undefined,
  submissions: Submission[] | undefined,
  filter: AssignmentFilter,
  now: number
): Assignment {
  const { item, content } = candidate;
  const missing: Listing = !page ? 'unknown' : item?.inUnit ? 'unit_item' : 'not_listed';
  return {
    courseId: course.id,
    courseName: page?.courseName ?? course.name,
    contentsId: (item?.contentsId ?? content?.id)!,
    name: (item?.name ?? content?.name)!,
    kind: kindOf(candidate),
    listing: content ? 'listed' : missing,
    state: stateOf(candidate, now),
    ...periodOf(candidate),
    status: statusOf(candidate, submissions, filter),
    recordedAt: item?.own?.recordedAt ?? null,
    score: item?.own?.score ?? null
  };
}

/** 開いただけでも 0 点の記録が付くので、0 点は「済み」にしない。レポートは提出を確かめたときだけ。 */
function isDone({ kind, status }: Assignment, item: SummaryItem | undefined): boolean {
  if (status === 'submitted') return true;
  return status === 'opened' && !kind?.startsWith('レポート') && (item?.own?.score ?? 0) > 0;
}
