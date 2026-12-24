import { layoutChanged, UnwcError } from '../errors.ts';
import { isVisible } from './page.ts';
import type { AnswerField, AnswerInput, AnswerPage, AnswerRow, AnswerValue } from './types.ts';

/** 送る前の検査。問題番号、選択肢、行の数、順位の重複、文字数。だめなら VALIDATION。 */
export function validateAnswers(page: AnswerPage, answers: readonly AnswerInput[]): void {
  const problems: string[] = [];
  const seen = new Set<number>();
  for (const { questionNo, value } of answers) {
    const field = page.fields.find(candidate => candidate.questionNo === questionNo);
    const problem = seen.has(questionNo) ? '同じ問題番号の回答が 2 つ以上ある' : field ? problemOf(field, value) : 'このページに無い問題番号';
    seen.add(questionNo);
    if (problem) problems.push(`問題 ${questionNo}: ${problem}。`);
  }
  if (problems.length > 0) {
    const numbers = page.fields.map(field => field.questionNo).join('、') || 'なし';
    throw invalid(problems.join('\n'), `回答を直して、もう一度呼ぶ。このページの問題番号: ${numbers}`);
  }
}

/** 回答を、回答の画面の DOM に書き込む。先に validateAnswers を通すこと。 */
export function writeAnswers(document: Document, page: AnswerPage, answers: readonly AnswerInput[]): void {
  validateAnswers(page, answers);
  // 途中で止まったときに書きかけの DOM が残らないよう、全部の欄を確かめてから、まとめて書く。
  const writes = answers.flatMap(({ questionNo, value }) => {
    const field = page.fields.find(candidate => candidate.questionNo === questionNo)!;
    return planWrites(controlsOf(document, field), field, value);
  });
  for (const write of writes) write();
}

/**
 * 送った回答と、戻った画面の保存済みの回答を比べ、合わない問題番号を返す。
 * 画面に無い問題は、保存を確かめられないので合わないものに入れる。同じページに戻る操作の後に使う。
 */
export function findUnsaved(page: AnswerPage, answers: readonly AnswerInput[]): number[] {
  return answers
    .filter(({ questionNo, value }) => {
      const field = page.fields.find(candidate => candidate.questionNo === questionNo);
      return !field || comparable(field, field.saved) !== comparable(field, value);
    })
    .map(answer => answer.questionNo);
}

/** 断る理由。回答の本文は記録に残りうるので、文に入れない。 */
function problemOf(field: AnswerField, value: AnswerValue): string | undefined {
  const list = Array.isArray(value) ? value : undefined;
  switch (field.kind) {
    case 'report':
      return 'レポートの欄には書き込めない。webclass_submit_report を使う';
    case 'unsupported':
      return `対応していない解答欄 (${field.note ?? field.style}) なので送れない。ブラウザーで答える`;
    case 'single':
      if (typeof value !== 'string') return '選択肢の value を、文字列で 1 つ渡す';
      return field.choices.some(choice => choice.value === value) ? undefined : notInChoices(field.choices);
    case 'multiple':
      if (!list) return '選択肢の value の配列を渡す';
      if (!list.every(item => field.choices.some(choice => choice.value === item))) return notInChoices(field.choices);
      return hasDuplicate(list) ? '同じ選択肢が 2 回以上ある' : undefined;
    case 'text': {
      if (typeof value !== 'string') return '文字列を渡す';
      const length = textLength(value);
      // 画面と同じく、空欄 (回答を消す) は文字数を検査しない。
      if (length === 0) return undefined;
      if (field.minLength && length < field.minLength) return `${length} 文字しかない。${field.minLength} 文字以上にする`;
      if (field.maxLength && length > field.maxLength) return `${length} 文字ある。${field.maxLength} 文字以内にする`;
      return undefined;
    }
  }
  // ここから下は、行のある種類。
  if (!list) return '行の順の配列を渡す';
  if (list.length !== field.rows.length) return `${field.rows.length} 行あるが、回答は ${list.length} 個`;
  switch (field.kind) {
    case 'ordering': {
      const numbers = field.rows.map(row => String(row.no));
      if (!list.every(item => item !== null && numbers.includes(item))) return `行番号 (${numbers.join('、')}) でないものがある`;
      return hasDuplicate(list) ? '同じ行番号が 2 回以上ある' : undefined;
    }
    case 'matching':
    case 'dropdown': {
      const index = list.findIndex((item, i) => item !== null && !field.rows[i]!.options.some(option => option.value === item));
      return index < 0 ? undefined : `${index + 1} 行目: ${notInChoices(field.rows[index]!.options)}`;
    }
    case 'words':
      // 1 行の欄に改行を書くと、ブラウザーは黙って消す。
      return list.some(item => item !== null && /[\r\n]/.test(item)) ? '1 行の欄に改行がある' : undefined;
  }
}

