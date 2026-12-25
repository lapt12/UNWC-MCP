import { layoutChanged, UnwcError } from '../errors.ts';
import { absoluteUrl, blockText, oneLine, readJsConfig, textOf, withDocument } from '../html/dom.ts';
import { assertSendable } from '../html/form.ts';
import { isConcealed } from './question.ts';
import type { AnswerField, AnswerKind, AnswerPage, AnswerRow, AnswerValue, Choice, Navigation, ReportField } from './types.ts';

/** qstn_frame.php の frameset から、回答の画面の URL を取る。回答の frame が無ければ undefined。 */
export function findAnswerFrame(html: string, url: string): Promise<string | undefined> {
  return withDocument(html, url, document => {
    // 採点の後の画面も frameset だが、answer の frame は無い。
    const frame = document.querySelector('frame[name="answer"], iframe[name="answer"]');
    if (!frame) return undefined;
    const target = absoluteUrl(frame, 'src');
    if (!target || !/^https?:/.test(target)) throw layoutChanged('回答の画面の URL (frame[name="answer"])');
    return target;
  });
}

/** 回答の画面を読む。answer_form が無ければ undefined。 */
export function parseAnswerPage(html: string, url: string): Promise<AnswerPage | undefined> {
  return withDocument(html, url, document => {
    const form = document.querySelector<HTMLFormElement>('form[name="answer_form"]');
    return form ? readPage(document, form, url) : undefined;
  });
}

/** 移動の画面 (button_url の応答) を読む。 */
export function parseNavigation(html: string, url: string): Promise<Navigation> {
  return withDocument(html, url, document => {
    const has = (name: string) => document.querySelector(`[name="${name}"]:not(:disabled)`) !== null;
    // 全問 1 ページの移動の画面には教材名しか無い。ボタンは回答の画面にだけあるので、終了と中断はそちらの canFinish と canSuspend で決める。
    if (queryOf(url).get('single_page') === '1' && document.querySelector('#WsTitle')) {
      return { canNext: false, canPrevious: false, jumpTo: [], canFinish: true, canSuspend: true };
    }
    if (!document.querySelector('form[name="button_form"], [name="grade"], [name="next"], [name="pre"], [name="page_num"]')) {
      throw layoutChanged('移動のボタン (button_form)');
    }
    return {
      canNext: has('next'),
      canPrevious: has('pre'),
      jumpTo: readJumpTargets(document, url),
      canFinish: has('grade'),
      canSuspend: has('bookmark')
    };
  });
}

/**
 * 番号の一覧は、もう 1 つ内側の iframe (#TOCContent) にある。iframe の URL はこの画面と同じクエリーを持ち、
 * 実物では、一覧のボタンは 1 から end_page まで、show_current_question=1 なら 0 個だった。
 */
