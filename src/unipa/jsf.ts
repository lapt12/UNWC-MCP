import type { JSDOM } from 'jsdom';

import { layoutChanged } from '../errors.ts';

/** 画面のボタンの `PrimeFaces.ab({...})` に書かれた、部分更新の通信の中身。 */
export interface AjaxCall {
  source: string;
  form?: string | undefined;
  process?: string | undefined;
  update?: string | undefined;
  event?: string | undefined;
  resetValues?: boolean;
}

export type Pairs = [name: string, value: string][];

const VIEW_STATE = 'jakarta.faces.ViewState';

export function readAjaxCall(script: string | null): AjaxCall | undefined {
  const body = /PrimeFaces\.ab\(\{(.*)/s.exec(script ?? '')?.[1];
  if (body === undefined) return undefined;
  const text = (key: string) => new RegExp(`(?:^|,)${key}:"((?:[^"\\\\]|\\\\.)*)"`).exec(body)?.[1]?.replace(/\\(.)/g, '$1');
  const source = text('s');
  if (source === undefined) return undefined;
  return { source, form: text('f'), process: text('p'), update: text('u'), event: text('e'), resetValues: /(?:^|,)rv:true/.test(body) };
}

/** ブラウザーが送る項目を、DOM の順に集める。ボタンは含めない。 */
export function formPairs(form: HTMLFormElement): Pairs {
  const pairs: Pairs = [];
  for (const control of form.elements) {
    const { name, disabled, type, value, tagName } = control as HTMLInputElement;
    if (!name || disabled || ['submit', 'button', 'image', 'reset', 'file', 'fieldset'].includes(type)) continue;
    if ((type === 'checkbox' || type === 'radio') && !(control as HTMLInputElement).checked) continue;
    if (tagName === 'SELECT') {
      for (const option of (control as unknown as HTMLSelectElement).selectedOptions) pairs.push([name, option.value]);
    } else {
      pairs.push([name, value]);
    }
  }
  return pairs;
}

/** PrimeFaces と faces.js が、部分更新のときに足す項目。 */
export function ajaxPairs(document: Document, call: AjaxCall): Pairs {
  const pairs: Pairs = [
    ['jakarta.faces.partial.ajax', 'true'],
    ['jakarta.faces.source', call.source],
    ['jakarta.faces.partial.execute', resolveTargets(document, call.process) ?? '@all']
  ];
  const render = resolveTargets(document, call.update);
  if (render !== undefined) pairs.push(['jakarta.faces.partial.render', render]);
  if (call.resetValues) pairs.push(['primefaces.resetvalues', 'true']);
  if (call.event === undefined) pairs.push([call.source, call.source]);
  else pairs.push(['jakarta.faces.behavior.event', call.event], ['jakarta.faces.partial.event', call.event]);
  return pairs;
}

/** `@(.portalMain)` のような指定は、ブラウザーの側で id の並びに直してから送る。 */
function resolveTargets(document: Document, targets: string | undefined): string | undefined {
  const selector = /^@\((.+)\)$/.exec(targets ?? '')?.[1];
  if (selector === undefined) return targets || undefined;
  return [...document.querySelectorAll(selector)].map(element => element.id).filter(id => id !== '').join(' ');
}

export interface PartialResult {
  /** 別の画面へ移す指示。 */
  redirect?: string;
  /** サーバーが返した誤り。画面が古いときなど。 */
  error?: string;
  updated: string[];
}

/** 部分更新の応答を、持っている画面に反映する。 */
export function applyPartial(dom: JSDOM, xml: string): PartialResult {
  const { document, DOMParser } = dom.window;
  const response = new DOMParser().parseFromString(xml, 'text/xml');
  if (response.documentElement.tagName !== 'partial-response') throw layoutChanged('UNIPA の部分更新の応答');
  const redirect = response.querySelector('redirect')?.getAttribute('url');
  if (redirect) return { redirect, updated: [] };
  const error = response.querySelector('error');
  if (error) return { error: error.querySelector('error-name')?.textContent ?? '', updated: [] };

  const updated: string[] = [];
  let viewState: string | undefined;
  for (const update of response.querySelectorAll('update')) {
    const id = update.getAttribute('id') ?? '';
    const html = update.textContent;
    if (id.includes(VIEW_STATE)) viewState = html;
    else if (id === 'jakarta.faces.ViewRoot') replaceDocument(document, html);
    else if (replaceElement(document, id, html)) updated.push(id);
  }
  if (viewState !== undefined) keepViewState(document, viewState);
  return { updated };
}

function replaceDocument(document: Document, html: string): void {
  document.open();
  document.write(html);
  document.close();
}

function replaceElement(document: Document, id: string, html: string): boolean {
  // 表のページ送りでは、表でなく行だけが返る。
  const rows = /^\s*<tr[\s>]/.test(html) ? document.getElementById(`${id}_data`) : null;
  if (rows) {
    rows.innerHTML = html;
    return true;
  }
  const element = document.getElementById(id);
  if (!element) return false;
  element.outerHTML = html;
  return true;
}

/** 置き換わったフォームには ViewState が入っていない。ブラウザーでは faces.js が入れ直す。無いまま送ると、何も起きない。 */
function keepViewState(document: Document, viewState: string): void {
  for (const form of document.querySelectorAll('form')) {
    let input = form.querySelector<HTMLInputElement>(`input[name="${VIEW_STATE}"]`);
    if (!input) {
      input = document.createElement('input');
      input.type = 'hidden';
      input.name = VIEW_STATE;
      form.append(input);
    }
    input.value = viewState;
  }
}