const notInChoices = (choices: readonly { value: string }[]): string =>
  `選択肢に無い値がある。使える値: ${choices.map(choice => choice.value).join('、')}`;

const hasDuplicate = (values: readonly unknown[]): boolean => new Set(values).size !== values.length;

/** 画面の JavaScript と同じ数え方。改行は 1 文字、絵文字などは 2 文字になる。 */
const textLength = (text: string): number => text.replace(/\r\n/g, '\n').length;

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** その問題の解答欄を、DOM の順に集める。page を作った画面と違うものなら止める。 */
function controlsOf(document: Document, field: AnswerField): Control[] {
  const prefix = `QuestionAnswer[${field.questionNo}]`;
  const form = document.querySelector<HTMLFormElement>('form[name="answer_form"]');
  const all = [...document.querySelectorAll<Control>('input, select, textarea')].filter(
    control => form !== null && control.form === form && control.name.startsWith(prefix)
  );
  const styles = all.filter(control => control.name === `${prefix}[style]`);
  if (styles.length !== 1 || styles[0]!.value !== field.style) throw layoutChanged(`問題 ${field.questionNo} の解答欄の種類`);

  // 未確認: 記述式の項目名は [text] か [value] か分からないので、見える欄を全部見る。
  const names = field.kind === 'text' ? undefined : [`${prefix}[value]`, `${prefix}[value][]`];
  const controls = all.filter(control => isVisible(control) && (names?.includes(control.name) ?? true));
  if (controls.some(control => control.matches(':disabled') || (control as HTMLInputElement).readOnly)) {
    throw unsupported(field, '画面で書き換えられない欄がある');
  }
  return controls;
}

/** 書き込みの一覧を作る。ここでは DOM を変えない。 */
function planWrites(controls: Control[], field: AnswerField, value: AnswerValue): (() => void)[] {
  switch (field.kind) {
    case 'single':
    case 'multiple':
      return planChoices(controls, field, value);
    case 'text': {
      const [control] = controls;
      if (controls.length !== 1 || !control || !(control.tagName === 'TEXTAREA' || control.type === 'text')) {
        throw unsupported(field, '記述式の欄が 1 つに決まらない');
      }
      return [planText(control as HTMLTextAreaElement, field, value as string)];
    }
    case 'ordering': {
      const order = value as string[];
      // 送るのは、行ごとの順位。
      return planRows(controls, field, 'SELECT').map((control, i) =>
        planOption(control as HTMLSelectElement, field, String(order.indexOf(String(field.rows[i]!.no)) + 1))
      );
    }
    case 'matching':
    case 'dropdown':
      return planRows(controls, field, 'SELECT').map((control, i) => planOption(control as HTMLSelectElement, field, value[i] ?? null, field.rows[i]));
    case 'words':
      return planRows(controls, field, 'INPUT').map((control, i) => planText(control as HTMLInputElement, field, value[i] ?? ''));
    default:
      throw unsupported(field, '書き込めない種類である');
  }
}

