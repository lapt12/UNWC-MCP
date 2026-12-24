import { blockText, oneLine, textOf, withDocument } from '../html/dom.ts';
import type { Page } from '../http/client.ts';
import { readConfirmation } from './finish.ts';
import type { AttemptOutcome } from './types.ts';

type Ending = Exclude<AttemptOutcome, { type: 'screen' }>;

const MAX_NOTICE_LENGTH = 300;
const headings = (name: string): string => [1, 2, 3, 4, 5, 6].map(level => `h${level}${name}`).join(', ');
/** 採点の結果。設問ごとの正誤や正解、解説が入りうるので、中の文を返さない。 */
const RESULTS = '.resultsection, .resultdata, .resultmenu, .qstnmatrix';

/** 設問のほかの画面。CSS と JavaScript にある名前から決めたもので、どれも実物は未確認。 */
export function readEnding({ url, html }: Page): Promise<Ending | undefined> {
  return withDocument(html, url, (document): Ending | undefined => {
    const texts = (selector: string) =>
      [...document.querySelectorAll(selector)]
        .filter(element => !element.closest(RESULTS) && !element.querySelector(RESULTS))
        .map(element => textOf(element).slice(0, MAX_NOTICE_LENGTH))
        .filter(text => text !== '');
    const problems = texts(`.errorReport, .warningReport, .infoReport, ${headings('.failed')}, .warning, .notice`);

    // 解答欄のある画面の #ContinueQstnBtn は、確認の画面でなく、「続ける」のボタンかもしれない。
    if (document.querySelector('#QstnEndConfirm') || (document.querySelector('#ContinueQstnBtn') && !document.querySelector('[name^="QuestionAnswer["]'))) {
      const confirmation = readConfirmation(document, url, html);
      const reason = '終了の前の確認の画面が出た。まだ終わっていない。';
      return confirmation ? { type: 'stopped', reason, notices: confirmation.facts, confirmation } : { type: 'stopped', reason, notices: problems };
    }
    // 採点の後の画面に answer の frame が残っていても、設問として開き直さない。
    const result = document.querySelector('frame[name="resultmenu"]');
    if (!result && document.querySelector('form[name="answer_form"], frame[name="answer"]')) return undefined;
    if (document.querySelector('#ContentInfo')) {
      const conditions = texts('#ContentInfo li').map(text => text.replace(/^¤\s*/, ''));
      return { type: 'stopped', reason: '教材の説明画面に戻された。', notices: [...problems, ...conditions], isInfoScreen: true };
    }
    // 不合格の結果も .failed で出るかもしれない (未確認)。得点の枠があれば、済んだ終了を「まだ終わっていない」と伝えない。
    const hasResult = result !== null || document.querySelector('.resultsection, .resultdata') !== null;
    if (document.querySelector('.errorReport') || (!hasResult && document.querySelector(headings('.failed')))) {
      return { type: 'stopped', reason: 'WebClass が誤りの画面を返した。', notices: problems };
    }
    // 中断と時間切れは、知らせの文で見分ける。
    const ended = [...texts(headings('.succeeded')), ...problems.filter(text => /(?:終了|中断|完了)しました/.test(text))];
    // script の中の文は、画面に出たとは限らない。
    const bodyText = oneLine(blockText(document.body));
    if (ended.length === 0 && !hasResult && !document.querySelector('form[name="jumpto"]') && !bodyText.includes('登録は完了しました')) return undefined;
    // 結果の画面には正解が出ることがあるので、題、知らせ、得点のほかは返さない。
    const score = /(?<!合格)得点\s*[:：]?\s*(\*?\[?\d+(?:\.\d+)?\]?(?:\s*点?\s*\/\s*\d+(?:\.\d+)?)?)/.exec(bodyText)?.[1] ?? null;
    const safe = problems.filter(text => !/正解|正答|解説|模範解答/.test(text));
    const notices = safe.length === problems.length ? problems : [...safe, '正解か解説とみられる知らせを省いた。ブラウザーで確かめる。'];
    const title = ended.find(text => safe.includes(text) || !problems.includes(text)) ?? oneLine(document.title).slice(0, MAX_NOTICE_LENGTH);
    return { type: 'closed', title, notices, score };
  });
}

