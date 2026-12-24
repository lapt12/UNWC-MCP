import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hasNews } from '../src/attempt/finish.ts';
import { checkSaved, openAttempt, readOutcome, sendCommand } from '../src/attempt/flow.ts';
import type { AnswerPage, AttemptOutcome, AttemptScreen } from '../src/attempt/types.ts';
import { UnwcError } from '../src/errors.ts';
import { ATTEMPT_COURSE_ID, fakeId } from './fake-webclass/data.ts';
import type { FakeReply, FakeRequest } from './fake-webclass/http.ts';
import { acs, isOpening, isStart, jumpTo, pageJump, redirect } from './fake-webclass/http.ts';
import { attemptRoute } from './fake-webclass/routes/attempt.ts';
import { createWorld } from './helpers.ts';
import type { World } from './helpers.ts';

const target = (name: string) => ({ courseId: ATTEMPT_COURSE_ID, contentsId: fakeId(name), name });

async function open({ ctx }: World, name: string): Promise<AttemptScreen> {
  const outcome = await openAttempt(ctx, target(name));
  assert.ok(outcome.type === 'screen');
  return outcome.screen;
}

const contentOf = ({ fake }: Pick<World, 'fake'>, name: string) =>
  fake.state.courses.flatMap(({ folders }) => folders.flatMap(({ contents }) => contents)).find(content => content.name === name)!;

/** 教材を開いた数と、「開始」を送った数。 */
const counts = ({ fake }: Pick<World, 'fake'>) => [fake.requests.filter(isOpening).length, fake.requests.filter(isStart).length];

/** 受験のセッションの要求を、授業に入ってから順に並べたもの。 */
function trailOf({ fake }: World): string[] {
  const opening = fake.requests.find(isOpening)!;
  const own = fake.requests.filter(({ session }) => session === opening.session).map(({ method, path }) => `${method} ${path.replace('/webclass/', '')}`);
  return own.slice(own.indexOf(`GET course.php/${ATTEMPT_COURSE_ID}/login`));
}

const ENTER = [`GET course.php/${ATTEMPT_COURSE_ID}/login`, `GET course.php/${ATTEMPT_COURSE_ID}/`];
const READ = ['GET qstn_frame.php', 'GET dqstn_answer.php', 'GET dqstn_button.php', 'GET dqstn_question.php'];

test('openAttempt: 説明画面で止まる教材を、本物と同じ順番の要求で始める', async t => {
  const world = await createWorld(t);
  const { fake, ctx } = world;
  const name = '添付のあるレポート';
  /** beforeSend を呼んだときに、最後に届いていた要求。 */
  const last: (string | undefined)[] = [];
  const outcome = await openAttempt(ctx, target(name), undefined, () => last.push(fake.requests.at(-1)?.path));
  assert.ok(outcome.type === 'screen');
  assert.equal(outcome.screen.answer.contentsId, fakeId(name));
  assert.deepEqual(trailOf(world), [...ENTER, 'GET do_contents.php', 'GET show_frame.php', 'GET show_info.php', 'POST show_info.php', 'GET do_contents.php', ...READ]);
  assert.equal(contentOf(world, name).execCount, 1);

  const opening = fake.requests.find(isOpening)!;
  // 教材一覧のリンクと同じ URL。
  assert.deepEqual(Object.fromEntries(opening.query), { reset_status: '1', set_contents_id: fakeId(name) });
  assert.deepEqual(fake.requests.find(isStart)!.fields, [['next', '開始']]);
  // 名前と条件は別のセッションで読み、受験のセッションでは、狭い画面のための mbl=1 の画面へ移らない。
  const infos = fake.requests.filter(({ method, path }) => method === 'GET' && path.endsWith('/show_info.php'));
  assert.deepEqual(infos.map(({ session, query }) => [session === opening.session, query.get('mbl')]), [[false, '1'], [true, null]]);
  assert.deepEqual(last, ['/webclass/show_info.php', '/webclass/show_info.php']);
  assert.ok(fake.requests.indexOf(infos[0]!) < fake.requests.indexOf(opening));
});

