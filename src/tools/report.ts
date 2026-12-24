import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

import {
  assertInTime,
  describeContent,
  fetchContentSubmissions,
  heldNote,
  isEmptyField,
  missingKey,
  overwriteKey,
  readReportFile,
  submitReport
} from '../attempt/report.ts';
import type { ReportFinding, ReportItem } from '../attempt/report.ts';
import { leftNote, otherIdsOf } from '../attempt/state.ts';
import type { ActiveAttempt } from '../attempt/state.ts';
import type { AnswerPage, AttemptScreen } from '../attempt/types.ts';
import type { AppContext } from '../context.ts';
import { UnwcError } from '../errors.ts';
import { oneLine } from '../html/dom.ts';
import { contentState, findContent, isMaterialKind, sameName } from '../webclass/contents.ts';
import type { Content } from '../webclass/contents.ts';
import { fetchContentDetail } from '../webclass/detail.ts';
import type { ContentDetail } from '../webclass/detail.ts';
import type { Submission } from '../webclass/submissions.ts';
import { fetchSummary } from '../webclass/summary.ts';
import { confirmationTokenSchema, contentsIdSchema, courseIdSchema, registerTool } from './support.ts';

const questionNoSchema = z.number().int().min(1).max(999);

/** 教材を開いて分かったこと。次の呼び出しの確認に入れる。McpServer を作り直しても残す。 */
const findingsOf = new WeakMap<AppContext, Map<string, ReportFinding[]>>();

interface Reading {
  courseName: string;
  content: Content;
  otherIds: string[];
  detail: ContentDetail;
  /** 送る前のマイレポートの、この教材の行。 */
  before: Submission[];
}

