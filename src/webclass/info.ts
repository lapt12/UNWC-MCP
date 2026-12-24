import { layoutChanged, UnwcError } from '../errors.ts';
import { requireElement, textOf, withDocument } from '../html/dom.ts';
import type { WebClassClient } from '../http/client.ts';
import { paths } from '../http/urls.ts';
import { parseJapanTime, sameName } from './contents.ts';

export interface ContentInfo {
  name: string;
  /** 条件の文を画面のまま並べたもの。下の項目に分けられない条件も、ここに残る。 */
  conditions: string[];
  start: string | null;
  end: string | null;
  timeLimitMinutes: number | null;
  /** 実行回数の上限。 */
  maxAttempts: number | null;
  remainingAttempts: number | null;
  passingScore: number | null;
  requiresPassword: boolean;
  /** 開始のボタンがあるか。回数の上限などで開始できないときは false。 */
  startable: boolean;
}

export function parseContentInfo(html: string, url: string): Promise<ContentInfo> {
  return withDocument(html, url, document => {
    const conditionTable = requireElement(document, '#ContentInfo', '利用の条件');
    // 教材を開いて着く PC 用の画面は、教材名と説明文も条件の表の中にある。show_info.php を直に開くと、スマートフォン用の画面が出る。
    const framed = conditionTable.querySelector('th');
    const heading = framed ?? requireElement(document, 'h2.wcl_pageMainTitle', '教材名');
    const form = conditionTable.closest('form');
    if (!form?.querySelector('input[name="next"], input[name="giveup"]')) throw layoutChanged('開始と終了のボタン');

    // PC 用の画面では、担当者が説明文に書いた箇条書きも、同じ表の中にある。
    // 条件の箇条書きは、どの行も「¤」で始まる。class の無いものもある (利用可能な回数に達しました)。
    const terms = [...conditionTable.querySelectorAll('ul')].filter(list => [...list.children].some(item => textOf(item).startsWith('¤')));
    const items = framed ? terms.flatMap(term => [...term.querySelectorAll('li')]) : [...conditionTable.querySelectorAll('li')];
    const conditions = items.map(item => textOf(item).replace(/^¤\s*/, '')).filter(text => text !== '');
    const valueOf = (pattern: RegExp, what: string): RegExpExecArray | undefined => {
      const condition = conditions.find(text => text.startsWith(what));
      if (condition === undefined) return undefined;
      const match = pattern.exec(condition);
      if (!match) throw layoutChanged(`条件の「${what}」`);
      return match;
    };
    const numberOf = (pattern: RegExp, what: string): number | null => {
      const match = valueOf(pattern, what);
      return match ? Number(match[1]) : null;
    };
    const period = valueOf(/\[(.*?)\s*[〜～]\s*(.*?)\]/, '利用可能時間');
    const start = parseJapanTime(period?.[1] ?? '');
    const end = parseJapanTime(period?.[2] ?? '');
    if (period && start === null && end === null) throw layoutChanged('条件の「利用可能時間」');

    return {
      name: textOf(heading),
      conditions,
      start,
      end,
      timeLimitMinutes: numberOf(/\[\s*(\d+)\s*分\s*\]/, '制限時間'),
      maxAttempts: numberOf(/\[\s*(\d+)\s*回まで\s*\]/, '実行回数'),
      remainingAttempts: conditions.includes('利用可能な回数に達しました') ? 0 : numberOf(/^あと\s*(\d+)\s*回/, 'あと'),
      passingScore: numberOf(/\[\s*(\d+)\s*点\s*\]/, '合格点'),
      requiresPassword: form.querySelector('input[name="exec_password"]') !== null,
      startable: form.querySelector('input[name="next"]') !== null
    };
  });
}

/**
 * 説明画面を読む。利用回数は増えない。
 * show_info.php は、同じセッションで最後に開いた資料を出すことがあるので、教材名を必ず照合する。
 * 別の教材が出たら undefined を返す。
 */
export async function fetchContentInfo(client: WebClassClient, contentsId: string, expectedName: string): Promise<ContentInfo | undefined> {
  const page = await client.get(paths.contentInfo(contentsId));
  const info = await parseContentInfo(page.html, page.url);
  return sameName(info.name, expectedName) ? info : undefined;
}

export function infoMismatch(): UnwcError {
  return new UnwcError(
    'UNSUPPORTED_PAGE',
    '説明画面に出た教材の名前が、教材一覧と違うので、内容を捨てた。',
    'ブラウザーで教材の説明を確かめる。'
  );
}