test('openAttempt: 説明も条件も無い教材は、開く GET だけで始まり、「開始」を送らない', async t => {
  const world = await createWorld(t);
  let calls = 0;
  const outcome = await openAttempt(world.ctx, target('全種類の自習'), undefined, () => {
    calls++;
    assert.deepEqual(counts(world), [0, 0]);
  });
  assert.equal(outcome.type, 'screen');
  assert.deepEqual(trailOf(world), [...ENTER, 'GET do_contents.php', ...READ]);
  assert.deepEqual([calls, counts(world), contentOf(world, '全種類の自習').execCount], [1, [1, 0], 1]);
});

test('openAttempt: パスワードの要る教材を、PC 用の説明画面で始める', async t => {
  const world = await createWorld(t);
  const { fake, ctx } = world;
  const outcome = await openAttempt(ctx, target('パスワードの自習'), 'kakuu-pass');
  assert.equal(outcome.type, 'screen');
  const start = fake.requests.find(isStart)!;
  assert.deepEqual(Object.fromEntries(start.fields), { exec_password: 'kakuu-pass', next: '開始' });
  assert.equal(start.query.has('mbl'), false);
  assert.deepEqual(counts(world), [1, 1]);

  // 違えば、説明画面に戻されて止まる。もう 1 回は送らない。
  const wrong = await openAttempt(ctx, target('パスワードの自習'), 'chigau');
  assert.ok(wrong.type === 'stopped');
  assert.deepEqual([counts(world), fake.state.attempt.runs.size, contentOf(world, 'パスワードの自習').execCount], [[2, 2], 1, 1]);
});

test('openAttempt: 名前が違うか、パスワードが無ければ、教材を開かない', async t => {
  const world = await createWorld(t);
  const { fake, ctx } = world;
  await assert.rejects(openAttempt(ctx, { ...target('全種類の自習'), name: '別の名前' }), { code: 'UNSUPPORTED_PAGE' });
  await assert.rejects(openAttempt(ctx, target('パスワードの自習')), { code: 'VALIDATION' });
  assert.deepEqual([counts(world), fake.state.attempt.runs.size], [[0, 0], 0]);
});

test('openAttempt: 「開始」の POST は、失敗しても 1 回しか送らない', async t => {
  const world = await createWorld(t);
  world.fake.state.faults.push({ method: 'POST', path: /show_info/, effect: 500 });
  await assert.rejects(openAttempt(world.ctx, target('時間制限の自習')), { code: 'OPERATION_UNCERTAIN' });
  assert.deepEqual(counts(world), [1, 1]);
});

const answerOpening =
  (reply: (request: FakeRequest) => FakeReply) =>
  ({ routes }: World['fake']) =>
    void routes.unshift(request => (isOpening(request) ? reply(request) : undefined));

