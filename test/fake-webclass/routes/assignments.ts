import { COURSE_ID, fakeId } from '../data.ts';
import type { FakeContent, FakeCourse } from '../data.ts';
import { json } from '../http.ts';
import type { FakeRoute } from '../http.ts';
import { findCourse } from '../state.ts';
import type { FakeState } from '../state.ts';

export interface FakeRecord {
  /** `2026-04-01 09:00:00` の形。教材を開いただけでも付く (実物の癖)。 */
  answeredAt: string;
  score: number;
}

export interface FakeTimelineRecord {
  id: string;
  realname: string;
  /** UNIX 秒。 */
  datetime: number;
  message: string;
  message_info: { text: string; contents: { id: string; type: string; pattern: string; text: string }[] };
  attache_download_url?: string;
  attache_name?: string;
}

export function createAssignmentState() {
  return {
    /** 教材 ID ごとの、自分の実施の記録。 */
    records: new Map<string, FakeRecord>([
      [fakeId('第0回 レポート'), { answeredAt: '2026-04-01 09:00:00', score: 12 }],
      [fakeId('授業アンケート'), { answeredAt: '2026-04-02 10:00:00', score: 0 }],
      [fakeId('用語の確認 & 練習'), { answeredAt: '2026-04-03 10:00:00', score: 80 }],
      [fakeId('回数を使い切った自習'), { answeredAt: '2026-04-04 10:00:00', score: 0 }]
    ]),
    /** 教材一覧に出ない教材。授業 ID ごと。 */
    unlisted: new Map<string, (FakeContent & { inUnit?: boolean; forOthers?: boolean })[]>([
      [
        COURSE_ID,
        [
          { id: fakeId('ユニットの中の確認'), name: 'ユニットの中の確認', kind: '自習', inUnit: true },
          { id: fakeId('ほかの班の課題'), name: 'ほかの班の課題', kind: 'レポート', forOthers: true }
        ]
      ]
    ]),
    timeline: new Map<string, FakeTimelineRecord[]>()
  };
}

const PAGE_SIZE = 20;
const NOT_ASSIGNMENT = ['資料', '掲示板', 'ユニット', ''];

/** 課題実施状況の API と、タイムラインの API。 */
export const assignmentRoute: FakeRoute = ({ method, path, query }, state) => {
  if (method !== 'GET') return undefined;
  if (path === '/webclass/ip_mods.php/plugin/score_summary_table/contents') {
    const course = findCourse(state, query.get('group_id') ?? undefined);
    // 参加していない授業のときの応答は未確認。
    return json(course ? summary(course, state) : []);
  }
  const courseId = /^\/webclass\/course\.php\/([^/]+)\/api\/timeline\/messages$/.exec(path)?.[1];
  if (courseId === undefined) return undefined;
  // 投稿の形は、画面の JavaScript が読むものに合わせる。older_than の動きは未確認。
  const olderThan = query.get('older_than');
  const records = (state.assignments.timeline.get(courseId) ?? [])
    .filter(record => olderThan === null || record.datetime < Date.parse(`${olderThan.replace(' ', 'T')}+09:00`) / 1000)
    .sort((a, b) => b.datetime - a.datetime);
  return json({
    thread_id: fakeId('タイムライン'),
    status: 'OK',
    totalRecords: records.length,
    totalPages: Math.ceil(records.length / PAGE_SIZE),
    requestPage: 1,
    pageSize: PAGE_SIZE,
    records: records.slice(0, PAGE_SIZE)
  });
};

function summary(course: FakeCourse, state: FakeState) {
  const listed = course.folders.flatMap(folder => folder.contents).filter(content => !NOT_ASSIGNMENT.includes(content.kind));
  return [...listed, ...(state.assignments.unlisted.get(course.id) ?? [])].map(content => {
    const record = state.assignments.records.get(content.id);
    const { inUnit = false, forOthers = false } = content as { inUnit?: boolean; forOthers?: boolean };
    const date = (text: string | undefined, seconds: string) => (text === undefined ? null : `${text.replaceAll('/', '-')}:${seconds}`);
    return {
      contents_id: content.id,
      contents_kind: 'Question',
      contents_name: content.name,
      contents_memo: content.description ?? '',
      group_id: course.id,
      time_limit: '0',
      start_date: date(content.start, '00'),
      end_date: date(content.end, '59'),
      exec_password: content.password !== undefined,
      unit: inUnit,
      scores: forOthers
        ? []
        : [
            {
              username: state.username,
              realname: '架空 学生',
              max_score: record?.score ?? null,
              answer_datetime: record?.answeredAt ?? null
            }
          ],
      ...(!forOthers && {
        hidden_score: content.kind === '試験',
        enquete: content.kind === 'アンケート' ? { anonymous: false } : false
      })
    };
  });
}
