import * as z from 'zod';

import { layoutChanged } from '../errors.ts';
import { visibleText, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { paths, stripToken } from '../http/urls.ts';
import { toJapanIso } from './contents.ts';

export interface TimelineMessage {
  id: string;
  author: string;
  postedAt: string;
  text: string;
  /** 文の中でリンクになっている教材。 */
  links: { contentsId: string; name: string }[];
  attachment: { name: string; url: string } | null;
}

const idSchema = z.union([z.string(), z.number()]).transform(String);

// 項目は、画面の JavaScript (course-learning--contents.js) が読むものに合わせた。本物の投稿をこの形で読めた。教材へのリンクと添付のある投稿は未確認。
const recordSchema = z.object({
  id: idSchema,
  realname: z.string().nullish(),
  // UNIX 秒。画面は数に直して使うので、数字の文字列も受ける。
  datetime: z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number),
  message: z.string().nullish(),
  message_info: z
    .object({
      text: z.string().nullish(),
      contents: z.array(z.object({ id: idSchema.nullish(), type: z.string(), pattern: z.string(), text: z.string().nullish() })).nullish()
    })
    .nullish(),
  attache_download_url: z.string().nullish(),
  attache_name: z.string().nullish()
});

const responseSchema = z.object({ status: z.literal('OK'), totalRecords: z.number(), records: z.array(recordSchema) });

type TimelineRecord = z.output<typeof recordSchema>;

/**
 * 新しい順に返す。pageUrl は、添付の相対 URL の基準。
 * continued は、古い投稿の続きか。totalRecords が全体の数かもしれないので、続きが空でも誤りにしない。
 */
export async function parseTimeline(value: unknown, pageUrl: string, continued = false): Promise<TimelineMessage[]> {
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success) throw layoutChanged(`タイムラインの API の項目 (${parsed.error.issues[0]?.path.join('.') || '全体'})`);
  const { records, totalRecords } = parsed.data;
  if (records.length === 0 && totalRecords > 0 && !continued) throw layoutChanged(`タイムラインの投稿 (${totalRecords} 件あるはず)`);
  if (records.length === 0) return [];
  return withDocument('', pageUrl, document => {
    // 画面は投稿の文を innerHTML で表示する。
    const toText = (html: string) => {
      // 文書につないでおかないと、投稿の中の CSS で隠れた文を見分けられない。
      document.body.innerHTML = /<br\b/i.test(html) ? html : html.replace(/\r\n?|\n/g, '<br>');
      return visibleText(document.body);
    };
    return records.sort((a, b) => b.datetime - a.datetime).map(record => readMessage(record, pageUrl, toText));
  });
}

/** olderThan を渡すと、それより古い投稿を読む。日時は日本時間の ISO 8601。 */
export async function fetchTimeline(info: WebClassClient, baseUrl: string, courseId: string, olderThan?: string): Promise<TimelineMessage[]> {
  // head と older_than の使い分けは、画面の JavaScript に合わせた (最初だけ head=1)。older_than で続きを読む動きは未確認。
  const query = new URLSearchParams({ head: olderThan === undefined ? '1' : '0', filter: 'false' });
  if (olderThan !== undefined) query.set('older_than', toJapanIso(new Date(olderThan)).slice(0, 19).replace('T', ' '));
  const value = await info.getJson(`${paths.course(courseId)}api/timeline/messages?${query}`);
  return parseTimeline(value, new URL(paths.course(courseId), baseUrl).href, olderThan !== undefined);
}

function readMessage(record: TimelineRecord, pageUrl: string, toText: (html: string) => string): TimelineMessage {
  const contents = record.message_info?.contents ?? [];
  const text = contents.length === 0 ? (record.message_info?.text ?? record.message) : expandLinks(record.message ?? '', contents);
  const attachment = record.attache_download_url ? URL.parse(record.attache_download_url, pageUrl) : null;
  if (text == null || (record.attache_download_url && !attachment)) throw layoutChanged('タイムラインの投稿の文と添付');
  return {
    id: record.id,
    author: record.realname ?? '',
    postedAt: toJapanIso(new Date(record.datetime * 1000)),
    text: toText(text),
    links: contents.flatMap(({ id, type, text: name }) =>
      type === 'string' || type === 'deleted' || id == null ? [] : [{ contentsId: id, name: toText(name ?? '') }]
    ),
    attachment: attachment && { name: record.attache_name ?? '', url: stripToken(attachment.href) }
  };
}

/** 文の中の印 (pattern) を、画面と同じように前から順に、教材名などの文字へ置き換える。 */
function expandLinks(message: string, contents: { type: string; pattern: string; text?: string | null | undefined }[]): string {
  let expanded = '';
  let position = 0;
  for (const { type, pattern, text } of contents) {
    const found = message.indexOf(pattern, position);
    if (found < 0) continue;
    expanded += message.slice(position, found) + (type === 'deleted' ? '[削除された教材]' : (text ?? pattern));
    position = found + pattern.length;
  }
  return expanded + message.slice(position);
}
