import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { withDocument } from '../src/html/dom.ts';
import { collectForm } from '../src/html/form.ts';
import type { FormEntry } from '../src/html/form.ts';
import { paths } from '../src/http/urls.ts';
import { LEAK_PATTERN } from './fake-webclass/attempt/quizzes.ts';
import { ATTEMPT_COURSE_ID, COURSE_ID, fakeId } from './fake-webclass/data.ts';
import { startFakeWebClass } from './fake-webclass/index.ts';
import type { FakeState } from './fake-webclass/state.ts';
import { createWorld } from './helpers.ts';

interface Screen {
  url: string;
  html: string;
}

type Change = (form: HTMLFormElement) => void;

/** fetch だけの、小さなブラウザーの代わり。本体の通信を使わずに、架空のサーバーを確かめる。 */
class Browser {
  readonly base: string;
  readonly state: FakeState;
  #cookie = '';

  constructor(base: string, state: FakeState) {
    this.base = base;
    this.state = state;
  }

  async fetch(url: string, body?: BodyInit): Promise<Response> {
    const response = await fetch(new URL(url, this.base), {
      redirect: 'manual',
      headers: { cookie: this.#cookie, connection: 'close' },
      ...(body !== undefined && { method: 'POST', body })
    });
    const session = response.headers.getSetCookie().find(cookie => cookie.startsWith('WBT_Session='));
    if (session) this.#cookie = session.split(';')[0]!;
    return response;
  }

  /** HTTP と JavaScript の移動を追う。 */
  async open(url: string, body?: BodyInit): Promise<Screen> {
    let at = new URL(url, this.base);
    let response = await this.fetch(at.href, body);
    for (;;) {
      const html = await response.text();
      const next = response.headers.get('location') ?? /window\.top\.location\.href="([^"]+)"/.exec(html)?.[1]?.replaceAll('\\/', '/').replaceAll('&amp;', '&');
      if (next === undefined) return { url: at.href, html };
      at = new URL(next, at);
      response = await this.fetch(at.href);
    }
  }

  async login(): Promise<void> {
    const { html } = await this.open('/webclass/login.php');
    const token = /name="token" value="(\w+)"/.exec(html)![1]!;
    const { username, password } = this.state;
    const fields = { useragent: 'test', language: 'JAPANESE', token, username, val: password, login: 'ログイン' };
    await this.open('/webclass/login.php', new URLSearchParams(fields));
  }

  /** 教材を開く。説明画面で止まったら、枠の中の画面を返す。 */
  async contents(name: string): Promise<Screen> {
    const screen = await this.open(paths.openContent(fakeId(name)));
    const info = await withDocument(screen.html, screen.url, document => document.querySelector('frame[name="contentsInfo"]')?.getAttribute('src'));
    return info ? this.open(new URL(info, screen.url).href) : screen;
  }

  /** 説明画面の「開始」を押す。 */
  async begin(info: Screen, more: Record<string, string> = {}): Promise<Screen> {
    const action = await withDocument(info.html, info.url, document => document.querySelector('form')!.action);
    return this.open(action, new URLSearchParams({ next: '開始', ...more }));
  }

  async answerScreen(frame: Screen): Promise<Screen> {
    const url = await withDocument(frame.html, frame.url, document => {
      const src = document.querySelector('frame[name="answer"]')?.getAttribute('src');
      assert.ok(src, `設問のフレームが無い: ${document.title}`);
      return new URL(src, frame.url).href;
    });
    return this.open(url);
  }

  async start(name: string): Promise<Screen> {
    return this.answerScreen(await this.contents(name));
  }

  async send(screen: Screen, command: string, change: Change = () => {}, files?: Map<string, File>): Promise<Screen> {
    const { url, body } = await withDocument(screen.html, screen.url, document => {
      const form = document.querySelector<HTMLFormElement>('form[name="answer_form"]');
      assert.ok(form, 'answer_form が無い');
      form.querySelector<HTMLInputElement>('input[name="sendCmd"]')!.value = command;
      change(form);
      const chosen = new Map([...(files ?? [])].map(([name, file]) => [form.querySelector(`input[name="${name}"]`)!, file]));
      return collectForm(form, { files: chosen });
    });
    return this.open(url, body);
  }

  /** 番号で移る。今のページの番号なら、移らずに保存する。 */
  goTo(screen: Screen, page: number, change: Change = () => {}): Promise<Screen> {
    return this.send(screen, String(page), form => {
      change(form);
      form.querySelector<HTMLInputElement>('input[name="page"]')!.value = String(page);
    });
  }
}

