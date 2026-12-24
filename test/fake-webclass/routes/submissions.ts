import { COURSE_ID, fakeId } from '../data.ts';
import { acs, escapeHtml, html } from '../http.ts';
import type { FakeRoute } from '../http.ts';
import { findCourse } from '../state.ts';

export interface FakeSubmission {
  courseId: string;
  contentsId: string;
  title: string;
  questionNo: number;
  /** 提出したファイルの名前。 */
  files?: string[];
  /** 記述式の本文。 */
  text?: string;
  reviewed?: string[];
  comment?: string;
  /** `2026-04-01 09:00:00` の形。 */
  submittedAt: string;
  /** 「成績」と「得点/配点」の列。省くと未採点。 */
  mark?: string;
  score?: string;
}

export interface FakeScore {
  courseId: string;
  contentsId: string;
  title: string;
  folder: string;
  score: string;
  average: string;
}

/** 提出の試験は submitted に足すと、マイレポートに出る。 */
export function createSubmissionState(): { submitted: FakeSubmission[]; scores: FakeScore[] } {
  const work = (title: string, more: Omit<FakeSubmission, 'courseId' | 'contentsId' | 'title'>) => ({
    courseId: COURSE_ID,
    contentsId: fakeId(title),
    title,
    ...more
  });
  const score = (folder: string, title: string, value: string, average: string) => ({
    courseId: COURSE_ID,
    contentsId: fakeId(title),
    title,
    folder,
    score: value,
    average
  });
  return {
    submitted: [
      work('第0回 レポート', {
        questionNo: 1,
        files: ['架空の提出物.pdf'],
        reviewed: ['架空の提出物_添削.pdf'],
        comment: '図に番号を付けること。\n  例: 図 1',
        submittedAt: '2026-04-01 09:00:00',
        mark: '○',
        score: '34/56'
      }),
      work('授業アンケート', { questionNo: 2, text: '1 行目 & <b>\n  2 行目', submittedAt: '2026-04-02 10:00:05', mark: '-', score: '-' }),
      work('授業アンケート', { questionNo: 1, text: '架空の感想。', comment: '読みました。', submittedAt: '2026-04-02 10:00:00' })
    ],
    scores: [
      score('課題', '第0回 レポート', '34', '10.5'),
      score('課題', '第1回 レポート', '未', '0.0'),
      score('練習 & 試験', '用語の確認 & 練習', '*[0]', '30.0'),
      score('練習 & 試験', '回数を使い切った自習', '0', '4.5'),
      score('練習 & 試験', '授業アンケート', '-', '0.0')
    ]
  };
}

/** マイレポートと成績。 */
export const submissionRoute: FakeRoute = ({ method, path }, state) => {
  const [, courseId, menu] = /^\/webclass\/course\.php\/([^/]+)\/(my-reports|scores)$/.exec(path) ?? [];
  if (method !== 'GET' || courseId === undefined || !findCourse(state, courseId)) return undefined;
  const base = `/webclass/course.php/${courseId}`;
  const { submitted, scores } = state.submissions;
  return html(
    menu === 'my-reports'
      ? reportsPage(submitted.filter(row => row.courseId === courseId), base)
      : scoresPage(scores.filter(row => row.courseId === courseId), base)
  );
};

/** ダウンロードの URL の file= の値。形は架空。道具の結果に出てはいけない。 */
export const submittedFileId = ({ courseId, contentsId, questionNo, submittedAt }: FakeSubmission, name: string): string =>
  `kakuu-himitsu-${fakeId(`${courseId}/${contentsId}/${questionNo}/${submittedAt}/${name}`)}`;