/** 終わったことを示す画面が無いまま、授業のページへ移されたときの結果。授業のページでなければ undefined。 */
export function readLeft({ url, html }: Page): Promise<Ending | undefined> {
  return withDocument(html, url, document =>
    document.querySelector('course-learning-index')
      ? { type: 'closed', title: '', notices: ['終わったことを示す画面は出ず、授業のページへ移された。'], score: null, isUnproven: true }
      : undefined
  );
}

/**
 * JavaScript で先へ移された、途中の短い画面を読む。alert の文は、着いた先には出ない。
 * ending は、着いた先を読めないときだけ使う。どちらの形も、実物は未確認。
 */
export async function readPassed(pages: readonly Page[]): Promise<{ alerts: string[]; ending: Ending | undefined }> {
  const alerts: string[] = [];
  let shown: Ending | undefined;
  for (const page of pages) {
    alerts.push(...(await withDocument(page.html, page.url, readAlerts)));
    shown = (await readEnding(page)) ?? shown;
  }
  if (shown) return { alerts, ending: withAlerts(shown, alerts) };
  const [first] = alerts;
  if (first === undefined) return { alerts, ending: undefined };
  // 断りの文が 1 つでもあれば、終わったとみなさない。
  const done = alerts.find(text => /(?:登録は完了|採点|終了|中断|完了)しました/.test(text));
  const refused = alerts.some(text => /ません|失敗|エラー|不正|しましたか/.test(text));
  if (done !== undefined && !refused) return { alerts, ending: { type: 'closed', title: done, notices: alerts.filter(text => text !== done), score: null } };
  return { alerts, ending: { type: 'stopped', reason: 'WebClass が知らせを出して、設問でない画面へ移した。終わったかどうかは、画面からは分からない。', notices: alerts } };
}

export function withAlerts<T extends AttemptOutcome>(outcome: T, alerts: readonly string[]): T {
  if (alerts.length === 0) return outcome;
  const add = (notices: readonly string[]) => [...new Set([...alerts, ...notices])];
  if (outcome.type !== 'screen') return { ...outcome, notices: add(outcome.notices) };
  const { screen } = outcome;
  return { ...outcome, alerts, screen: { ...screen, answer: { ...screen.answer, notices: add(screen.answer.notices) } } };
}

const JS_TOKEN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|<!--[^\n]*|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|[\s\S]/g;

/** 読み込むとすぐに必ず出る alert の文。関数や if の中のものは、出たとは限らないので読まない。 */
function readAlerts(document: Document): string[] {
  return [...document.scripts].flatMap(script => {
    const strings: string[] = [];
    let depth = 0;
    const code = (script.textContent ?? '').replace(JS_TOKEN, (token: string, double?: string, single?: string) => {
      if (token === '{') depth++;
      if (token === '}') {
        depth = Math.max(0, depth - 1);
        return ';';
      }
      if (depth > 0) return ' ';
      const text = double ?? single;
      if (text !== undefined) return `"${strings.push(text) - 1}"`;
      return token.length > 1 ? ' ' : token;
    });
    return [...code.matchAll(/(?:^|;)\s*(?:window\.)?alert\s*\(\s*"(\d+)"\s*\)/g)]
      .map(([, index]) => oneLine(unescapeJs(strings[Number(index)]!)).slice(0, MAX_NOTICE_LENGTH))
      .filter(text => text !== '');
  });
}

const unescapeJs = (text: string): string =>
  text.replace(/\\(?:u([0-9a-f]{4})|([\s\S]))/gi, (_, code: string | undefined, other: string | undefined) =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : /[nrt]/.test(other!) ? ' ' : other!
  );