async function browser(t: TestContext): Promise<Browser> {
  const fake = await startFakeWebClass();
  t.after(() => fake.close());
  const made = new Browser(fake.baseUrl, fake.state);
  await made.login();
  return made;
}

const read = <T>(screen: Screen, select: (document: Document) => T): Promise<T> => withDocument(screen.html, screen.url, select);
const valueOf = (screen: Screen, name: string) => read(screen, document => document.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value);
const pageOf = (screen: Screen) => valueOf(screen, 'page');
const hasForm = (screen: Screen) => screen.html.includes('name="answer_form"');
const pick = (id: string): Change => form => void (form.querySelector<HTMLInputElement>(`[id="${id}"]`)!.checked = true);
const fill =
  (selector: string, values: string[]): Change =>
  form =>
    [...form.querySelectorAll<HTMLInputElement>(selector)].forEach((control, index) => (control.value = values[index]!));
function set(name: string, value: string): Change {
  return form => void (form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value = value);
}
function remove(name: string): Change {
  return form => form.querySelector(`input[name="${name}"]`)!.remove();
}
function add(name: string, value: string): Change {
  return form => {
    // mobile-select-box があると collectForm が止まるので、JavaScript が作った後の形にする。
    form.querySelectorAll('mobile-select-box').forEach(element => element.remove());
    const input = form.ownerDocument.createElement('input');
    Object.assign(input, { type: 'hidden', name, value });
    form.append(input);
  };
}
const REPORT_FILE = 'QuestionAnswer_1_file';
const pdf = (name = '架空.pdf', text = 'kakuu') => new File([text], name, { type: 'application/pdf' });

test('説明画面から始め、設問、保存、移動、採点まで通る', async t => {
  const web = await browser(t);
  const info = await web.contents('用語の確認 & 練習');
  assert.match(info.url, /show_info\.php/);
  assert.equal(web.state.attempt.active.size, 0);
  const frame = await web.begin(info);
  assert.match(frame.url, /qstn_frame\.php\?.*start_from_show_info=true/);

  const first = await web.answerScreen(frame);
  const question = await web.open((await valueOf(first, 'question_url'))!);
  assert.match(await read(question, document => document.querySelector('div.question')!.textContent), /架空の星の色/);
  assert.match(question.html, /<base href="http:\/\/[^"]+\/webclass\/data\/course\//);

  const saved = await web.goTo(first, 1, pick('1_2'));
  assert.equal(await read(saved, document => document.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value), '2');
  const second = await web.send(saved, 'next');
  assert.equal(await pageOf(second), '2');
  assert.equal(Buffer.from(new URL((await valueOf(second, 'button_url'))!, second.url).searchParams.get('ans')!, 'base64').toString(), '1!#!0');

  // 番号で前に戻っても、保存した回答が出る。
  const back = await web.goTo(second, 1, fill('input[type="text"]', ['架空', '語']));
  assert.equal(await pageOf(back), '1');
  const again = await web.send(back, 'next');
  assert.deepEqual(await read(again, document => [...document.querySelectorAll<HTMLInputElement>('input[type="text"]')].map(input => input.value)), ['架空', '語']);

  const done = await web.send(again, 'grade');
  assert.ok(!hasForm(done));
  assert.match(done.html, /登録は完了しました[\s\S]*2\/4/);
  // 終わった画面には、正解の表がある。道具はここから正解を出してはいけない。
  assert.match(done.html, LEAK_PATTERN);
  assert.deepEqual(web.state.attempt.finished, [{ contentsId: fakeId('用語の確認 & 練習'), by: 'grade', score: 2, points: 4 }]);
  assert.deepEqual(web.state.attempt.rejected, []);
  // 上限の 3 回に達した。
  assert.match((await web.contents('用語の確認 & 練習')).html, /利用可能な回数に達しました[\s\S]*dimgray/);
});

