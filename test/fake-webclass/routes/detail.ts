import { fakeId } from '../data.ts';
import type { FakeContent } from '../data.ts';
import { acs, escapeHtml, html, jsRedirect } from '../http.ts';
import type { FakeRoute } from '../http.ts';
import { findCourse } from '../state.ts';
import { isAvailable } from './read.ts';

export interface FakeResult {
  /** `2026-04-01 09:00:00` の形。 */
  time: string;
  grade: string;
  score: string;
}

export function createDetailState() {
  return {
    /** 教材 ID ごとの回答の履歴。 */
    results: new Map<string, FakeResult[]>([
      [
        fakeId('用語の確認 & 練習'),
        [
          { time: '2026-04-01 09:00:00', grade: '-', score: '60' },
          { time: '2026-04-02 10:30:15', grade: '合格', score: '90' }
        ]
      ]
    ])
  };
}

/** 教材の詳細 course.php/<CID>/contents/<ID>/ と、その results。 */
export const detailRoute: FakeRoute = ({ method, path }, state) => {
  const [, courseId, contentsId, rest] = /^\/webclass\/course\.php\/([^/]+)\/contents\/([0-9a-f]{32})\/(results)?$/.exec(path) ?? [];
  if (method !== 'GET' || courseId === undefined) return undefined;
  const content = findCourse(state, courseId)?.folders.flatMap(folder => folder.contents).find(candidate => candidate.id === contentsId);
  // 教材が無いときの動きは未確認。
  if (!content) return jsRedirect(`/webclass/index.php?acs_=${acs()}`);
  const base = `/webclass/course.php/${courseId}/contents/${content.id}`;
  return html(rest === 'results' ? resultsPage(content, base, state.detail.results.get(content.id) ?? []) : detailPage(content, base));
};

function page(content: FakeContent, base: string, active: string, body: string): string {
  const token = acs();
  const noResults = ['資料', 'ユニット', '掲示板'].includes(content.kind);
  const tab = (rest: string, label: string) =>
    `<li class="${rest === active ? 'active' : ''}"><a href="${base}/${rest}?acs_=${token}">${label}</a></li>`;
  return `<!doctype html>
<html lang="ja"><head><title>${escapeHtml(content.name)} - WebClass</title></head><body>
<div class="container"><h3 class="page-header">${escapeHtml(content.name)}</h3><p style="margin-top:-10px">種類 : ${content.kind}</p>
<ul class="nav nav-tabs">${tab('', 'メニュー')}${noResults ? '' : tab('results', '結果履歴')}${tab('history', '利用履歴')}</ul>
${body}</div></body></html>`;
}

function detailPage(content: FakeContent, base: string): string {
  const { start, end, restrict = [], description } = content;
  const number = (label: string) => restrict.map(text => new RegExp(`^${label} \\[(\\d+)`).exec(text)?.[1]).find(value => value !== undefined);
  const item = (label: string, value: string | undefined) =>
    value === undefined
      ? ''
      : `<div class="contentsInfoListItem"><div class="contentsInfoListLabel">${label}</div><div class="contentsInfoListData">${value}</div></div>`;
  const withUnit = (value: string | undefined, unit: string) => (value === undefined ? undefined : value + unit);
  const title = (text: string) => `<h4 class="contentsInfo-sectionTitle">${text}</h4>`;
  const startable = isAvailable(content) && !content.notStartable;
  return page(
    content,
    base,
    '',
    `<div data-role="content"><div class="row"><div class="col-sm-4">
${description === undefined ? '' : `${title('説明')}<p>${description}</p>`}
${title('教材実行')}<div style="padding-left: 1em">${startable ? `<a href="${base}/exec" class="btn btn-primary">開始</a>` : '<p>現在はこの教材は利用できません</p>'}</div>
</div><div class="col-sm-8">${title('公開状況')}<div class="contentsInfoList">
${item('種別', content.kind)}${start && end ? item('日時制限', `${start} 〜 ${end}`) : ''}
${item('合格点', withUnit(number('合格点'), ' 点'))}${item('実行回数の制限', withUnit(number('実行回数'), '回'))}${item('制限時間', withUnit(number('制限時間'), ' 分'))}
${item('答案修正', '')}</div>
${title('公開URL')}<div class="contentsInfoListData"><div class="execUrlWrapper"><button>Copy</button><span id="execUrlTarget">https://example.test${base}/exec</span></div></div>
</div></div></div>`
  );
}

function resultsPage(content: FakeContent, base: string, results: FakeResult[]): string {
  if (content.kind === '試験') return page(content, base, 'results', '<br><p>試験形式のため、結果内容は確認出来ません</p>');
  // 記録が無いときの画面の文は未確認。
  if (results.length === 0) return page(content, base, 'results', '<br>');
  const rows = results.map(
    ({ time, grade, score }, index) => `<tr><td>${index + 1}</td>
<td><a href="#">${time}</a></td>
<td align="center">${grade}</td><td>${score}</td></tr>`
  );
  return page(
    content,
    base,
    'results',
    `<div class="table-responsive"><table class="table table-striped"><thead><tr><th></th><th>日時</th><th>成績</th><th>点</th></tr></thead>${rows.join('')}</table></div>`
  );
}
