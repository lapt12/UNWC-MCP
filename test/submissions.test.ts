import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { test } from 'node:test';

import { submissionChecks } from '../src/checks/submissions.ts';
import { MAX_RESULT_LENGTH } from '../src/tools/support.ts';
import { parseScores } from '../src/webclass/scores.ts';
import { parseSubmissions, submissionRef } from '../src/webclass/submissions.ts';
import { COURSE_ID, fakeId, OTHER_COURSE_ID } from './fake-webclass/data.ts';
import { html, jsRedirect } from './fake-webclass/http.ts';
import { reportsPage, scoresPage, submittedFileId } from './fake-webclass/routes/submissions.ts';
import { connectClient, createWorld, dataOf, textOfResult } from './helpers.ts';

const BASE = `/webclass/course.php/${COURSE_ID}`;
const URL_BASE = `https://example.test${BASE}`;

/** 3 列目の中身だけを差し替えた 1 行のマイレポート。 */
const pageWith = (work: string, score = '未/10') =>
  reportsPage([{ courseId: COURSE_ID, contentsId: fakeId('x'), title: '課題', questionNo: 1, text: 'BODY', submittedAt: '2026-04-01 09:00:00', score }], BASE)
    .replace('<div class="text-report-reader">BODY</div>', work);
const parse = (page: string) => parseSubmissions(page, `${URL_BASE}/my-reports`);

test('webclass_list_submissions: 提出物、添削、コメントを分けて返す', async t => {
  const { ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const result = await client.callTool({ name: 'webclass_list_submissions', arguments: { course_id: COURSE_ID } });
  const refs = [...textOfResult(result).matchAll(/"ref":"([^"]*)"/g)].map(match => match[1]!);
  assert.ok(refs.length === 2 && refs[0] !== refs[1] && refs.every(ref => new RegExp(`^submission:${COURSE_ID}/[0-9a-f]{16}$`).test(ref)));
  const survey = { contents_id: fakeId('授業アンケート'), name: '授業アンケート', files: [], reviewed_files: [] };
  assert.deepEqual(dataOf(result), {
    course_id: COURSE_ID,
    submissions: [
      {
        contents_id: fakeId('第0回 レポート'),
        name: '第0回 レポート',
        question_no: 1,
        submitted_at: '2026-04-01T09:00:00+09:00',
        files: [{ name: '架空の提出物.pdf', ref: refs[0] }],
        text: null,
        reviewed_files: [{ name: '架空の提出物_添削.pdf', ref: refs[1] }],
        comment: '図に番号を付けること。\n  例: 図 1',
        grade: { state: 'graded', score: 34, max_score: 56, shown: '○ 34/56' }
      },
      {
        ...survey,
        question_no: 2,
        submitted_at: '2026-04-02T10:00:05+09:00',
        text: '1 行目 & <b>\n  2 行目',
        comment: null,
        grade: { state: 'not_shown', score: null, max_score: null, shown: '- -' }
      },
      {
        ...survey,
        question_no: 1,
        submitted_at: '2026-04-02T10:00:00+09:00',
        text: '架空の感想。',
        comment: '読みました。',
        grade: { state: 'ungraded', score: null, max_score: 10, shown: '未 未/10' }
      }
    ],
    next_offset: null,
    total: 3
  });
  assert.doesNotMatch(textOfResult(result), /acs_|himitsu|https?:|download/);
});

interface Listed {
  submissions: { name: string; files: { name: string; ref: string }[]; reviewed_files: { name: string; ref: string }[] }[];
}

test('webclass_download_file: webclass_list_submissions の参照から、提出物と添削を保存する', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const list = async () => dataOf<Listed>(await client.callTool({ name: 'webclass_list_submissions', arguments: { course_id: COURSE_ID } })).submissions;
  const download = (url: string) => client.callTool({ name: 'webclass_download_file', arguments: { url } });
  const { submitted } = fake.state.submissions;
  // 名前が同じファイルが、別の問にもある。
  submitted.push({ ...submitted[0]!, questionNo: 2, reviewed: [] });
  const [first, , , second] = await list();
  const before = first!.files[0]!;
  assert.notEqual(before.ref, second!.files[0]!.ref);

  // 前に行が増えても、同じファイルを指す。
  submitted.unshift({ courseId: COURSE_ID, contentsId: fakeId('後の課題'), title: '後の課題', questionNo: 1, files: [before.name], submittedAt: '2026-05-01 09:00:00' });
  const result = await download(before.ref);
  assert.equal(basename(dataOf<{ path: string }>(result).path), before.name);
  assert.doesNotMatch(textOfResult(result), /himitsu|acs_/);
  const request = fake.requests.at(-1)!;
  assert.match(request.query.get('file')!, new RegExp(`^${submittedFileId(submitted[1]!, before.name)}$`));
  assert.ok(request.query.get('acs_'), '今のリンクを使っていない');
  const reviewed = dataOf<{ path: string }>(await download(first!.reviewed_files[0]!.ref));
  assert.equal(await readFile(reviewed.path, 'utf8'), '架空の提出物: 架空の提出物_添削.pdf');

  // 出し直した後は、名前が同じでも別のファイルなので渡さない。
  submitted[1] = { ...submitted[1]!, submittedAt: '2026-04-03 09:00:00' };
  const sent = fake.requests.length;
  assert.match(textOfResult(await download(before.ref)), /^\[NOT_FOUND\]/);
  assert.ok(fake.requests.slice(sent).every(({ path }) => !path.endsWith('/download')));
  for (const ref of ['submission:', `submission:${COURSE_ID}/1`, `submission:../${'0'.repeat(16)}`]) assert.match(textOfResult(await download(ref)), /^\[VALIDATION\]/, ref);
});