/** 開く GET の失敗。started は、始まったおそれがあるか。 */
const OPEN_FAILURES: { what: string; code: string; message?: string; started: boolean; prepare: (fake: World['fake']) => void }[] = [
  { what: '答えずに切れた', code: 'OPERATION_UNCERTAIN', started: true, prepare: ({ state }) => state.faults.push({ path: /do_contents/, effect: 'drop' }) },
  { what: '応答の途中で切れた', code: 'OPERATION_UNCERTAIN', started: true, prepare: ({ state }) => state.attempt.cuts.push({ path: /do_contents/ }) },
  { what: '5xx が返った', code: 'OPERATION_UNCERTAIN', started: true, prepare: ({ state }) => state.faults.push({ path: /do_contents/, effect: 503 }) },
  {
    what: '開いた後にログイン画面へ移された',
    code: 'OPERATION_UNCERTAIN',
    started: true,
    prepare: ({ routes }) => routes.unshift(({ path }) => (path.endsWith('/qstn_frame.php') ? pageJump() : undefined))
  },
  {
    what: '開いた後にログアウトへ移された',
    code: 'OPERATION_UNCERTAIN',
    started: true,
    prepare: ({ routes }) => routes.unshift(({ path }) => (path.endsWith('/qstn_frame.php') ? redirect('/webclass/logout.php') : undefined))
  },
  {
    what: '開いた後に別の教材へ移された',
    code: 'OPERATION_UNCERTAIN',
    started: true,
    prepare: ({ routes }) =>
      routes.unshift(({ path }) => (path.endsWith('/qstn_frame.php') ? jumpTo(`do_contents.php?reset_status=1&set_contents_id=${fakeId('1 回だけの自習')}`) : undefined))
  },
  {
    what: 'ログイン画面へ移された',
    code: 'SESSION_EXPIRED',
    message: '教材を開く途中で、ログイン画面へ移された。受験は始まっていない。',
    started: false,
    prepare: ({ routes }) => routes.unshift(request => (isOpening(request) ? pageJump() : undefined))
  },
  { what: '4xx で断られた', code: 'HTTP_ERROR', started: false, prepare: ({ state }) => state.faults.push({ path: /do_contents/, effect: 403 }) },
  { what: 'ログアウトへ移された', code: 'BLOCKED_URL', started: false, prepare: answerOpening(() => redirect('/webclass/logout.php')) },
  { what: 'WebClass の外へ移された', code: 'OPERATION_UNCERTAIN', started: true, prepare: answerOpening(() => redirect('https://example.com/lti')) },
  { what: '行き先の無い移動が返った', code: 'OPERATION_UNCERTAIN', started: true, prepare: answerOpening(() => ({ status: 302 })) },
  { what: 'ファイルが返った', code: 'OPERATION_UNCERTAIN', started: true, prepare: answerOpening(() => ({ headers: { 'content-type': 'application/pdf' }, body: '%PDF-1.7' })) },
  {
    what: 'acs_ と rnd だけが違う同じ URL へ戻された',
    code: 'OPERATION_UNCERTAIN',
    started: true,
    prepare: answerOpening(({ query }) => jumpTo(`do_contents.php?reset_status=1&set_contents_id=${query.get('set_contents_id')}&rnd=${acs().slice(0, 5)}&acs_=${acs()}`))
  }
];

for (const { what, code, message, started, prepare } of OPEN_FAILURES) {
  test(`openAttempt: 開く GET が、${what}ら、もう 1 回開かない`, async t => {
    const world = await createWorld(t);
    const { fake, ctx } = world;
    prepare(fake);
    await assert.rejects(openAttempt(ctx, target('全種類の自習')), message === undefined ? { code } : { code, message });
    assert.deepEqual(counts(world), [1, 0]);
    // 始まったおそれがあれば、セッションを保ったままなので、切れてもログインし直さない。
    for (const session of fake.state.sessions.values()) session.loggedIn = false;
    const again = ctx.attempt.get('/webclass/index.php');
    if (started) await assert.rejects(again, { code: 'SESSION_EXPIRED' });
    else await again;
    assert.deepEqual(counts(world), [1, 0]);
  });
}

test('openAttempt: 開く GET で始まり、移った先の画面だけが取れないときも、始まったおそれがあると伝える', async t => {
  const world = await createWorld(t);
  // GET は 2 回までやり直すので、3 回とも失敗させる。
  world.fake.state.faults.push({ method: 'GET', path: /qstn_frame/, effect: 500, times: 3 });
  const failed = openAttempt(world.ctx, target('全種類の自習')).catch((error: unknown) => error);
  const { code } = (await failed) as UnwcError;
  assert.deepEqual([counts(world), world.fake.state.attempt.runs.size], [[1, 0], 1]);
  assert.equal(code, 'OPERATION_UNCERTAIN');
});