/** webclass_submit_report */
export function registerReportTools(server: McpServer, ctx: AppContext): void {
  registerTool(
    server,
    ctx,
    'webclass_submit_report',
    {
      title: 'レポートの提出',
      description:
        'レポートのファイルか文章を提出する。取り消せない。利用者が、この課題にこのファイルを出すと決めたときだけ使う。' +
        '先に webclass_get_content_info で条件を読む。設問の文と添付は、webclass_start_attempt で開くと読め、そのまま呼べば開き直さずに続ける。' +
        '利用者の確認を取った後で、教材を開き、送り、終了し、マイレポートで照合する。' +
        '前の提出物があれば上書きになる。誤りが返ったら、送り直す前に、届いたかどうかの説明を読む。',
      input: z.strictObject({
        course_id: courseIdSchema,
        contents_id: contentsIdSchema,
        files: z
          .array(
            z.strictObject({
              path: z.string().min(1).describe('手元のファイルの絶対パス。~/ で始めてもよい'),
              question_no: questionNoSchema.optional().describe('問の番号。ファイルを出す問が 1 つだけなら省ける。推測で決めない')
            })
          )
          .max(10)
          .default([])
          .describe('1 つの問に 1 つ。複数を出すときは、先に zip などで 1 つにまとめる'),
        texts: z
          .array(z.strictObject({ question_no: questionNoSchema, text: z.string().max(20_000) }))
          .max(10)
          .default([])
          .describe('文章で答える問 (記述式) の答え'),
        password: z.string().min(1).optional().describe('教材を開くパスワード。担当教員が知らせたもの'),
        confirmation_token: confirmationTokenSchema
      }),
      output: z.object({
        contents_id: z.string(),
        name: z.string(),
        submitted: z.array(
          z.object({
            question_no: z.number(),
            file_name: z.string().optional(),
            size: z.number().optional(),
            sha256: z.string().optional(),
            text_length: z.number().optional(),
            verified: z.boolean().describe('マイレポートに、新しい提出物として載ったか')
          })
        ),
        verified: z.boolean().describe('全部がマイレポートで確かめられたか。false なら、利用者にブラウザーで確かめてもらう'),
        finish_confirmed: z
          .boolean()
          .describe('終了した画面が出たか。false なら、終わったかは確かめられていないので、送り直さず、利用者にブラウザーで確かめてもらう'),
        my_reports: z
          .array(
            z.object({
              question_no: z.number().nullable(),
              file_names: z.array(z.string()),
              has_text: z.boolean(),
              submitted_at: z.string().nullable()
            })
          )
          .nullable()
          .describe('送った後のマイレポート。null なら読めなかった'),
        notices: z.array(z.string()).describe('終了した画面の文')
      }),
      effect: 'write',
      duringAttempt: true
    },
    async ({ course_id, contents_id, files, texts, password, confirmation_token }, call) => {
      const items = await readItems(files, texts);

      const held = ctx.activeAttempt && heldScreen(ctx, ctx.activeAttempt, course_id, contents_id);
      // 開いたままでも読み直す。利用回数、期限、マイレポートは、前の呼び出しの後に変わる。別のセッションで読むので、開いた教材は切れない。
      const reading = await read(ctx, course_id, contents_id);
      const { content, detail, before } = reading;
      assertSubmittable(content, detail, held !== null);
      const target = { courseId: course_id, contentsId: contents_id, contentsName: content.name, end: content.end };
      const timeNote = held ? assertInTime(target, held.screen, held.screenAt) : undefined;
      // トークンがあれば、1 回目の呼び出しで確かめてある。
      if (!held && password === undefined && confirmation_token === undefined) await assertNoPassword(ctx, course_id, contents_id);

      const remembered = findingsOf.get(ctx) ?? new Map<string, ReportFinding[]>();
      findingsOf.set(ctx, remembered);
      const findings = stillTrue(remembered.get(contents_id) ?? [], items, held?.screen.answer);

      const answer = call.confirm({
        operation: {
          ...target,
          items: items.map(({ questionNo, content: value }) =>
            value.type === 'file' ? [questionNo, value.file.path, value.file.name, value.file.size, value.file.sha256] : [questionNo, value.text]
          ),
          password,
          isOpen: held !== null,
          timeNote,
          before: before.map(({ questionNo, files: old, submittedAt }) => [questionNo, old.map(({ name }) => name), submittedAt]),
          findings
        },
        message: [confirmationText(reading, items, findings, held !== null, timeNote), leftNote(ctx)].filter(Boolean).join('\n'),
        label: '提出する',
        token: confirmation_token
      });
      if (answer) return answer;

      const acknowledged = new Set([
        ...findings.map(({ key }) => key),
        ...items.flatMap(({ questionNo }) => (questionNo !== undefined && replacedBy(before, questionNo).length > 0 ? [overwriteKey(questionNo)] : [])),
        // 問の番号が無いときの確認の文には、この教材の提出物を全部並べてある。
        ...(items.some(({ questionNo }) => questionNo === undefined) ? before.map(row => overwriteKey(row.questionNo ?? 1)) : [])
      ]);
      const outcome = await submitReport(ctx, { ...target, otherIds: reading.otherIds, password, items, before, acknowledged, assertWanted: call.assertWanted });
      if (outcome.type === 'unconfirmed') {
        const known = new Set(outcome.findings.map(({ key }) => key));
        remembered.set(contents_id, [...findings.filter(({ key }) => !known.has(key)), ...outcome.findings]);
        throw new UnwcError(
          'CONFIRMATION_REQUIRED',
          [
            `教材を開いたところ、確認の文に無かったことが分かったので、${outcome.progress === '' ? '何も送らずに' : '残りを送らずに'}止めた。`,
            ...outcome.findings.map(({ text }) => `- ${text}`),
            ...(outcome.progress === '' ? [] : [outcome.progress]),
            heldNote(ctx)
          ].join('\n'),
          '利用者にこの内容を伝える。それでも提出すると利用者が決めたら、confirmation_token を付けずに呼び直す。' +
            'この内容を入れた確認を取り直す。すでに届いたものは引数から外す。'
        );
      }

      remembered.delete(contents_id);
      return {
        data: {
          contents_id,
          name: content.name,
          submitted: outcome.items.map(({ questionNo, content: value, verified }) => ({
            question_no: questionNo,
            ...(value.type === 'file'
              ? { file_name: value.file.name, size: value.file.size, sha256: value.file.sha256 }
              : { text_length: value.text.length }),
            verified
          })),
          verified: outcome.items.every(({ verified }) => verified),
          finish_confirmed: outcome.isFinishProven,
          my_reports:
            outcome.after?.map(row => ({
              question_no: row.questionNo,
              file_names: row.files.map(({ name }) => name),
              has_text: row.text !== null,
              submitted_at: row.submittedAt
            })) ?? null,
          notices: outcome.isFinishProven ? outcome.notices : [UNPROVEN_FINISH, ...outcome.notices]
        }
      };
    }
  );
}