test('webclass_download_file: 受験の画面から出したファイルの中身が、そのまま取れる', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const row = { courseId: COURSE_ID, contentsId: fakeId('第1回 レポート'), questionNo: 1, submittedAt: '2026-04-05 09:00:00' };
  const file = { fileName: '架空 (1).pdf', contentType: 'application/pdf', data: Buffer.from('%PDF-1.7 架空') };
  fake.state.attempt.submissions.push({ ...row, contentsName: '第1回 レポート', file, text: null });
  fake.state.submissions.submitted.push({ ...row, title: '第1回 レポート', files: [file.fileName] });
  const { submissions } = dataOf<Listed>(await client.callTool({ name: 'webclass_list_submissions', arguments: { course_id: COURSE_ID } }));
  const saved = dataOf<{ path: string }>(await client.callTool({ name: 'webclass_download_file', arguments: { url: submissions.at(-1)!.files[0]!.ref } }));
  assert.ok(file.data.equals(await readFile(saved.path)));
});

test('webclass_list_submissions: 0 件の授業では空を返し、開けない授業では止まる', async t => {
  const { ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const list = (course_id: string) => client.callTool({ name: 'webclass_list_submissions', arguments: { course_id } });
  const empty = dataOf(await list(OTHER_COURSE_ID));
  assert.deepEqual([empty['submissions'], empty['total']], [[], 0]);
  assert.match(textOfResult(await list('202699Z9999P0Z0201')), /^\[NOT_FOUND\]/);
});

test('webclass_list_submissions: 長い文は切り、多いときは分けて返す', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  fake.state.submissions.submitted = Array.from({ length: 12 }, (_, index) => ({
    courseId: COURSE_ID,
    contentsId: fakeId('長い'),
    title: '長い',
    questionNo: index + 1,
    text: 'あ'.repeat(index === 0 ? 50_000 : 6_000),
    submittedAt: '2026-04-01 09:00:00'
  }));
  const seen: [number, number, boolean | undefined][] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const result = await client.callTool({ name: 'webclass_list_submissions', arguments: { course_id: COURSE_ID, offset } });
    assert.ok(textOfResult(result).length <= MAX_RESULT_LENGTH);
    const data = dataOf<{ submissions: { question_no: number; text: string; truncated?: boolean }[]; next_offset: number | null }>(result);
    seen.push(...data.submissions.map(row => [row.question_no, row.text.length, row.truncated] as [number, number, boolean | undefined]));
    offset = data.next_offset;
  }
  assert.deepEqual(seen, [[1, 10_000, true], ...Array.from({ length: 11 }, (_, index) => [index + 2, 6_000, undefined])]);

  fake.state.submissions.submitted = fake.state.submissions.submitted.slice(0, 1).map(row => ({ ...row, text: `あ${'😀'.repeat(6_000)}` }));
  const cut = dataOf<{ submissions: { text: string }[] }>(await client.callTool({ name: 'webclass_list_submissions', arguments: { course_id: COURSE_ID } }));
  assert.ok(cut.submissions[0]!.text.isWellFormed(), '2 つ組の途中で切った');
});

test('マイレポート: 本文の中のリンクを、提出したファイルに数えない', async () => {
  const [row] = await parse(
    pageWith(`<div class="text-report-reader">見た: <a href="${BASE}/my-reports/download?filename=a.pdf&amp;file=1">資料</a></div><h4>添削ファイル</h4><div><a href="${BASE}/my-reports/download?filename=b.pdf&amp;file=2&amp;acs_=0">b.pdf</a></div>`)
  );
  assert.deepEqual(row && [row.files, row.text, row.reviewed.map(file => file.name), row.comment], [[], '見た: 資料', ['b.pdf'], null]);
});