test('openAttempt: 説明画面で止まってからログイン画面へ移されたら、始まっていないと伝える', async t => {
  const isStarting = ({ path, query }: FakeRequest) => path.endsWith('/do_contents.php') && query.has('start_from_show_info');
  const cases: [what: string, isRefused: (request: FakeRequest) => boolean, starts: number][] = [
    ['説明画面の枠', ({ path }) => path.endsWith('/show_frame.php'), 0],
    ['「開始」の後', isStarting, 1]
  ];
  for (const [what, isRefused, starts] of cases) {
    const world = await createWorld(t);
    const { fake, ctx } = world;
    fake.routes.unshift(request => (isRefused(request) ? pageJump() : undefined));
    await assert.rejects(openAttempt(ctx, target('時間制限の自習')), { code: 'SESSION_EXPIRED', message: /受験は始まっていない/ }, what);
    assert.deepEqual([counts(world), fake.state.attempt.runs.size], [[1, starts], 0], what);
    // セッションを保ったままにしない。
    await ctx.attempt.get('/webclass/index.php');
  }
});

test('openAttempt: 「開始」の後に、枠の中の説明画面へ戻されたら、始まっていないと伝える', async t => {
  const world = await createWorld(t);
  const { fake, ctx } = world;
  const name = '時間制限の自習';
  fake.routes.unshift(({ path, query }) =>
    path.endsWith('/do_contents.php') && query.has('start_from_show_info') ? jumpTo(`show_frame.php?set_contents_id=${fakeId(name)}&acs_=${acs()}`) : undefined
  );
  const outcome = await openAttempt(ctx, target(name));
  assert.ok(outcome.type === 'stopped');
  assert.match(outcome.reason, /説明画面に戻された/);
  assert.ok(outcome.notices.some(text => /制限時間/.test(text)));
  assert.deepEqual([counts(world), fake.state.attempt.runs.size], [[1, 1], 0]);
});

test('openAttempt: 設問の枠に着いた後で説明画面が出たら、始まったおそれがあると伝える', async t => {
  const name = '全種類の自習';
  for (const screen of [`show_frame.php?set_contents_id=${fakeId(name)}&acs_=${acs()}`, `show_info.php?set_contents_id=${fakeId(name)}&acs_=${acs()}`]) {
    const world = await createWorld(t);
    const { fake, ctx } = world;
    fake.routes.unshift(({ path }) => (path.endsWith('/dqstn_answer.php') ? jumpTo(screen) : undefined));
    await assert.rejects(openAttempt(ctx, target(name)), { code: 'OPERATION_UNCERTAIN', message: /教材の説明画面が出た/ }, screen);
    assert.deepEqual([counts(world), fake.state.attempt.runs.size], [[1, 0], 1]);
  }
});

test('openAttempt: 全問 1 ページの教材で、添付が解答欄の枠の中に出ても、その問の media に 1 回だけ入れる', async t => {
  const name = '複数の問のレポート';
  for (const isInside of [false, true]) {
    const world = await createWorld(t);
    const { fake } = world;
    fake.state.attempt.quizzes.get(fakeId(name))!.questions[1]!.handouts = ['解答用紙.pdf'];
    fake.routes.unshift((request, state) => {
      if (!isInside || !request.path.endsWith('/dqstn_answer_all.php')) return undefined;
      const reply = attemptRoute(request, state)!;
      const [link = ''] = /<br><a href='[^']*file_down[\s\S]*?<\/a>/.exec(String(reply.body)) ?? [];
      const body = String(reply.body).replace(link, '');
      const at = body.indexOf('<div class="answer-form">', body.indexOf('id="id_question_2"')) + '<div class="answer-form">'.length;
      return { ...reply, body: body.slice(0, at) + link + body.slice(at) };
    });
    const { questions } = await open(world, name);
    assert.deepEqual(questions.map(({ media }) => media.map(item => item.name)), [[], ['解答用紙.pdf'], []], String(isInside));
  }
});

