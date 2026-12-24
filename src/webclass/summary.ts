import * as z from 'zod';

import { layoutChanged } from '../errors.ts';
import type { WebClassClient } from '../http/client.ts';
import { parseJapanTime } from './contents.ts';

/** 自分の実施の記録。まだ無ければ recordedAt も score も null。 */
export interface OwnRecord {
  /** 教材を開いただけでも付く。提出の証拠にしない。 */
  recordedAt: string | null;
  score: number | null;
}

/** 課題実施状況の API の 1 件。資料、掲示板、ユニットそのものは入らない。 */
export interface SummaryItem {
  contentsId: string;
  name: string;
  isSurvey: boolean;
  start: string | null;
  end: string | null;
  /** ユニットの中の教材。 */
  inUnit: boolean;
  /** 開始にパスワードが要るか。教材の詳細の画面には出ない。項目が無ければ null。 */
  requiresPassword: boolean | null;
  /** null なら、自分は対象でないと思われる。 */
  own: OwnRecord | null;
}

// 使う項目だけを読む。
const responseSchema = z.array(
  z.object({
    contents_id: z.string().regex(/^[0-9a-f]{32}$/),
    contents_name: z.string(),
    group_id: z.string(),
    start_date: z.string().nullable(),
    end_date: z.string().nullable(),
    enquete: z.union([z.boolean(), z.object({})]).optional(),
    unit: z.boolean(),
    exec_password: z.boolean().optional(),
    hidden_score: z.boolean().optional(),
    scores: z.array(z.object({ answer_datetime: z.string().nullable(), max_score: z.number().nullable() })).max(1)
  })
);

export function parseSummary(value: unknown, courseId: string): SummaryItem[] {
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success) throw layoutChanged(`課題実施状況の API の項目 (${parsed.error.issues[0]?.path.join('.') || '全体'})`);
  return parsed.data.map(row => {
    if (row.group_id !== courseId) throw layoutChanged('この授業の課題実施状況 (別の授業のものが返った)');
    const score = row.scores[0];
    return {
      contentsId: row.contents_id,
      name: row.contents_name,
      isSurvey: row.enquete !== undefined && row.enquete !== false,
      start: readTime(row.start_date, 'start_date'),
      end: readTime(row.end_date, 'end_date'),
      inUnit: row.unit,
      requiresPassword: row.exec_password ?? null,
      own: score ? { recordedAt: readTime(score.answer_datetime, 'answer_datetime'), score: row.hidden_score ? null : score.max_score } : null
    };
  });
}

export async function fetchSummary(top: WebClassClient, courseId: string): Promise<SummaryItem[]> {
  const query = new URLSearchParams({ group_id: courseId });
  return parseSummary(await top.getJson(`/webclass/ip_mods.php/plugin/score_summary_table/contents?${query}`), courseId);
}

function readTime(text: string | null, field: string): string | null {
  if (text === null) return null;
  const time = parseJapanTime(text);
  // 「0000-00-00 00:00:00」などを、大昔の期限と読んで「終了」にしない。
  if (time === null || !text.startsWith('2')) throw layoutChanged(`課題実施状況の API の日時 (${field})`);
  return time;
}