test('マイレポート: コメントを、見出しか class のどちらかだけでも本文と分ける', async () => {
  const body = '<div class="text-report-reader">1<br>2</div>';
  for (const comment of ['<h4>コメント</h4><div class="text-report-reader">良い</div>', '<div class="text-report-reader comment">良い</div>']) {
    const [row] = await parse(pageWith(body + comment));
    assert.deepEqual([row?.text, row?.comment], ['1\n2', '良い']);
  }
});

test('マイレポート: ファイル名の続いた空白を残す', async () => {
  const [row] = await parse(pageWith(`<a href="${BASE}/my-reports/download?filename=a++b.pdf&amp;file=1&amp;acs_=0">a  b.pdf</a>`));
  assert.deepEqual(row?.files, [{ name: 'a  b.pdf', downloadUrl: `${URL_BASE}/my-reports/download?filename=a++b.pdf&file=1&acs_=0` }]);
  // acs_ は開くたびに変わるので、参照に入れない。
  const [file] = row!.files;
  assert.equal(submissionRef(COURSE_ID, row!, file!), submissionRef(COURSE_ID, row!, { ...file!, downloadUrl: file!.downloadUrl.replace('acs_=0', 'acs_=1') }));
});

test('マイレポート: 得点の書き方を分け、知らない書き方を採点済みとしない', async () => {
  const grade = async (score: string) => {
    const [row] = await parse(pageWith('<div class="text-report-reader">文</div>', score));
    return [row!.grade!.state, row!.grade!.score, row!.grade!.maxScore];
  };
  assert.deepEqual(await grade('0/10'), ['graded', 0, 10]);
  assert.deepEqual(await grade('未/0'), ['ungraded', null, 0]);
  assert.deepEqual(await grade('確認中'), ['unknown', null, null]);
});

test('マイレポート: 読めない画面を 0 件とせずに止まる', async () => {
  const layoutChanged = { code: 'LAYOUT_CHANGED' };
  const good = pageWith('<div class="text-report-reader">文</div>');
  assert.equal((await parse(good)).length, 1);
  for (const [what, page] of Object.entries({
    表も知らせも無い: '<html><body><h3>マイレポート</h3></body></html>',
    提出日の列が無い: good.replace('<TD nowrap>提出日', '<TD nowrap>日付'),
    行が無い: good.replace(/<tbody>[\s\S]*<\/tbody>/, '<tbody></tbody>'),
    行の列が足りない: good.replace("<TD valign='top'>1</TD>", ''),
    行の得点が無い: good.replace("<TD valign='top'>未</TD>", ''),
    提出日が読めない: good.replace('2026-04-01 09:00:00', '4 月 1 日'),
    知らない見出し: pageWith('<h4>採点の表</h4><div class="text-report-reader">文</div>'),
    知らない中身: pageWith('<p>ファイルは削除されました</p>'),
    囲みの無い文字: pageWith('ファイルは削除されました'),
    添削の文: pageWith('<h4>添削ファイル</h4><div class="text-report-reader">文</div>'),
    コメントのファイル: pageWith(`<h4>コメント</h4><a href="${BASE}/my-reports/download?filename=a.pdf&amp;file=1">a.pdf</a>`)
  })) {
    await assert.rejects(parse(page), layoutChanged, what);
  }
});