export function reportsPage(rows: readonly FakeSubmission[], base: string): string {
  const token = acs();
  const sort = (key: string) =>
    ` <a href='${base}/my-reports?${key}_ask=1&amp;acs_=${token}' title='昇順にソート'><span class='sorticon'>&#9650;</span></a><a href='${base}/my-reports?${key}_dsk=1&amp;acs_=${token}' title='降順でソート'><span class='sorticon'>&#9660;</span></a>`;
  const file = (row: FakeSubmission, name: string) =>
    `<a href="${base}/my-reports/download?filename=${encodeURIComponent(name)}&amp;file=${submittedFileId(row, name)}&amp;acs_=${token}">${escapeHtml(name)}</a>`;
  const cell = (row: FakeSubmission) => {
    const { files = [], text, reviewed = [], comment } = row;
    const divided = reviewed.length > 0 || comment !== undefined;
    return [
      divided && files.length > 0 ? '<h4>レポート</h4>' : '',
      ...files.map(name => file(row, name)),
      text === undefined ? '' : `<div class="text-report-reader">${escapeHtml(text)}</div>`,
      reviewed.length > 0 ? '<h4>添削ファイル</h4>' : '',
      ...reviewed.map(name => `<div>${file(row, name)}</div>`),
      comment === undefined ? '' : `<h4>コメント</h4><div class="text-report-reader comment" >${escapeHtml(comment)}</div>`
    ].join('');
  };
  const body = rows.map(
    row => `<TR ><TD valign='top'><a href='${base}/contents/${row.contentsId}/?acs_=${token}'>${escapeHtml(row.title)}</a></TD><TD valign='top'>${row.questionNo}</TD>
<TD valign='top'>${cell(row)}</TD><TD valign='top' >${row.submittedAt}</TD><TD valign='top'>${row.mark ?? '未'}</TD><TD valign='top'><a href='#'>${row.score ?? '未/10'}</a></TD></TR>`
  );
  return `<!doctype html><html lang="ja"><head><title>マイレポート - WebClass</title></head><body><main id="js-main"><div class="container">
<h3 class="page-header">マイレポート</h3><div class="table-responsive">${
    rows.length === 0
      ? '<div class="alert alert-info">提出したレポートはありません</div>'
      : `<table class='table table-striped'><thead><TR ><TD>課題名${sort('task_name')}</TD><TD>Q.No${sort('question_order')}</TD>
<TD>レポート${sort('file_name')} 添削ファイル${sort('ret_file_name')} コメント${sort('comments')}</TD><TD nowrap>提出日${sort('file_date')}</TD><TD>成績${sort('result')}</TD><TD>得点/配点${sort('score')}</TD></TR></thead>
<tbody>${body.join('')}</tbody></table>`
  }</div></div></main></body></html>`;
}

export function scoresPage(rows: readonly FakeScore[], base: string): string {
  const token = acs();
  const folders = [...new Set(rows.map(row => row.folder))].map(folder => {
    const items = rows.filter(row => row.folder === folder);
    const lines = items.map(row => {
      const link = `${base}/contents/${row.contentsId}`;
      return `<tr><th class="contents-title"><a href="${link}/?acs_=${token}">${escapeHtml(row.title)}</a></th>
<td>${row.score === '未' ? '未' : `<a href="${link}/results">${row.score}</a>`}</td><td>${row.average}</td></tr>`;
    });
    const total = (values: string[]) => values.reduce((sum, value) => sum + (Number(value) || 0), 0);
    return `<tr class="unittitle info"><th class="bg-info" colspan="3">${escapeHtml(folder)}</th></tr>${lines.join('')}
<tr class="foot"><th>${escapeHtml(folder)} 合計</th><td>${total(items.map(row => row.score))}</td><td>${total(items.map(row => row.average)).toFixed(1)}</td></tr>`;
  });
  return `<!doctype html><html lang="ja"><head><title>集計 - WebClass</title></head><body><main id="js-main"><div class="container">
<h3 class="page-header">集計</h3>
<h3 class="page-header">最大得点 (期間 2026/09/01 - 2026/12/24)</h3><div class="table-responsive">
<table id="PersonalScoreSheet" class="table table-striped table-bordered"><thead><tr class="bg-primary"><th>教材</th><th>得点</th><th>コース平均</th></tr></thead>
<tbody>${folders.join('')}</tbody></table></div>
<p class="hint">&curren; 未採点のレポートや記述式回答も 0 点として計算されます。なお、 '* [0]' は未採点の可能性があります。</p>
</div></main></body></html>`;
}