test('openAttempt: 開いた説明画面の名前か条件が違うか、「開始」が無いか、直前に取り消されたら、「開始」を送らない', async t => {
  const name = '時間制限の自習';
  const cases: { what: string; change: (world: World, request: FakeRequest) => void; expected: { code: string } | 'stopped' }[] = [
    { what: '名前', change: (_, { session }) => void (session.lastMaterialId = fakeId('1 回だけの自習')), expected: { code: 'UNSUPPORTED_PAGE' } },
    { what: '条件', change: world => void (contentOf(world, name).restrict = ['制限時間 [1 分]']), expected: { code: 'NOT_AVAILABLE' } },
    { what: '開始', change: world => void (contentOf(world, name).notStartable = true), expected: 'stopped' }
  ];
  for (const { what, change, expected } of cases) {
    const world = await createWorld(t);
    const { fake, ctx } = world;
    // 名前と条件を確かめた後、開くまでの間に変わった形。
    fake.routes.unshift(request => {
      if (isOpening(request)) change(world, request);
      return undefined;
    });
    const opening = openAttempt(ctx, target(name));
    if (expected === 'stopped') assert.equal((await opening).type, 'stopped', what);
    else await assert.rejects(opening, expected, what);
    assert.deepEqual([counts(world), fake.state.attempt.runs.size], [[1, 0], 0], what);
  }

  const world = await createWorld(t);
  let calls = 0;
  const stop = () => {
    if (++calls === 2) throw new UnwcError('NOT_AVAILABLE', '取り消し');
  };
  await assert.rejects(openAttempt(world.ctx, target(name), undefined, stop), { message: '取り消し' });
  assert.deepEqual([calls, counts(world), world.fake.state.attempt.runs.size], [2, [1, 0], 0]);
});

test('sendCommand: 対応していない欄や無いボタンでは送らない', async t => {
  const world = await createWorld(t);
  const { fake, ctx } = world;
  const screen = await open(world, '知らない種類の自習');
  await assert.rejects(sendCommand(ctx.attempt, screen, { type: 'next' }), { code: 'UNSUPPORTED_PAGE' });
  const last = await open(world, '1 回だけの自習');
  await assert.rejects(sendCommand(ctx.attempt, last, { type: 'next' }), { code: 'NOT_AVAILABLE' });
  assert.equal(fake.requests.filter(request => request.method === 'POST' && /dqstn/.test(request.path)).length, 0);
});

test('readOutcome: 知らない画面を、終わったことにしない', async t => {
  const { fake, ctx } = await createWorld(t);
  const page = (body: string) => ({ url: `${fake.baseUrl}/webclass/dqstn_answer.php?acs_=0`, html: `<html><title>x</title><body>${body}</body></html>` });
  await assert.rejects(readOutcome(ctx.attempt, page('<p>架空</p>')), (error: Error) => {
    assert.doesNotMatch(error.message, /acs_/);
    return (error as Error & { code: string }).code === 'UNSUPPORTED_PAGE';
  });
  const failed = await readOutcome(ctx.attempt, page('<h3 class="failed">エラーが発生しました</h3><form name="jumpto"></form>'));
  assert.equal(failed.type, 'stopped');
  // 採点の後の画面に answer の frame が残っていても、設問として開き直さない。
  const before = fake.requests.length;
  const frames = await readOutcome(ctx.attempt, {
    url: `${fake.baseUrl}/webclass/qstn_frame.php`,
    html: '<html><title>x</title><frameset><frame name="resultmenu" src="a.php"><frame name="answer" src="dqstn_answer.php"></frameset></html>'
  });
  assert.deepEqual([frames.type, fake.requests.length], ['closed', before]);
  const course = await readOutcome(ctx.attempt, page('<course-learning-index></course-learning-index>'));
  assert.ok(course.type === 'closed' && /終わったことを示す画面は出ず/.test(course.notices.join()));
  // 正解の表が付いていても、題と得点しか返さない。合格点を得点と取り違えない。
  const closed = await readOutcome(ctx.attempt, page('<h3 class="succeeded">登録は完了しました</h3><p>合格点 80</p><p>得点: 7/10</p><td class="correct">秘密</td>'));
  assert.deepEqual(closed, { type: 'closed', title: '登録は完了しました', notices: [], score: '7/10' });
});