test('説明画面は、教材を開くと PC 用、mbl=1 を付けて直に開くとスマートフォン用になる', async t => {
  const web = await browser(t);
  const shape = (screen: Screen) =>
    read(screen, document => [
      document.querySelector('#ContentInfo th')?.textContent ?? null,
      document.querySelector('h2.wcl_pageMainTitle')?.textContent ?? null,
      document.querySelectorAll('#ContentInfo .absoluteterms li').length,
      document.querySelector('#ContentInfo')!.closest('form')!.querySelector<HTMLInputElement>('input[name="next"]')?.value
    ]);
  assert.deepEqual(await shape(await web.contents('添付のあるレポート')), ['添付のあるレポート', null, 1, '開始']);
  assert.deepEqual(await shape(await web.open(paths.contentInfo(fakeId('添付のあるレポート')))), [null, '添付のあるレポート', 1, '開始']);
  assert.deepEqual(await shape(await web.contents('第2回 スライド')), ['第2回 スライド', null, 0, '開始']);
});

// これが無いと、本物では始まらない手順でも、試験が通る。
test('教材を開かずに、説明画面から直に「開始」を送ると、ログイン画面へ移され、始まらない', async t => {
  const web = await browser(t);
  const [name, other] = ['時間制限の自習', '1 回だけの自習'];
  const content = web.state.courses.flatMap(({ folders }) => folders.flatMap(({ contents }) => contents)).find(candidate => candidate.name === name)!;
  const direct = await web.open(paths.contentInfo(fakeId(name)));
  const refused = async (screen: Screen) => {
    assert.match((await web.begin(screen)).url, /\/webclass\/login\.php$/);
    assert.deepEqual([web.state.attempt.runs.size, content.execCount ?? 0], [0, 0]);
  };
  await refused(direct);
  // 別の教材を開いてあっても、始まらない。
  await web.contents(other);
  await refused(direct);
  // 送る前の画面が同じでも、開いてからなら始まる。
  await web.contents(name);
  assert.equal(content.execCount ?? 0, 0);
  assert.match((await web.begin(direct)).url, /\/webclass\/qstn_frame\.php\?/);
  assert.equal(content.execCount, 1);
  // 1 回開いて始められるのは 1 回だけ。
  assert.match((await web.begin(direct)).url, /\/webclass\/login\.php$/);
  assert.equal(content.execCount, 1);
});

test('担当者の添付は、解答欄の前のリンクからたどれ、取っても受験は切れない', async t => {
  const web = await browser(t);
  const screen = await web.answerScreen(await web.begin(await web.contents('添付のあるレポート')));
  const links = await read(screen, document =>
    [...document.querySelectorAll<HTMLAnchorElement>('form[name="answer_form"] a[href*="file_down.php"]')].map(link => {
      assert.ok(link.compareDocumentPosition(document.querySelector('#QF_1')!) & link.DOCUMENT_POSITION_FOLLOWING);
      return link.href;
    })
  );
  assert.deepEqual(links.map(link => new URL(link).searchParams.get('file_name')), ['解答用紙.pdf', '書き方.docx']);
  const landing = await web.open(links[0]!);
  const body = await read(landing, document => document.querySelector<HTMLAnchorElement>('a[href*="download.php"]')!.href);
  assert.match(await (await web.fetch(body)).text(), /^%PDF-1\.7 架空の解答用紙/);

  // 設問の画面には出ない。制限は文にしかない。
  assert.doesNotMatch((await web.open((await valueOf(screen, 'question_url'))!)).html, /file_down/);
  assert.deepEqual(await read(screen, document => [...document.querySelectorAll('#QF_1 p.tips b')].map(element => element.textContent)), ['10 MB', 'PDF']);
  assert.ok(hasForm(await web.send(screen, 'sendReport', undefined, new Map([[REPORT_FILE, pdf()]]))));
  assert.equal(web.state.attempt.submissions.length, 1);
  assert.deepEqual(web.state.attempt.rejected, []);
});

