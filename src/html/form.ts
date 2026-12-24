import { UnwcError } from '../errors.ts';

export type FormEntry = readonly [name: string, value: string | File];

export interface FormSubmission {
  url: string;
  method: 'get' | 'post';
  /** 送る項目。DOM の順。 */
  entries: FormEntry[];
  /** フォームの enctype に合わせた本文。client.post にそのまま渡せる。 */
  body: FormData | URLSearchParams;
}

export interface CollectOptions {
  /** 押すボタン。名前と値が項目に入る。 */
  submitter?: Element;
  /** ファイル欄ごとの、送るファイル。 */
  files?: ReadonlyMap<Element, File>;
}

/**
 * ブラウザーと同じ決まりで、フォームの全項目を DOM の順に集める。
 * 回答や sendCmd は、先に DOM の部品 (value、checked) を書き換えてから呼ぶ。知らない hidden も落とさずに送るため。
 */
export function collectForm(form: HTMLFormElement, { submitter, files }: CollectOptions = {}): FormSubmission {
  assertSendable(form);
  const { document, controls } = controlsOf(form);
  if (submitter && !controls.includes(submitter as Control)) throw unsupported('押すボタンがフォームの中に無い');

  const entries: FormEntry[] = [];
  for (const control of controls) {
    const name = control.getAttribute('name') ?? '';
    if (name === '' || control.matches(':disabled') || control.closest('datalist')) continue;
    entries.push(...valuesOf(control, control === submitter, files?.get(control)).map(value => [name, value] as const));
  }

  // form.action や form.method は、同じ名前の項目があるとその部品になるので、属性から読む。
  const action = form.getAttribute('action')?.trim();
  const target = action ? URL.parse(action, document.baseURI) : URL.parse(document.URL);
  if (!target) throw unsupported('フォームの送信先を読めない');
  const multipart = form.getAttribute('enctype')?.trim().toLowerCase() === 'multipart/form-data';
  return {
    url: target.href,
    method: form.getAttribute('method')?.trim().toLowerCase() === 'post' ? 'post' : 'get',
    entries,
    body: multipart ? toFormData(entries) : toSearchParams(entries)
  };
}

function toFormData(entries: Iterable<FormEntry>): FormData {
  const body = new FormData();
  for (const [name, value] of entries) {
    if (typeof value === 'string') body.append(name, value);
    else body.append(name, value, value.name);
  }
  return body;
}

function toSearchParams(entries: Iterable<FormEntry>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [name, value] of entries) body.append(name, typeof value === 'string' ? value.replace(/\r\n?|\n/g, '\r\n') : value.name);
  return body;
}

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement;

function controlsOf(form: HTMLFormElement): { document: Document; controls: Control[] } {
  const document = form.ownerDocument;
  const all = [...document.querySelectorAll<Control>('input, select, textarea, button')];
  // form="..." で外から結び付く部品も入る。
  return { document, controls: all.filter(control => control.form === form) };
}

function valuesOf(control: Control, pressed: boolean, file: File | undefined): (string | File)[] {
  switch (control.tagName) {
    case 'SELECT':
      return [...(control as HTMLSelectElement).options]
        .filter(option => option.selected && !option.disabled && !(option.parentElement as HTMLOptGroupElement | null)?.disabled)
        .map(option => option.value);
    case 'TEXTAREA':
      return [control.value];
    case 'BUTTON':
      return pressed ? [control.value] : [];
  }
  switch (control.type) {
    case 'submit':
      return pressed ? [control.value] : [];
    case 'button':
    case 'reset':
    case 'image':
      return [];
    case 'checkbox':
    case 'radio':
      return (control as HTMLInputElement).checked ? [control.value] : [];
    case 'file':
      // 選んでいない欄も、ブラウザーは名前の無い空のファイルとして送る。
      return [file ?? new File([], '', { type: 'application/octet-stream' })];
    default:
      return [control.value];
  }
}

const TABLE_PARTS = new Set(['TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR']);

/** 項目が抜けたまま送るおそれのある形なら止める。 */
export function assertSendable(form: HTMLFormElement): void {
  // ブラウザーは部品を form に結び付けるが、jsdom では form が空になる。
  if (form.parentElement && TABLE_PARTS.has(form.parentElement.tagName)) {
    throw unsupported('table の直下に form があり、項目を集められない');
  }
  // JavaScript が動いてから項目になる部品。<mobile-select-box name="..."> など。
  const scripted = [...form.querySelectorAll('*')].find(
    element => element.localName === 'mobile-select-box' || (element.localName.includes('-') && element.hasAttribute('name'))
  );
  if (scripted) throw unsupported(`JavaScript が作る入力欄 (${scripted.localName}) があり、項目を集められない`);
}

function unsupported(reason: string): UnwcError {
  return new UnwcError('UNSUPPORTED_PAGE', `${reason}ので、送らずに止めた。`, 'ブラウザーで操作する。');
}