test('checkSaved: 前のページの印の変わり方で、根拠を分ける', () => {
  const page = (current: number, answered: boolean | null): AnswerPage =>
    ({ page: current, layout: 'single', pages: [{ page: 1, answered }], fields: [] }) as unknown as AnswerPage;
  const after = (answered: boolean | null) => ({ type: 'screen', screen: { answer: page(2, answered) } }) as unknown as AttemptOutcome;
  const answers = [{ questionNo: 1, value: 'a' }];
  assert.equal(checkSaved(page(1, false), after(true), answers).basis, 'page_list');
  assert.equal(checkSaved(page(1, true), after(true), answers).basis, 'moved');
  assert.equal(checkSaved(page(1, null), after(null), answers).basis, 'moved');
  assert.deepEqual(checkSaved(page(1, true), after(false), answers), { saved: [], unconfirmed: [1], basis: 'page_list' });
  // 回答を消したときは、未回答になるのが正しい。
  assert.deepEqual(checkSaved(page(1, true), after(false), [{ questionNo: 1, value: '' }]), { saved: [1], unconfirmed: [], basis: 'page_list' });
  assert.deepEqual(checkSaved(page(1, true), after(true), [{ questionNo: 1, value: [] }]), { saved: [], unconfirmed: [1], basis: 'page_list' });
  // 送る前の印が分からなければ、印が付いていても、今の送信で付いたとは言えない。
  assert.equal(checkSaved(page(1, null), after(true), answers).basis, 'moved');
  // 途中の知らせは、保存を断る文かもしれない。
  assert.deepEqual(checkSaved(page(1, null), { ...after(null), alerts: ['架空'] } as AttemptOutcome, answers), { saved: [], unconfirmed: [1], basis: 'none' });
  assert.deepEqual(checkSaved(page(1, false), { type: 'stopped', reason: '', notices: [] }, answers).unconfirmed, [1]);
});

test('hasNews: もう伝えた未回答と、ただの問いかけだけを、新しいことでないとみなす', () => {
  const news = (facts: string[], unanswered: number[] | null, hasOtherText = false) =>
    hasNews({ url: '', html: '', facts, hasOtherText }, unanswered === null ? undefined : new Set(unanswered));
  const known: [string[], number[] | null][] = [
    [[], []],
    [['終了してよろしいですか？'], [1]],
    [['採点してもよろしいですか?'], null],
    [['未回答の設問があります: ２, 3', '終了してよろしいですか？'], [3, 2]],
    [['未回答の問題が 2 問あります。終了してよろしいですか？'], [3, 5]],
    [['未解答の設問があります。'], [1]],
    [['未回答の問題はありません。'], []]
  ];
  for (const [facts, unanswered] of known) assert.equal(news(facts, unanswered), false, facts.join());
  const fresh: [string[], number[] | null][] = [
    [['未回答の設問があります: 2, 3'], [2]],
    [['未回答の設問があります: 2'], [3]],
    [['未回答の問題が 3 問あります。'], [3]],
    [['未回答の設問があります。'], []],
    [['未回答の設問があります: 2'], null],
    [['未回答の問題はありません。'], [1]],
    [['終えると、答え直せません。'], []]
  ];
  for (const [facts, unanswered] of fresh) assert.equal(news(facts, unanswered), true, facts.join());
  assert.equal(news([], [], true), true);
});