function readJumpTargets(document: Document, url: string): number[] {
  const buttons = [...document.querySelectorAll('[name="page_num"]:not(:disabled)')];
  if (buttons.length > 0) {
    return buttons.map(button => {
      const page = /setpage\(\s*'?(\d+)/i.exec(button.getAttribute('onclick') ?? '')?.[1] ?? button.getAttribute('value')?.trim();
      return positiveInteger(page) ?? fail('ページの番号 (page_num)');
    });
  }
  const list = document.querySelector('iframe#TOCContent');
  if (!list) return [];
  const query = [absoluteUrl(list, 'src'), url].map(queryOf).find(candidate => candidate.has('end_page'));
  const last = positiveInteger(query?.get('end_page'));
  if (!query || !last || Number(query.get('show_current_question')) > 0) return [];
  // 未確認: 前へ戻れない教材の一覧。前へ戻るボタンが無ければ、番号の一覧も使わない。
  if (Number(query.get('page')) > 1 && !document.querySelector('[name="pre"]:not(:disabled)')) return [];
  return Array.from({ length: last }, (_, i) => i + 1);
}

function readPage(document: Document, form: HTMLFormElement, url: string): AnswerPage {
  const config = readJsConfig(document);
  // 壊れた HTML では部品が form の子孫にならないことがあるので、文書全体から名前で探す。
  const hidden = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value.trim() || undefined;
  const resolve = (value: string | undefined) => (value ? (URL.parse(value, url)?.href ?? fail('設問か移動の画面の URL')) : null);
  const buttonUrl = resolve(hidden('button_url'));
  const query = queryOf(buttonUrl);

  const layout = document.querySelector('input[name="answerAllForm"]') || query.get('single_page') === '1' ? 'all' : 'single';
  const page = positiveInteger(hidden('page')) ?? fail('今のページの番号 (page)');
  const contentsId = [config['contents_id'], query.get('set_contents_id'), queryOf(url).get('set_contents_id')].find(
    (value): value is string => typeof value === 'string' && value !== ''
  );
  if (!contentsId) throw layoutChanged('教材の ID (contents_id)');
  const totalPages = positiveInteger(query.get('end_page')) ?? null;

  const notices = [...document.querySelectorAll('.errorReport, .warningReport, .infoReport')].map(blockText).filter(text => text !== '');
  if (dropConcealed(document)) notices.push('解答欄に、画面に出ない文か画像があったので省いた。答えるのに要りそうなら、ブラウザーで確かめる。');
  const fields = readFields(document, form, layout, page, notices);
  const { remainingSeconds, deadlineRemainingSeconds } = readTime(document, config, [hidden('time_limit'), query.get('time_limit')], notices);
  if (layout === 'single' && config['branch_mode'] === undefined) {
    notices.push('前へ戻ると今の回答が消える教材かどうかを、画面から読み取れなかった。');
  }

  return {
    url,
    layout,
    contentsId,
    contentsName: query.get('contents_name')?.trim() || null,
    page,
    totalPages,
    pages: layout === 'all' ? [] : readAnswered(query.get('ans'), totalPages),
    canSuspend: document.querySelector('[name="bookmark"]:not(:disabled)') !== null,
    canFinish:
      document.querySelector('[name="grade"]:not(:disabled)') !== null && !document.querySelector('[name="continuebutton"], #continuebutton, #ContinueQstnBtn'),
    branching: [true, 1, '1', 'true'].includes(config['branch_mode'] as string),
    remainingSeconds,
    deadlineRemainingSeconds,
    notices,
    // 全問 1 ページの画面にも項目はあるが、設問文はこの画面の中にあり、question の frame は無い。
    questionUrl: layout === 'all' ? null : resolve(hidden('question_url')),
    buttonUrl,
    fields
  };
}

/** ページごとに回答済みか。読めなければ null。 */
function readAnswered(ans: string | null, totalPages: number | null): AnswerPage['pages'] {
  // URLSearchParams は、base64 の + を空白にする。
  const marks = ans ? Buffer.from(ans.replaceAll(' ', '+'), 'base64').toString('utf8').split('!#!') : [];
  const length = totalPages ?? marks.length;
  return Array.from({ length }, (_, i) => {
    // 数が合わなければ、どのページの印か分からない。
    const mark = marks.length === length ? marks[i]!.trim() : '';
    return { page: i + 1, answered: mark === '' ? null : mark !== '0' };
  });
}

/** 未確認: 時間制限と締切のある画面の実物は無い。項目の意味は画面の JavaScript による。 */
function readTime(
  document: Document,
  config: Record<string, unknown>,
  limits: (string | null | undefined)[],
  notices: string[]
): Pick<AnswerPage, 'remainingSeconds' | 'deadlineRemainingSeconds'> {
  const element = document.querySelector('#RemainSecondAtStart');
  const remain = Number.parseInt(element?.getAttribute('value') ?? '', 10);
  // 制限が無いことを「-1」で表す。
  const remainingSeconds = remain >= 0 ? remain : null;
  const limited = limits.some(value => value && value !== '0');
  if (remainingSeconds === null && (limited || (element && remain !== -1))) {
    notices.push('制限時間があるが、残り時間を読み取れなかった。ブラウザーで確かめる。');
  }
  const deadlineRemain = Number(config['deadlineRemainTime'] ?? 0);
  const end = Number(config['contents_end_datetime'] ?? 0);
  const deadlineRemainingSeconds =
    deadlineRemain > 0 ? Math.floor(deadlineRemain) : end > 0 ? Math.max(0, Math.floor(end - Date.now() / 1000)) : null;
  return { remainingSeconds, deadlineRemainingSeconds };
}

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** 選択肢や行の見出しの中の、画面に出ない文を取り除く。取り除いたら true。 */
function dropConcealed(document: Document): boolean {
  const areas = new Set<Element>(document.querySelectorAll('fieldset[id^="QF_"]'));
  for (const control of document.querySelectorAll<HTMLInputElement>('[name^="QuestionAnswer["]')) {
    for (const area of [control.closest('tr'), ...(control.labels ?? [])]) if (area) areas.add(area);
  }
  // ファイルを送っている間だけ出る「Uploading...」。知らせるほどのものではない。
  for (const loading of document.querySelectorAll('[id^="loadingQuestionAnswer_"]')) loading.remove();
  // 入力欄や、JavaScript が読む値を持つ要素は、隠れていても残す。
  const kept = 'input, select, textarea, button, option, optgroup, script, style, template, noscript, mobile-select-box, .d-and-d-upload';
  const concealed = [...areas]
    .flatMap(area => [area, ...area.querySelectorAll('*')])
    .filter(
      element =>
        (textOf(element) !== '' || element.matches('img') || element.querySelector('img')) &&
        !element.closest(kept) &&
        !element.querySelector(kept) &&
        isConcealed(element)
    );
  for (const element of concealed) element.remove();
  return concealed.length > 0;
}

/** 利用者が書き込む欄か。隠し項目は数えない。書き込むとき (answers.ts) と読むときで、数え方をそろえる。 */
export const isVisible = (control: Control): boolean => !['hidden', 'button', 'submit', 'reset', 'image'].includes(control.type);

/** note があれば、送れない理由。 */
type FieldContent = Partial<Pick<AnswerField, 'choices' | 'rows' | 'minLength' | 'maxLength' | 'saved' | 'report' | 'note'>>;

const KINDS = new Map<string, AnswerKind>([
  ['radio', 'single'],
  ['checkbox', 'multiple'],
  ['ordinal', 'ordering'],
  ['matching', 'matching'],
  ['dropdown', 'dropdown'],
  ['wordinput', 'words'],
  ['text', 'text'],
  ['report', 'report']
]);

function readFields(document: Document, form: HTMLFormElement, layout: AnswerPage['layout'], page: number, notices: string[]): AnswerField[] {
  const controls = [...document.querySelectorAll<Control>('input, select, textarea')];
  const uploads = [...document.querySelectorAll('.d-and-d-upload')];
  const blocked = unsendableReason(form);

  const numbers = new Set<number>();
  for (const { name } of controls) {
    const no = positiveInteger(/^QuestionAnswer\[(\d+)\]/.exec(name)?.[1]);
    if (no) numbers.add(no);
  }
  // JavaScript が作る選択部品だけの設問でも、見落とさない。
  for (const fieldset of document.querySelectorAll('fieldset[id^="QF_"]')) {
    numbers.add(positiveInteger(fieldset.id.slice(3)) ?? fail('問題番号 (fieldset の id)'));
  }
  // 見た実物 (route が form の 1 件) には fieldset と style が付いていた。ほかの形は分からないので、無くても拾う。
  const strayFiles = new Map<Control, number>();
  for (const element of [...uploads, ...controls.filter(control => control.type === 'file' && !control.closest('.d-and-d-upload'))]) {
    if (element.closest('fieldset[id^="QF_"]')) continue;
    const no =
      positiveInteger(element.getAttribute('data-qnum')) ??
      positiveInteger(/^QuestionAnswer_(\d+)_file$/.exec(element.getAttribute('name') ?? '')?.[1]) ??
      (layout === 'single' ? page : undefined) ?? fail('レポートの欄の問題番号');
    numbers.add(no);
    if (!uploads.includes(element)) strayFiles.set(element as Control, no);
  }

  const used = new Set<Control>();
  const fields = [...numbers].map((questionNo): AnswerField => {
    const prefix = `QuestionAnswer[${questionNo}]`;
    const scope = document.getElementById(`QF_${questionNo}`);
    const upload = uploads.filter(element => element.getAttribute('data-qnum') === String(questionNo) || scope?.contains(element));
    const own = controls.filter(control => control.name.startsWith(prefix) || scope?.contains(control));
    const files = controls.filter(
      control => control.type === 'file' && !control.closest('.d-and-d-upload') && (scope?.contains(control) || strayFiles.get(control) === questionNo)
    );
    const styles = own.filter(control => control.name === `${prefix}[style]`);
    const inputs = own.filter(control => isVisible(control) && !control.closest('.d-and-d-upload'));
    const isReport = styles[0]?.value === 'report' || (styles.length === 0 && upload.length + files.length > 0);
    const style = styles[0]?.value ?? (isReport ? 'report' : '');
    const kind = KINDS.get(style) ?? 'unsupported';
    for (const control of [...own, ...(isReport ? files : [])]) used.add(control);
    for (const control of controls) if (upload.some(element => element.contains(control))) used.add(control);

    const content =
      kind === 'report' ? readReport(document, questionNo, upload, files) : kind === 'unsupported' ? {} : readInputs(kind, inputs, prefix);
    const note =
      blocked ??
      (styles.length > 1 ? '解答欄の種類が 2 つ以上ある' : undefined) ??
      (kind === 'unsupported' ? (style ? `知らない種類の解答欄 (${style})` : '解答欄の種類 (style) が無い') : undefined) ??
      (scope?.querySelector('mobile-select-box') ? 'JavaScript が作る入力欄 (mobile-select-box) がある' : undefined) ??
      ([...own, ...(isReport ? files : [])].some(control => control.form !== form && !control.closest('.d-and-d-upload'))
        ? '解答欄がフォームの外にある'
        : undefined) ??
      // 気づかずに空のまま送ると、提出は取り消せない。
      ((isReport ? inputs.some(control => !files.includes(control)) : upload.length > 0) ? '知らない入力欄が付いている' : undefined) ??
      (inputs.some(control => control.matches(':disabled') || (control as HTMLInputElement).readOnly) ? '画面で書き換えられない解答欄' : undefined) ??
      content.note;
    return {
      questionNo,
      style,
      points: readPoints(scope),
      choices: [],
      rows: [],
      minLength: null,
      maxLength: null,
      saved: null,
      report: null,
      ...content,
      kind: note === undefined ? kind : 'unsupported',
      ...(note === undefined ? {} : { note })
    };
  });

  const unread = controls.some(control => isVisible(control) && control.form === form && !used.has(control));
  if (fields.length === 0) {
    // 入力欄があるのに 1 つも読めないのは、設問の無いページとは違う。
    if (unread || document.querySelector('mobile-select-box')) throw layoutChanged('解答欄 (QuestionAnswer)');
    notices.push('このページに解答欄は無い。');
  } else if (unread) {
    notices.push('このページに、読み取れない入力欄がある。ブラウザーで確かめる。');
  }
  return fields;
}

function unsendableReason(form: HTMLFormElement): string | undefined {
  try {
    assertSendable(form);
    return undefined;
  } catch (error) {
    if (error instanceof UnwcError) return error.message.replace(/ので、送らずに止めた。$/, '');
    throw error;
  }
}

function readInputs(kind: AnswerKind, inputs: Control[], prefix: string): FieldContent {
  if (inputs.length === 0) return { note: '入力欄が見つからない' };
  if (kind === 'text') return readText(inputs);
  const name = kind === 'single' ? `${prefix}[value]` : `${prefix}[value][]`;
  // 選択肢に付く自由記述など。黙って空のまま送らない。
  if (inputs.some(control => control.name !== name)) return { note: '知らない入力欄が付いている' };
  return kind === 'single' || kind === 'multiple' ? readChoices(kind, inputs as HTMLInputElement[]) : readRows(kind, inputs);
}

function readChoices(kind: 'single' | 'multiple', inputs: HTMLInputElement[]): FieldContent {
  if (inputs.some(input => input.type !== (kind === 'single' ? 'radio' : 'checkbox'))) return { note: '選択肢の形が違う' };
  const choices: Choice[] = [];
  for (const input of inputs) {
    const label = choiceLabel(input);
    if (!label) return { note: '選択肢の文を読み取れない' };
    choices.push({ value: input.value, label });
  }
  if (new Set(choices.map(choice => choice.value)).size !== choices.length) return { choices, note: '選択肢の値が重複している' };
  const checked = inputs.filter(input => input.checked).map(input => input.value);
  return { choices, saved: checked.length === 0 ? null : kind === 'single' ? checked[0]! : checked };
}

/** 番号は th.prefix、文は td.option-label (checkbox は option-labels)。どちらの中にも label がある。 */
function choiceLabel(input: HTMLInputElement): string {
  const row = input.closest('tr');
  const alone = row?.querySelectorAll('input[type="radio"], input[type="checkbox"]').length === 1 ? row : null;
  const labels = [...(input.labels ?? [])];
  const text = labels.find(label => !label.closest('.prefix')) ?? alone?.querySelector('[class^="option-label"]');
  const prefix = labels.find(label => label.closest('.prefix')) ?? alone?.querySelector('.prefix');
  return withPrefix(textOf(prefix), input.value, text ? labelText(text) : '');
}

function readRows(kind: AnswerKind, controls: Control[]): FieldContent {
  if (kind === 'words') {
    if (controls.some(control => control.type !== 'text')) return { note: '単語の欄の形が違う' };
    const rows = controls.map((control, i): AnswerRow => ({ no: i + 1, label: rowLabel(control, i + 1, kind), options: [] }));
    return { rows, saved: savedRows(controls.map(control => control.value || null)) };
  }

  if (controls.some(control => control.type !== 'select-one')) return { note: '選択の欄の形が違う' };
  const selects = controls as HTMLSelectElement[];
  // 「未解答」は表示の言語で変わりうるので、値でなく「先頭で、番号でないもの」で見分ける。
  if (selects.some(select => select.options.length < 2 || /^\d+$/.test(select.options[0]!.value))) {
    return { note: '未回答を表す選択肢を見分けられない' };
  }
  const options = selects.map(select => [...select.options].slice(1).map(option => ({ value: option.value, label: labelText(option) })));
  const chosen = selects.map(select => (select.selectedIndex > 0 ? select.value : null));
  const rows = selects.map(
    (select, i): AnswerRow => ({ no: i + 1, label: rowLabel(select, i + 1, kind), options: kind === 'ordering' ? [] : options[i]! })
  );
  if (kind !== 'ordering') return { rows, saved: savedRows(chosen) };

  const ranks = rows.map(row => String(row.no));
  if (options.some(list => list.map(option => option.value).join() !== ranks.join())) return { rows, note: '順位の選択肢が、行の数と合わない' };
  // 画面の値は「行 → 順位」なので、「順位 → 行番号」に直す。同じ順位が 2 つあると、後の行は表せない。
  const order = ranks.map(rank => {
    const index = chosen.indexOf(rank);
    return index < 0 ? null : String(index + 1);
  });
  return { rows, saved: savedRows(order) };
}

const savedRows = (values: (string | null)[]): AnswerValue | null => (values.every(value => value === null) ? null : values);

/** 行の見出し。matching は「見出し > select」、ordinal は「select 語句」の順に並ぶ。 */
function rowLabel(control: Control, no: number, kind: AnswerKind): string {
  const row = control.closest('tr');
  if (!row) return `(${no})`;
  const texts = [...row.cells]
    .filter(cell => cell.tagName === 'TD' && !cell.classList.contains('prefix') && !cell.contains(control))
    .map(labelText)
    .filter(text => text !== '');
  if (kind === 'matching' && /^[>＞]$/.test(texts.at(-1) ?? '')) texts.pop();
  return withPrefix(textOf(row.querySelector('th, .prefix')), String(no), texts.join(' ')) || `(${no})`;
}

/** 「A.」のように送る値と違う番号は、設問文が指すことがあるので残す。 */
function withPrefix(prefix: string, key: string, text: string): string {
  if (!text) return prefix;
  const bare = prefix.replace(/[\s().:（）．：]/g, '');
  return bare === '' || bare === key ? text : `${prefix} ${text}`;
}

function labelText(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  // 未確認: 新しいエディターの選択肢は、本文が属性に入り、JavaScript が表示する。
  for (const place of copy.querySelectorAll('.previewPlace[data-initial-source]')) {
    const template = element.ownerDocument.createElement('template');
    template.innerHTML = place.getAttribute('data-initial-source') ?? '';
    place.replaceChildren(template.content);
  }
  for (const image of copy.querySelectorAll('img')) {
    const alt = oneLine(image.getAttribute('alt') ?? '');
    image.replaceWith(alt ? `[画像: ${alt}]` : '[画像]');
  }
  return oneLine(blockText(copy));
}

/** 未確認: 記述式の実物は無い。文字数の範囲は画面の JavaScript (inputcounter) による。 */
function readText(inputs: Control[]): FieldContent {
  const [input] = inputs;
  if (inputs.length !== 1 || !input || !(input.type === 'textarea' || input.type === 'text')) return { note: '記述式の欄が 1 つに決まらない' };
  return {
    minLength: positiveInteger(input.getAttribute('data-min-length')) ?? null,
    maxLength: positiveInteger(input.getAttribute('data-max-length')) ?? null,
    saved: input.value || null
  };
}

/** route が form の画面は、実物 1 件 (送る前の画面) に合わせた。upload の実物は無く、要素と属性の名前は画面の JavaScript による。 */
function readReport(document: Document, questionNo: number, uploads: Element[], files: Control[]): FieldContent {
  const max = positiveInteger(document.querySelector('input[name="MAX_FILE_SIZE"]')?.getAttribute('value'));
  const area = document.getElementById(`QF_${questionNo}`);
  const [upload] = uploads;
  if (upload) {
    if (uploads.length > 1 || files.length > 0) return { note: 'レポートの欄が 1 つに決まらない' };
    if (upload.getAttribute('data-qnum') !== String(questionNo)) return { note: 'レポートの欄の問題番号が合わない' };
    const answer = upload.querySelector('.answerData');
    const name = answer?.getAttribute('data-file')?.trim() ?? '';
    return {
      report: {
        route: 'upload',
        ...fileLimits(upload, area ?? upload, max),
        allowsMultiple: upload.getAttribute('data-allow-multiple') === '1',
        // 画面は、属性が空でも、要素があれば提出済みとして上書きを確かめる。
        submitted: answer ? name : null
      }
    };
  }
  const [file] = files;
  if (!file) return { note: 'ファイルの欄が見つからない' };
  if (files.length > 1) return { note: 'レポートの欄が 1 つに決まらない' };
  if (!file.name) return { note: 'ファイルの欄に名前が無い' };
  const call = sendReportCall(file);
  // ボタンが無いと、送り方も、提出済みかどうかも分からない。
  if (!call) return { note: 'レポートの提出のボタン (sendReport) を 1 つに決められない' };
  return {
    report: {
      route: 'form',
      ...fileLimits(file.closest('[data-type-limit], [data-size-limit]') ?? file, area ?? file.closest('table') ?? file, max),
      allowsMultiple: (file as HTMLInputElement).multiple,
      // 画面は、提出済みかどうかを sendReport の第 2 引数でだけ伝える。
      submitted: call.overwrite ? '' : null
    }
  };
}

/** 画面の checkExtension() と同じ表。種類の制限があるとき、ここに無い拡張子は断られる。 */
export const FILE_TYPES: Record<string, readonly string[]> = {
  Word: ['doc', 'docx', 'docm'],
  Excel: ['xls', 'xlsx', 'xlsm'],
  PowerPoint: ['ppt', 'pptx', 'pptm'],
  Text: ['txt'],
  PDF: ['pdf']
};

/** 形式と大きさの制限。route が form の実物では、属性でなく、欄の下の文 (p.tips) にだけある。MAX_FILE_SIZE は、文の上限より大きいことがある。 */
function fileLimits(element: Element, area: Element, max: number | undefined): Pick<ReportField, 'acceptedTypes' | 'maxBytes'> {
  const tips = [...area.querySelectorAll('.tips')];
  const sizeTips = tips.map(textOf).filter(tip => tip.includes('最大アップロードファイルサイズ'));
  const sizes = [max, positiveInteger(element.getAttribute('data-size-limit')), ...sizeTips.map(bytesOf)];
  const known = sizes.filter(size => size !== undefined);
  const types = (element.getAttribute('data-type-limit') ?? '').split(/[\s,、，/／・]+/).filter(type => type !== '');
  const unread: string[] = [];
  for (const tip of tips.filter(candidate => /のみ受け付け/.test(textOf(candidate)))) {
    const text = oneLine(spacedText(tip));
    const listed = readTypes(/->(.*)/.exec(text)?.[1] ?? '');
    if (listed.length > 0) types.push(...listed);
    else unread.push(text);
  }
  // 1 つでも読めなければ、その文だけを残し、どのファイルも断る。
  return { acceptedTypes: [...new Set(unread.length > 0 ? unread : types)], maxBytes: known.length > 0 ? Math.min(...known) : null };
}

/** 要素の境目と <br> を空白にした文。 */
const spacedText = (node: Node): string => (node.nodeType === 3 ? (node.textContent ?? '') : [...node.childNodes].map(spacedText).join(' '));

/** 文にある種類の名前。2 つ以上のときの区切りは未確認なので、名前と区切りのほかに何か残れば、条件を見落とさないよう空にする。 */
function readTypes(text: string): string[] {
  const names = Object.keys(FILE_TYPES);
  const found: string[] = [];
  const rest = text.replace(new RegExp(names.join('|'), 'gi'), word => {
    found.push(names.find(name => name.toLowerCase() === word.toLowerCase())!);
    return ' ';
  });
  return /^(?:[\s,、，/／・|｜;；+＋]|または|と|形式|ファイル)*$/.test(rest) ? found : [];
}

/** 「10 MB」の形。 */
function bytesOf(text: string): number | undefined {
  const [, amount, unit = ''] = /([\d,]+(?:\.\d+)?)\s*([KMG]?)B/i.exec(text) ?? [];
  const bytes = Math.floor(Number(amount?.replaceAll(',', '')) * 1024 ** ' KMG'.indexOf(unit.toUpperCase() || ' '));
  return bytes > 0 ? bytes : undefined;
}

/** ファイル欄に対応する提出のボタン。ほかの設問のボタンを取り違えると、上書きに気づけない。 */
function sendReportCall(file: Control): { name: string; overwrite: boolean } | undefined {
  for (let area = file.parentElement; area; area = area.parentElement) {
    const calls = [...area.querySelectorAll('[onclick*="sendReport("]')].flatMap(button => {
      const call = /sendReport\(\s*['"]?([^'",)]*)['"]?\s*(?:,\s*['"]?([^'",)]*)['"]?\s*)?\)/.exec(button.getAttribute('onclick') ?? '');
      return call ? [{ name: call[1]!.trim(), overwrite: !['', '0', 'false', 'null', 'undefined'].includes(call[2]?.trim() ?? '') }] : [];
    });
    if (calls.length === 0) continue;
    const alone = area.querySelectorAll('input[type="file"], .d-and-d-upload').length === 1;
    // 実物では、第 1 引数がファイル欄の名前と同じ。
    const named = calls.filter(call => call.name === file.name);
    const found = named.length > 0 ? named : alone ? calls : [];
    const [first] = found;
    if (!first || found.some(call => call.name !== first.name)) return undefined;
    return { name: first.name, overwrite: found.some(call => call.overwrite) };
  }
  return undefined;
}

/** 配点は、fieldset の行の下の行にある。 */
function readPoints(scope: Element | null): number | null {
  for (let row = scope?.closest('tr')?.nextElementSibling; row && !row.querySelector('fieldset'); row = row.nextElementSibling) {
    const points = /\d+(?:\.\d+)?/.exec(textOf(row.querySelector('td.point')))?.[0];
    if (points) return Number(points);
  }
  return null;
}

const queryOf = (url: string | null | undefined): URLSearchParams => URL.parse(url ?? '')?.searchParams ?? new URLSearchParams();

const positiveInteger = (value: string | null | undefined): number | undefined =>
  value && /^\s*\d+\s*$/.test(value) && Number(value) > 0 ? Number(value) : undefined;

function fail(what: string): never {
  throw layoutChanged(what);
}