test('移動の画面は、番号の一覧を中の iframe に持つ', async t => {
  const web = await browser(t);
  const screen = await web.start('全種類の自習');
  const button = await web.open(new URL((await valueOf(screen, 'button_url'))!, screen.url).href);
  const names = await read(button, document => [...document.querySelectorAll('button')].map(element => element.getAttribute('name')));
  assert.deepEqual(names, ['next', 'bookmark', 'grade']);
  const toc = await read(button, document => document.querySelector<HTMLIFrameElement>('#TOCContent')!.src);
  assert.equal(await read(await web.open(toc), document => document.querySelectorAll('input[name="page_num"]').length), 7);

  const closed = await web.start('前へ戻れない自習');
  const second = await web.send(closed, 'next', pick('1_1'));
  const url = (await valueOf(second, 'button_url'))!;
  assert.match(url, /show_current_question=1/);
  const only = await web.open(new URL(url, second.url).href);
  assert.doesNotMatch(only.html, /name="pre"|name="bookmark"/);
  assert.ok(!hasForm(await web.send(second, 'pre')));
  assert.deepEqual(web.state.attempt.rejected, ['画面に無い操作: pre']);
});

test('全種類の解答欄を保存し、次の表示に出す', async t => {
  const web = await browser(t);
  let screen = await web.start('全種類の自習');
  const fills: Change[] = [
    pick('1_1'),
    form => (pick('2_1')(form), pick('2_3')(form)),
    fill('select', ['3', '1', '2']),
    fill('select', ['2', '未解答']),
    fill('select', ['1', '2']),
    fill('input[type="text"]', ['', '語']),
    fill('textarea', ['架空の文。\n2 行目 <b>'])
  ];
  const saved: string[][] = [];
  for (const [index, change] of fills.entries()) {
    screen = await web.goTo(screen, index + 1, change);
    saved.push(
      await read(screen, document => {
        const { entries } = collectForm(document.querySelector<HTMLFormElement>('form[name="answer_form"]')!);
        const names: FormEntry[] = entries.filter(([name]) => /^QuestionAnswer\[\d+\]\[(?:value|text)\]/.test(name));
        return names.map(([, value]) => String(value));
      })
    );
    if (index < fills.length - 1) screen = await web.send(screen, 'next');
  }
  assert.deepEqual(saved, [['1'], ['1', '3'], ['3', '1', '2'], ['2', '未解答'], ['1', '2'], ['', '語'], ['架空の文。\n2 行目 <b>']]);
  assert.deepEqual(web.state.attempt.rejected, []);
});

test('全問を 1 ページに出す教材と、画像と音声', async t => {
  const web = await browser(t);
  const screen = await web.start('全問1ページの自習');
  assert.match(screen.url, /dqstn_answer_all\.php/);
  const media = await read(screen, document => [
    document.querySelector<HTMLSourceElement>('audio source')!.src,
    document.querySelector<HTMLAnchorElement>('a[href*="show_image.php"]')!.href
  ]);
  const types = await Promise.all(media.map(async url => (await web.fetch(url)).headers.get('content-type')));
  assert.deepEqual(types, ['audio/mpeg', 'image/png']);
  const saved = await web.send(screen, 'checkText', form => (pick('1_2')(form), pick('3_1')(form)));
  assert.deepEqual(await read(saved, document => [...document.querySelectorAll('input:checked')].map(input => input.id)), ['1_2', '3_1']);
  assert.ok(!hasForm(await web.send(saved, 'grade')));

  // 本文の中の画像は、base href を基準にする。
  const inline = await web.start('音声と画像の自習');
  const third = await web.send(await web.send(inline, 'next'), 'next');
  const question = await web.open((await valueOf(third, 'question_url'))!);
  const source = await read(question, document => document.querySelector('img')!.src);
  assert.equal((await web.fetch(source)).headers.get('content-type'), 'image/png');
});