test('readOutcome: 着いた先を読めなければ、途中の画面の文で、終わったか断られたかを決める', async t => {
  const { fake, ctx } = await createWorld(t);
  const page = (body: string) => ({ url: `${fake.baseUrl}/webclass/dqstn_answer.php`, html: `<html><title>x</title><body>${body}</body></html>` });
  const read = (passed: string, landed = '<p>架空</p>') => readOutcome(ctx.attempt, { ...page(landed), passed: [page(passed)] });
  assert.deepEqual(await read('<h3 class="succeeded">登録は完了しました</h3><p>得点: 7/10</p><script>location.href="a";</script>'), {
    type: 'closed',
    title: '登録は完了しました',
    notices: [],
    score: '7/10'
  });
  const escaped = await read("<script>alert('\\u767b\\u9332\\u306f\\u5b8c\\u4e86\\u3057\\u307e\\u3057\\u305f\\n架空');location.href='a';</script>");
  assert.ok(escaped.type === 'closed' && escaped.title === '登録は完了しました 架空');
  const refused = await read("<script>window.alert('登録は完了しましたが、採点できませんでした')</script>");
  assert.equal(refused.type, 'stopped');
  // 出たとは限らない文では決めない。
  for (const script of ["if (window.x) { alert('登録は完了しました'); }", "if (window.x) alert('登録は完了しました');", "var text = '登録は完了しました';"]) {
    await assert.rejects(read(`<script>${script}</script>`), { code: 'UNSUPPORTED_PAGE' }, script);
    await assert.rejects(readOutcome(ctx.attempt, page(`<script>${script}</script>`)), { code: 'UNSUPPORTED_PAGE' }, script);
  }
  // 着いた先を読めるときは、知らせだけを足す。
  const both = await read("<script>alert('架空の知らせ')</script>", '<h3 class="succeeded">登録は完了しました</h3>');
  assert.deepEqual([both.type, both.type === 'closed' && both.notices], ['closed', ['架空の知らせ']]);
});

test('readOutcome: 結果の画面の正誤、正解、解説を返さず、不合格を「まだ終わっていない」と伝えない', async t => {
  const { fake, ctx } = await createWorld(t);
  const read = (body: string) => readOutcome(ctx.attempt, { url: `${fake.baseUrl}/webclass/dqstn_answer.php`, html: `<html><title>x</title><body>${body}</body></html>` });
  const closed = await read(`<h2 class="failed">不合格</h2><p class="notice">架空の知らせ</p><p class="notice">解説: SECRET</p>
    <div class="resultsection"><h3 class="failed">SECRET</h3><dl class="resultdata"><dt class="notice">正解</dt><dd class="notice">SECRET</dd><dt>得点</dt><dd>3/10</dd></dl></div>`);
  assert.ok(closed.type === 'closed');
  assert.doesNotMatch(JSON.stringify(closed), /SECRET/);
  assert.deepEqual([closed.score, closed.notices.slice(0, 2)], ['3/10', ['不合格', '架空の知らせ']]);
  // 誤りの知らせがあれば、結果の枠があっても、終わったとは決めない。
  assert.equal((await read('<p class="errorReport">架空の誤り</p><div class="resultsection"></div>')).type, 'stopped');
});

test('openAttempt: 前と同じ名前の教材でも、前の教材の説明画面から始めない', async t => {
  const world = await createWorld(t);
  const { fake, ctx } = world;
  const name = '時間制限の自習';
  const course = fake.state.courses.find(({ id }) => id === ATTEMPT_COURSE_ID)!;
  course.folders[0]!.contents.push({ ...contentOf(world, name), id: fakeId('双子') });
  await open(world, name);
  // 前のセッションでは、説明画面に前の教材が出る。名前も条件も同じなので、照合では気づけない。
  fake.requests.find(isOpening)!.session.lastMaterialId = fakeId(name);
  const outcome = await openAttempt(ctx, { ...target('双子'), name });
  assert.ok(outcome.type === 'screen');
  assert.equal(outcome.screen.answer.contentsId, fakeId('双子'));
  const [first, second] = fake.requests.filter(isOpening);
  assert.notEqual(first!.session, second!.session);
});

test('openAttempt: 条件が確認のときと違うか、開く直前に取り消されたら、教材を開かない', async t => {
  const world = await createWorld(t);
  const { fake, ctx } = world;
  await assert.rejects(openAttempt(ctx, { ...target('時間制限の自習'), conditions: ['制限時間 [90 分]'] }), { code: 'NOT_AVAILABLE' });
  const stop = () => {
    throw new UnwcError('NOT_AVAILABLE', '取り消し');
  };
  await assert.rejects(openAttempt(ctx, target('時間制限の自習'), undefined, stop), { message: '取り消し' });
  assert.deepEqual([counts(world), fake.state.attempt.runs.size], [[0, 0], 0]);
});