async function read(ctx: AppContext, courseId: string, contentsId: string): Promise<Reading> {
  const course = await ctx.coursePages.get(courseId, { refresh: true });
  const content = findContent(course, contentsId);
  const detail = await fetchContentDetail(ctx.info, courseId, contentsId);
  const before = await fetchContentSubmissions(ctx.info, { courseId, contentsId, contentsName: content.name });
  return { courseName: course.courseName, content, otherIds: otherIdsOf(course, contentsId), detail, before };
}

/** 開いたままの教材に続けて提出するときの、今の画面。受験中のほかの教材には、割り込まない。 */
function heldScreen(ctx: AppContext, active: ActiveAttempt, courseId: string, contentsId: string): { screen: AttemptScreen; screenAt: number } {
  if (active.contentsId !== contentsId) {
    throw new UnwcError(
      'ATTEMPT_ACTIVE',
      `「${active.contentsName}」を受験中なので、提出を始めない。`,
      'webclass_suspend_attempt で中断してから呼ぶ。中断できない教材では、どうするかを利用者に尋ねる。'
    );
  }
  if (active.courseId !== courseId) {
    throw new UnwcError('VALIDATION', `開いたままの「${active.contentsName}」は、course_id の授業の教材でない。何も送っていない。`, `course_id を ${active.courseId} にして呼び直す。`);
  }
  if (!ctx.attempt.loggedIn) throw new UnwcError('SESSION_EXPIRED', `${heldNote(ctx)}\n何も送っていない。`);
  if (active.running?.confirming) {
    throw new UnwcError(
      'ATTEMPT_ACTIVE',
      `「${active.contentsName}」は、終了の前の確認の画面が出ているので、何も送っていない。`,
      '終えるなら webclass_finish_attempt、設問へ戻るなら webclass_get_attempt で画面を読み直してから呼ぶ。'
    );
  }
  const { screen, screenAt, reload } = active.running ?? {};
  if (!screen || screenAt === undefined || reload) {
    throw new UnwcError('ATTEMPT_ACTIVE', `「${active.contentsName}」の今の画面が分からないので、何も送っていない。`, 'webclass_get_attempt で画面を読み直してから呼ぶ。');
  }
  return { screen, screenAt };
}

/** 前に分かったことから、今の引数か画面に合わなくなったものを除く。除きすぎても、submitReport が送る前にもう一度見つける。 */
function stillTrue(findings: readonly ReportFinding[], items: readonly ReportItem[], answer: AnswerPage | undefined): ReportFinding[] {
  const given = items.flatMap(({ questionNo }) => questionNo ?? []);
  const saved = answer?.fields.filter(field => !isEmptyField(field)).map(({ questionNo }) => questionNo) ?? [];
  // 1 ページ 1 問の画面では、問の番号とページの番号が同じ。今のページは、submitReport と同じく、欄の中身だけで決める。
  const answered = answer?.layout === 'single' ? answer.pages.filter(({ page, answered: isDone }) => isDone && page !== answer.page).map(({ page }) => page) : [];
  const filled = new Set([...given, ...saved, ...answered].map(missingKey));
  const replaced = new Set(given.map(overwriteKey));
  // 番号を省いた項目があれば、どの問を上書きするかまだ決まらない。
  const isDecided = given.length === items.length;
  return findings.filter(({ key }) => !filled.has(key) && !(isDecided && key.startsWith('overwrite:') && !replaced.has(key)));
}