function planChoices(controls: Control[], field: AnswerField, value: AnswerValue): (() => void)[] {
  const type = field.kind === 'single' ? 'radio' : 'checkbox';
  const inputs = controls as HTMLInputElement[];
  const chosen = Array.isArray(value) ? value : [value];
  if (inputs.length === 0 || inputs.some(input => input.type !== type)) throw layoutChanged(`問題 ${field.questionNo} の選択肢`);
  if (chosen.some(item => inputs.filter(input => input.value === item).length !== 1)) {
    throw layoutChanged(`問題 ${field.questionNo} の選択肢の値`);
  }
  return inputs.map(input => () => {
    const checked = chosen.includes(input.value);
    if (checked && !input.checked) clearLinkedText(input);
    input.checked = checked;
  });
}

/** 選択肢を押すと、画面は onclick の textClear('<項目名>') で、付いている自由記述を空にする。 */
function clearLinkedText(input: HTMLInputElement): void {
  const name = /textClear\('([^']+)'\)/.exec(input.getAttribute('onclick') ?? '')?.[1];
  const linked = [...input.ownerDocument.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')];
  for (const control of linked) if (name && control.name === name && control.form === input.form) control.value = '';
}

/** 行の並びがそのまま意味を持つので、数が 1 つでも違えば止める。 */
function planRows(controls: Control[], field: AnswerField, tagName: 'SELECT' | 'INPUT'): Control[] {
  const wrong = controls.some(control => control.tagName !== tagName || (tagName === 'INPUT' && control.type !== 'text'));
  // 0 行どうしで合っていても、欄を読めていないだけなので通さない。
  if (wrong || controls.length === 0 || controls.length !== field.rows.length) throw layoutChanged(`問題 ${field.questionNo} の行`);
  return controls;
}

/** value が null なら「未解答」の option を選ぶ。その値は表示の言語で変わりうるので、先頭の option を使う。 */
function planOption(select: HTMLSelectElement, field: AnswerField, value: string | null, row?: AnswerRow): () => void {
  const options = [...select.options];
  const index = value === null ? 0 : options.findIndex((option, i) => i > 0 && option.value === value);
  const option = options[index];
  if (value === null && row?.options.some(choice => choice.value === option?.value)) {
    throw unsupported(field, '「未解答」の選択肢が無く、空けておけない');
  }
  // 選べない option を選ぶと、その行だけ送られず、後ろの行がずれる。
  if (!option || option.disabled || (option.parentElement as HTMLOptGroupElement | null)?.disabled) {
    throw layoutChanged(`問題 ${field.questionNo} の選択肢の値`);
  }
  return () => {
    select.selectedIndex = index;
  };
}

function planText(control: HTMLInputElement | HTMLTextAreaElement, field: AnswerField, text: string): () => void {
  // 記述式も、欄が input なら 1 行。ブラウザーは改行を黙って消し、前後の語をつなげてしまう。
  if (control.tagName === 'INPUT' && /[\r\n]/.test(text)) throw invalid(`問題 ${field.questionNo}: 1 行の欄に改行がある。`, '改行を除く。');
  const limit = control.maxLength;
  if (limit >= 0 && textLength(text) > limit) throw invalid(`問題 ${field.questionNo}: 1 つの欄に書けるのは ${limit} 文字まで。`, '回答を短くする。');
  // 改行は LF で持ち、送るときに FormData が CRLF にする。
  return () => {
    control.value = text.replace(/\r\n?/g, '\n');
  };
}

/** 空の回答と「保存なし」、空白と改行の違い、checkbox の順番の違いを、同じものとして比べるための形。 */
function comparable(field: AnswerField, value: AnswerValue | null): string {
  const items = (Array.isArray(value) ? value : [value]).map(item => (item ?? '').replace(/\s+/g, ' ').trim());
  if (items.every(item => item === '')) return '';
  return JSON.stringify(field.kind === 'multiple' ? items.sort() : items);
}

function invalid(message: string, next: string): UnwcError {
  return new UnwcError('VALIDATION', message, next);
}

function unsupported(field: AnswerField, reason: string): UnwcError {
  return new UnwcError('UNSUPPORTED_PAGE', `問題 ${field.questionNo}: ${reason}ので、書き込まずに止めた。`, 'ブラウザーで操作する。');
}