test('webclass_get_scores: 未、-、*[0]、0 点を分けて返す', async t => {
  const { ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const data = dataOf<{ scores: Record<string, unknown>[]; totals: unknown[] }>(
    await client.callTool({ name: 'webclass_get_scores', arguments: { course_id: COURSE_ID } })
  );
  const { scores, totals, ...rest } = data;
  assert.deepEqual(rest, { course_id: COURSE_ID, basis: '最大得点', from: '2026-09-01', to: '2026-12-24', next_offset: null, total: 5 });
  assert.deepEqual(scores[0], {
    contents_id: fakeId('第0回 レポート'),
    name: '第0回 レポート',
    folders: ['課題'],
    state: 'scored',
    score: 34,
    shown: '34',
    course_average: 10.5
  });
  assert.deepEqual(
    scores.map(score => [score['name'], ...(score['folders'] as string[]), score['state'], score['score']]),
    [
      ['第0回 レポート', '課題', 'scored', 34],
      ['第1回 レポート', '課題', 'no_record', null],
      ['用語の確認 & 練習', '練習 & 試験', 'maybe_ungraded', 0],
      ['回数を使い切った自習', '練習 & 試験', 'scored', 0],
      ['授業アンケート', '練習 & 試験', 'hidden', null]
    ]
  );
  assert.deepEqual(totals, [
    { folder: '課題', score: 34, course_average: 10.5 },
    { folder: '練習 & 試験', score: 0, course_average: 34.5 }
  ]);
});

test('webclass_get_scores: 2 つの区切りに出る教材を 1 件にまとめる', async () => {
  const row = { courseId: COURSE_ID, contentsId: fakeId('x'), title: '小テスト', folder: 'ユニット', score: '5', average: '3.0' };
  const other = { ...row, contentsId: fakeId('y'), folder: 'テスト/アンケート' };
  const sheet = await parseScores(scoresPage([row, { ...row, folder: 'テスト/アンケート' }, other], BASE), `${URL_BASE}/scores`);
  assert.deepEqual(
    sheet.scores.map(score => [score.contentsId, score.folders, score.score]),
    [
      [fakeId('x'), ['ユニット', 'テスト/アンケート'], 5],
      [fakeId('y'), ['テスト/アンケート'], 5]
    ]
  );
  // 値が食い違うなら、片方を黙って捨てない。
  const differing = await parseScores(scoresPage([row, { ...row, folder: '別', score: '未' }], BASE), `${URL_BASE}/scores`);
  assert.deepEqual(differing.scores.map(score => score.state), ['scored', 'no_record']);
  assert.deepEqual(sheet.totals.map(total => [total.folder, total.score]), [['ユニット', 5], ['テスト/アンケート', 10]]);
});

test('webclass_get_scores: 得点でない表示と、知らない書き方では止まる', async () => {
  const row = { courseId: COURSE_ID, contentsId: fakeId('x'), title: '課題', folder: '単元', score: '5', average: '3.0' };
  const good = scoresPage([row], BASE);
  assert.equal((await parseScores(good, `${URL_BASE}/scores`)).scores.length, 1);
  for (const page of [
    good.replace('最大得点 (', '実施回数 ('),
    good.replace('PersonalScoreSheet', 'Other'),
    good.replace('<th>得点</th>', '<th>回数</th>'),
    good.replace('<td>3.0</td>', '<td>1</td><td>3.0</td>'),
    good.replace('/contents/', '/other/'),
    scoresPage([{ ...row, score: '合' }], BASE)
  ]) {
    await assert.rejects(parseScores(page, `${URL_BASE}/scores`), { code: 'LAYOUT_CHANGED' });
  }
});

test('別の画面が返ったら止まり、実施の画面を開かない', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  fake.routes.unshift(({ path }) => (path.endsWith('/my-reports') ? html('<html><body>メンテナンス中</body></html>') : undefined));
  const result = await client.callTool({ name: 'webclass_list_submissions', arguments: { course_id: COURSE_ID } });
  assert.match(textOfResult(result), /^\[LAYOUT_CHANGED\]/);
  assert.equal(fake.requests.filter(request => /do_contents|\/exec|\/contents\//.test(request.path)).length, 0);
});

test('授業かメニューから別のページへ移されたら、そのページを読まずに止まる', async t => {
  const { fake, ctx } = await createWorld(t);
  const { client } = await connectClient(t, ctx);
  const list = async () => textOfResult(await client.callTool({ name: 'webclass_list_submissions', arguments: { course_id: COURSE_ID } }));
  // 移された先が、たまたま読める形でも、0 件とは答えない。
  fake.routes.unshift(({ path }) => (path === '/webclass/elsewhere' ? html(reportsPage([], BASE)) : undefined));
  fake.routes.unshift(({ path }) => (path === `${BASE}/login` ? jsRedirect('/webclass/elsewhere') : undefined));
  assert.match(await list(), /^\[NOT_FOUND\]/);
  fake.routes.shift();
  fake.routes.unshift(({ path }) => (path.endsWith('/my-reports') ? jsRedirect('/webclass/elsewhere') : undefined));
  assert.match(await list(), /^\[LAYOUT_CHANGED\]/);
});

test('check: 件数だけを返す', async t => {
  const { ctx } = await createWorld(t);
  const state = { courseIds: [COURSE_ID, OTHER_COURSE_ID] };
  assert.deepEqual(await Promise.all(submissionChecks.map(check => check.run(ctx, state))), [
    '2 授業、提出物 3 件 (ファイル 1 件、記述式 2 件)',
    '2 授業、5 件 (数の得点 2 件)'
  ]);
});