async function readItems(
  files: readonly { path: string; question_no?: number | undefined }[],
  texts: readonly { question_no: number; text: string }[]
): Promise<ReportItem[]> {
  if (files.length + texts.length === 0) throw new UnwcError('VALIDATION', 'files か texts に、提出するものを 1 つ以上入れる。');
  if (texts.some(({ text }) => text.trim() === '')) throw new UnwcError('VALIDATION', '空の文章は提出しない。');
  if (files.length > 1 && files.some(({ question_no }) => question_no === undefined)) {
    throw new UnwcError('VALIDATION', 'ファイルが 2 つ以上あるときは、それぞれに question_no を付ける。', '同じ問に複数を出すなら、先に zip などで 1 つにまとめる。');
  }
  const numbers = [...files, ...texts].flatMap(({ question_no }) => question_no ?? []);
  if (new Set(numbers).size !== numbers.length) {
    throw new UnwcError('VALIDATION', '1 つの問に出せるのは 1 つだけである。', '同じ問に複数を出すなら、先に zip などで 1 つにまとめる。');
  }
  const items: ReportItem[] = [];
  for (const { path, question_no } of files) items.push({ questionNo: question_no, content: { type: 'file', file: await readReportFile(path) } });
  return [...items, ...texts.map(({ question_no, text }): ReportItem => ({ questionNo: question_no, content: { type: 'text', text } }))];
}

/** 確認を取った後で「パスワードが要る」と断らないよう、先に調べる。読めなければ、教材を開くときの説明画面で分かる。 */
async function assertNoPassword(ctx: AppContext, courseId: string, contentsId: string): Promise<void> {
  const items = await fetchSummary(ctx.top, courseId).catch((error: unknown) => {
    if (error instanceof UnwcError) return [];
    throw error;
  });
  if (!items.some(item => item.contentsId === contentsId && item.requiresPassword)) return;
  throw new UnwcError('VALIDATION', 'この教材の開始にはパスワードが要る。教材は開いていない。', '担当者が伝えたパスワードを利用者に尋ね、password に渡す。');
}

const isReportKind = (kind: string): boolean => kind.startsWith('レポート');

/** 教材を開く前に分かる理由で断る。もう開いてあれば、回数の上限や期限で新しく開けなくても、続けられる (時間切れは assertInTime で断る)。 */
function assertSubmittable(content: Content, detail: ContentDetail, isOpen: boolean): void {
  if (!sameName(content.name, detail.name)) {
    throw new UnwcError('UNSUPPORTED_PAGE', '教材の詳細に出た名前が、教材一覧と違うので止めた。', 'ブラウザーで教材を確かめる。');
  }
  const kinds = [content.kind, detail.kind];
  const kind = content.kind || detail.kind || '不明';
  if (kinds.some(value => isMaterialKind(value) || value.startsWith('ユニット'))) {
    throw new UnwcError('VALIDATION', `「${content.name}」の種類は「${kind}」で、提出するものではない。`, 'webclass_get_course で contents_id を確かめる。');
  }
  // 自習やアンケートにもレポートの欄は置ける。欄の有無は、開いた後に確かめる。
  const isKnown = kinds.every(value => value === '' || isReportKind(value) || /^(?:自習|アンケート)/.test(value));
  if (!isKnown || kinds.every(value => value === '')) {
    throw new UnwcError(
      'NOT_AVAILABLE',
      `種類が「${kind}」の教材は開かない。試験は本人が受けるものだから。`,
      '利用者がブラウザーで開く。'
    );
  }
  const state = contentState(content);
  if (!isOpen && (state !== 'open' || !detail.startable)) {
    const reason = state === 'upcoming' ? `まだ始まっていない (開始 ${content.start})` : state === 'closed' ? `期限を過ぎている (${content.end})` : '今は開始できない';
    throw new UnwcError('NOT_AVAILABLE', `「${content.name}」は${reason}。`, 'webclass_get_content_info で条件を確かめる。');
  }
}