test('レポートの経路 A: 形式を調べ、出し直すと前の提出が消える', async t => {
  const web = await browser(t);
  const screen = await web.start('フォームのレポート');
  assert.match(screen.html, /sendReport\('QuestionAnswer_1_file', false\)/);
  const refused = await web.send(screen, 'sendReport', undefined, new Map([[REPORT_FILE, pdf('架空.txt')]]));
  assert.match(refused.html, /class="errorReport">提出できない/);
  assert.equal(web.state.attempt.submissions.length, 0);

  const sent = await web.send(refused, 'sendReport', undefined, new Map([[REPORT_FILE, pdf()]]));
  assert.match(sent.html, /sendReport\('QuestionAnswer_1_file', true\)/);
  await web.send(await web.send(sent, 'sendReport', undefined, new Map([[REPORT_FILE, pdf('架空2.pdf', '2 回目')]])), 'grade');
  const [only, ...others] = web.state.attempt.submissions;
  assert.deepEqual(others, []);
  assert.deepEqual([only!.courseId, only!.contentsName, only!.file!.fileName, only!.file!.data.toString()], [ATTEMPT_COURSE_ID, 'フォームのレポート', '架空2.pdf', '2 回目']);
  assert.match(only!.submittedAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  // マイレポートにも出る。
  assert.match((await web.open(`/webclass/course.php/${ATTEMPT_COURSE_ID}/login`)).html, /フォームのレポート/);
  assert.match((await web.open(`/webclass/course.php/${ATTEMPT_COURSE_ID}/my-reports`)).html, /架空2\.pdf/);
});

test('レポートの経路 B: 非同期の API で受け取る', async t => {
  const web = await browser(t);
  const id = fakeId('非同期のレポート');
  const upload = async (files: File | File[], contentsId = id) => {
    const body = new FormData();
    body.append('set_contents_id', contentsId);
    body.append('question_no', '1');
    for (const file of [files].flat()) body.append('upload_file', file);
    return (await web.fetch(`/webclass/mbl.php/questions/api?api=upload&set_contents_id=${contentsId}`, body)).json() as Promise<Record<string, unknown>>;
  };
  assert.deepEqual(await upload(pdf()), { status: 'ERROR', message: 'ContentsSessionLost' });
  const frame = await web.contents('非同期のレポート');
  // 回答の画面をまだ開いていない。
  assert.equal((await upload(pdf()))['status'], 'ERROR');
  const screen = await web.answerScreen(frame);
  assert.equal((await upload(pdf('架空.xlsx')))['status'], 'ERROR');
  assert.equal((await upload(pdf('架空.pdf', 'x'.repeat(2001))))['status'], 'ERROR');
  assert.equal((await upload(pdf('架空.pdf', '')))['status'], 'ERROR');
  assert.equal((await upload([pdf(), pdf('架空2.pdf')]))['status'], 'ERROR');
  assert.equal(web.state.attempt.submissions.length, 0);
  const sent = await upload(pdf());
  assert.deepEqual([sent['status'], sent['file']], ['OK', { name: '架空.pdf' }]);
  assert.match((await web.open(screen.url)).html, /class="answerData" data-file="架空\.pdf"/);
  assert.equal(web.state.attempt.submissions[0]!.file!.data.toString(), 'kakuu');

  const alive = async (contents_id: string, client_time = new Date().toUTCString()) =>
    (await web.fetch('/webclass/lm.php/api/update', new URLSearchParams({ contents_id, client_time }))).json() as Promise<{ status: string; message?: string }>;
  assert.equal((await alive(id)).status, 'OK');
  assert.equal((await alive(id, 'いま')).message, 'invalid client time');
  assert.equal((await alive(id, new Date().toISOString())).message, 'invalid client time');
  assert.equal((await alive(fakeId('ほか'))).message, 'ContentsSessionLost');
});

test('記述式は、しおりでは提出にならず、ほかの操作で提出になる', async t => {
  const web = await browser(t);
  const write = fill('textarea', ['架空の感想。']);
  const page = await web.send(await web.start('2 ページのレポート'), 'next');
  assert.match((await web.send(page, 'bookmark', write)).html, /提出は完了していません/);
  assert.equal(web.state.attempt.submissions.length, 0);
  // 続きから始まる。
  const resumed = await web.start('2 ページのレポート');
  assert.equal(await read(resumed, document => document.querySelector('textarea')!.value), '架空の感想。');
  await web.send(resumed, 'pre');
  assert.deepEqual(
    web.state.attempt.submissions.map(({ questionNo, text, file }) => [questionNo, text, file]),
    [[2, '架空の感想。', null]]
  );
});

test('終了を断る教材、確認が挟まる教材、前へ戻ると消える教材', async t => {
  const web = await browser(t);
  const must = await web.send(await web.start('全部答えるまで終われない自習'), 'grade', pick('1_1'));
  assert.match(must.html, /errorReport[\s\S]*name="continuebutton"/);
  const filled = await web.goTo(await web.send(must, 'next'), 2, fill('select', ['1', '2', '3']));
  assert.doesNotMatch(filled.html, /continuebutton/);
  assert.ok(!hasForm(await web.send(filled, 'grade')));

  const asked = await web.send(await web.start('確認が挟まる自習'), 'grade', pick('1_2'));
  assert.match(asked.html, /answer_form[\s\S]*QstnEndConfirm[\s\S]*未回答の設問があります: 2/);
  const returned = await web.send(asked, 'back');
  assert.equal(await read(returned, document => document.querySelector<HTMLInputElement>('input:checked')?.value), '2');
  assert.ok(!hasForm(await web.send(await web.send(returned, 'grade'), 'grade')));

  const branch = await web.send(await web.start('回答で進む自習'), 'next', pick('1_1'));
  await web.send(branch, 'pre', fill('select', ['1', '2']));
  assert.deepEqual([...web.state.attempt.runs.get(fakeId('回答で進む自習'))!.answers.keys()], [1]);
  assert.deepEqual(web.state.attempt.rejected, []);
});

test('時間切れになると、回答を受けずに終わる', async t => {
  const web = await browser(t);
  const screen = await web.answerScreen(await web.begin(await web.contents('時間制限の自習')));
  const remaining = await read(screen, document => document.querySelector<HTMLInputElement>('#RemainSecondAtStart')!.value);
  assert.ok(Number(remaining) > 290 && Number(remaining) <= 300);
  web.state.attempt.clockOffsetMs = 6 * 60_000;
  assert.match((await web.send(screen, 'next', pick('1_2'))).html, /制限時間を過ぎた/);
  assert.equal(web.state.attempt.runs.get(fakeId('時間制限の自習'))!.answers.size, 0);
  assert.equal(web.state.attempt.finished[0]!.by, 'timeup');
});

test('パスワードが違うか、期間の外なら始まらない', async t => {
  const web = await browser(t);
  const info = await web.contents('パスワードの自習');
  const wrong = await web.begin(info, { exec_password: 'chigau' });
  assert.match(wrong.html, /class="attention"[\s\S]*exec_password/);
  assert.match((await web.begin(wrong, { exec_password: 'kakuu-pass' })).url, /qstn_frame/);
  assert.match((await web.contents('第0回 レポート')).html, /現在はこの教材は利用できません/);
  assert.doesNotMatch((await web.contents('架空のユニット')).html, /<frame/);
});

test('別の教材を開くか、授業に入ると、前の受験が切れる', async t => {
  const web = await browser(t);
  const first = await web.start('しおりの無い自習');
  const second = await web.start('フォームのレポート');
  assert.match((await web.send(first, 'checkText', pick('1_1'))).html, /セッション情報が失われています/);
  await web.open(`/webclass/course.php/${COURSE_ID}/login`);
  assert.match((await web.send(second, 'checkText')).html, /セッション情報が失われています/);
});

test('項目が抜けた送信は、保存せずに断る', async t => {
  const web = await browser(t);
  const screen = await web.start('しおりの無い自習');
  const refused = await web.goTo(screen, 1, form => (pick('1_1')(form), form.querySelector('input[name="timer"]')!.remove()));
  assert.ok(!hasForm(refused));
  assert.deepEqual(web.state.attempt.rejected, ['隠し項目が抜けている: timer']);
  assert.equal(web.state.attempt.runs.get(fakeId('しおりの無い自習'))!.answers.size, 0);
});

/** 送ってはいけない形。どれか 1 つでも通ると、道具がフォームを壊して送っても、試験が気づけない。 */
const BROKEN: { reason: string; content: string; command: string; change?: Change }[] = [
  { reason: '画面に無い操作: checkText', content: 'しおりの無い自習', command: 'checkText' },
  { reason: '画面に無い操作: sendReport', content: 'しおりの無い自習', command: 'sendReport' },
  { reason: '画面に無い操作: sendReport', content: '非同期のレポート', command: 'sendReport' },
  { reason: '画面に無い操作: bookmark', content: 'しおりの無い自習', command: 'bookmark' },
  { reason: '画面に無い操作: 9', content: 'しおりの無い自習', command: '9', change: set('page', '9') },
  { reason: '知らない sendCmd: (空)', content: 'しおりの無い自習', command: '' },
  { reason: '隠し項目が書き換わっている: page', content: 'しおりの無い自習', command: 'next', change: set('page', '2') },
  { reason: '隠し項目が書き換わっている: page', content: 'しおりの無い自習', command: '2' },
  { reason: '隠し項目が抜けている: answerAllForm', content: '授業アンケート', command: 'checkText', change: remove('answerAllForm') },
  { reason: '画面に無い項目がある: grade', content: 'しおりの無い自習', command: 'next', change: add('grade', '採点') },
  { reason: '画面に無い項目がある: QuestionAnswer[2][value]', content: 'しおりの無い自習', command: 'next', change: add('QuestionAnswer[2][value]', '1') },
  { reason: '画面に無い項目がある: QuestionAnswer[1][value][]', content: 'しおりの無い自習', command: 'next', change: add('QuestionAnswer[1][value][]', '1') },
  { reason: '問 1 に、画面に無い値がある', content: 'しおりの無い自習', command: 'next', change: add('QuestionAnswer[1][value]', '4') },
  { reason: '問 1 に、画面に無い値がある', content: 'しおりの無い自習', command: 'next', change: add('QuestionAnswer[1][value]', '赤') },
  { reason: '問 1 の選択が重なっている', content: 'しおりの無い自習', command: 'next', change: form => (pick('1_1')(form), add('QuestionAnswer[1][value]', '2')(form)) },
  {
    reason: '問 3 の選択が重なっている',
    content: '全問1ページの自習',
    command: 'checkText',
    change: form => (pick('3_1')(form), add('QuestionAnswer[3][value][]', '1')(form))
  },
  { reason: '問 1 の行の数が合わない: 1', content: '選択部品の自習', command: 'grade', change: add('QuestionAnswer[1][value][]', '1') },
  { reason: '問 1 のファイル欄が抜けている', content: 'フォームのレポート', command: 'grade', change: remove(REPORT_FILE) },
  { reason: '問 1 のファイル欄の名前が抜けている', content: 'フォームのレポート', command: 'sendReport', change: remove('QuestionAnswer[1][value]') }
];

test('画面と違う形の送信は、保存も終了もせずに断る', async t => {
  const web = await browser(t);
  for (const { reason, content, command, change } of BROKEN) {
    web.state.attempt.rejected.length = 0;
    assert.ok(!hasForm(await web.send(await web.start(content), command, change)), `${content}: ${reason}`);
    assert.deepEqual(web.state.attempt.rejected, [reason]);
    assert.equal(web.state.attempt.runs.get(fakeId(content))!.answers.size, 0);
  }
  assert.deepEqual([web.state.attempt.finished, web.state.attempt.submissions], [[], []]);
});

test('同じ画面を 2 回送ると、2 回目を断る', async t => {
  const web = await browser(t);
  const screen = await web.start('全種類の自習');
  await web.send(screen, 'next', pick('1_1'));
  assert.ok(!hasForm(await web.send(screen, 'next', pick('1_1'))));
  assert.equal(web.state.attempt.rejected.length, 1);
  assert.equal(web.state.attempt.runs.get(fakeId('全種類の自習'))!.page, 2);
});

test('回答の画面と違う acs_ の URL へ送ると断る', async t => {
  const web = await browser(t);
  const screen = await web.start('全種類の自習');
  await web.send({ ...screen, url: screen.url.replace(/acs_=\w+$/, 'acs_=0') }, 'next', pick('1_1'));
  assert.deepEqual(web.state.attempt.rejected, ['acs_ が、開いた回答の画面のものでない']);
  assert.equal(web.state.attempt.runs.get(fakeId('全種類の自習'))!.answers.size, 0);
});

test('表形式も、答えた行だけを次の表示に出す', async t => {
  const web = await browser(t);
  let screen = await web.start('知らない種類の自習');
  for (let page = 1; page < 5; page++) screen = await web.send(screen, 'next');
  const saved = await web.goTo(screen, 5, form => void (form.querySelector<HTMLInputElement>('[name="QuestionAnswer[5][value][1]"][value="2"]')!.checked = true));
  assert.deepEqual(
    await read(saved, document => [...document.querySelectorAll<HTMLInputElement>('input:checked')].map(({ name, value }) => [name, value])),
    [['QuestionAnswer[5][value][1]', '2']]
  );
  assert.deepEqual(web.state.attempt.rejected, []);
});

test('ファイルを出す操作でも、同じ画面の記述式が提出になる', async t => {
  const web = await browser(t);
  const screen = await web.start('複数の問のレポート');
  await web.send(screen, 'sendReport', fill('textarea', ['架空の感想。']), new Map([[REPORT_FILE, pdf()]]));
  assert.deepEqual(
    web.state.attempt.submissions.map(({ questionNo, text, file }) => [questionNo, text, file?.fileName]),
    [
      [3, '架空の感想。', undefined],
      [1, null, '架空.pdf']
    ]
  );
});

test('渡してはいけない値を含む URL が漏れても、LEAK_PATTERN に当たる', async t => {
  const web = await browser(t);
  for (const content of ['全種類の自習', '全問1ページの自習']) {
    const screen = await web.start(content);
    for (const name of ['button_url', 'question_url']) assert.match((await valueOf(screen, name))!, LEAK_PATTERN);
  }
});

test('応答が途中で切れても、保存は済んでいる', async t => {
  const web = await browser(t);
  const screen = await web.start('フォームのレポート');
  web.state.attempt.cuts.push({ path: /dqstn_answer\.php$/, command: 'sendReport' });
  await assert.rejects(web.send(screen, 'sendReport', undefined, new Map([[REPORT_FILE, pdf()]])));
  assert.equal(web.state.attempt.submissions.length, 1);
  assert.deepEqual(web.state.attempt.cuts, []);
});

// 本物の qstn_frame.php は、狭い画面のときだけ動く location への代入を持つ。
test('本体の通信は、フレームの画面からスマートフォン用の画面へ移らない', async t => {
  const { ctx } = await createWorld(t);
  const page = await ctx.attempt.get(paths.openContent(fakeId('全種類の自習')), { openContent: true });
  assert.match(page.url, /qstn_frame\.php/);
});

test('開いただけで 0 点の実施の記録が付き、終わると最高点になる', async t => {
  const web = await browser(t);
  const id = fakeId('しおりの無い自習');
  const { records } = web.state.assignments;
  assert.equal(records.has(id), false);
  const screen = await web.start('しおりの無い自習');
  assert.equal(records.get(id)!.score, 0);
  await web.send(screen, 'grade');
  assert.equal(records.get(id)!.score, web.state.attempt.finished[0]!.score);

  records.set(id, { answeredAt: '2026-04-01 09:00:00', score: 999 });
  await web.send(await web.start('しおりの無い自習'), 'grade');
  assert.equal(records.get(id)!.score, 999);
});