const replacedBy = (before: readonly Submission[], questionNo: number | undefined): Submission[] =>
  before.filter(row => row.questionNo === null || questionNo === undefined || row.questionNo === questionNo);

const UNPROVEN_FINISH = '終わったことを示す画面が出ないまま、授業のページへ移された。終わったかは確かめられていないので、送り直さず、利用者がブラウザーで確かめる。';

const PREVIEW_LENGTH = 100;

/** 教材名やファイル名は他人が付けたものなので、改行で確認の文を作り変えられないよう 1 行にする。 */
function confirmationText(
  { courseName, content, detail, before }: Reading,
  items: readonly ReportItem[],
  findings: readonly ReportFinding[],
  isOpen: boolean,
  timeNote: string | undefined
): string {
  const kind = content.kind || detail.kind || '不明';
  const old = before.filter(row => items.some(({ questionNo }) => replacedBy([row], questionNo).length > 0));
  const lines = [
    '次の内容を提出する。提出すると取り消せない。',
    `授業: ${oneLine(courseName)}`,
    `教材: ${oneLine(content.name)} (種類: ${oneLine(kind)})`,
    `期限: ${content.end ?? detail.end ?? 'なし'}`,
    ...(timeNote === undefined ? [] : [`締切の食い違い: ${timeNote}`]),
    detail.maxAttempts === null
      ? '実行回数: 制限なし'
      : `実行回数: 上限 ${detail.maxAttempts} 回、これまでの利用 ${content.execCount} 回、残り ${Math.max(0, detail.maxAttempts - content.execCount)} 回`,
    `制限時間: ${detail.timeLimitMinutes === null ? 'なし' : `${detail.timeLimitMinutes} 分`}`,
    '提出するもの:',
    ...items.flatMap(item => describeItem(item)),
    ...(old.length === 0
      ? ['上書き: 前の提出物は、マイレポートに見つからない']
      : ['上書き: 前の提出物が、次のものから置き換わる', ...old.map(row => `- ${describeSubmission(row)}`)]),
    ...(findings.length === 0 ? [] : ['前に教材を開いて分かったこと:', ...findings.map(({ text }) => `- ${oneLine(text)}`)]),
    ...(isReportKind(kind) ? [] : ['この教材はレポートではない。終えると、ほかの問も含めて採点される。']),
    isOpen ? '教材は開いてある。承諾すると、送り、終了するまでを続けて行う。' : '承諾すると、教材を開き (利用回数が 1 回増える)、送り、終了するまでを続けて行う。'
  ];
  return lines.join('\n');
}

function describeItem({ questionNo, content }: ReportItem): string[] {
  const question = questionNo === undefined ? '' : `問 ${questionNo}: `;
  if (content.type === 'file') {
    const { name, size, sha256, path } = content.file;
    return [`- ${question}${name} (${size.toLocaleString('en-US')} バイト、SHA-256 ${sha256.slice(0, 12)})`, `  場所: ${oneLine(path)}`];
  }
  const text = oneLine(content.text);
  return [`- ${question}${describeContent(content)}: ${text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}…` : text}`];
}

function describeSubmission({ questionNo, files, submittedAt }: Submission): string {
  const what = files.length > 0 ? files.map(({ name }) => oneLine(name)).join('、') : '文章';
  return `${questionNo === null ? '' : `問 ${questionNo}: `}${what} (提出日 ${submittedAt ?? '不明'})`;
}
