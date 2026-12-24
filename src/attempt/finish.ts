import { UnwcError } from '../errors.ts';
import { blockText } from '../html/dom.ts';
import { assertSendable } from '../html/form.ts';
import { isVisible } from './page.ts';
import type { AnswerPage, FinishConfirmation } from './types.ts';

const MAX_FACTS = 20;
const MAX_FACT_LENGTH = 300;
const REPORTS = '.errorReport, .warningReport, .infoReport, .warning, .notice';
const CONTROLS = 'input, select, textarea, button';

/**
 * 終了の前の確認の画面を読む。フォームと「採点」のボタンが 1 つに決まらなければ undefined。
 * 未確認: 実物は無い。要素の名前は CSS から、ボタンの形は回答の画面から推し量った。
 */
export function readConfirmation(document: Document, url: string, html: string): FinishConfirmation | undefined {
  const [table, ...tables] = document.querySelectorAll('#QstnEndConfirm');
  const [form, ...forms] = document.querySelectorAll<HTMLFormElement>('form[name="answer_form"]');
  if (!table || !form || tables.length > 0 || forms.length > 0) return undefined;
  if (form.getAttribute('method')?.trim().toLowerCase() !== 'post' || !isSendable(form)) return undefined;
  // continuebutton は「今は終了できない」の印。
  if (document.querySelector('.errorReport, .failed, [name="continuebutton"], #continuebutton')) return undefined;

  const controls = [...document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(CONTROLS)];
  // 印を付けて進む画面かもしれない。
  if (controls.some(control => control.tagName !== 'BUTTON' && isVisible(control as HTMLInputElement))) return undefined;
  if (controls.filter(control => control.name === 'sendCmd' && control.form === form).length !== 1) return undefined;
  const [grade, ...others] = controls.filter(control => control.name === 'grade' || control.id === 'GradeBtn');
  if (!grade || others.length > 0 || grade.form !== form || grade.matches(':disabled')) return undefined;
  // このボタンが sendCmd=grade を送ることを確かめる。
  if (!/^\s*(?:javascript:)?\s*(?:return\s+)?gradeAndClose\(\s*\)\s*;?\s*$/.test(grade.getAttribute('onclick') ?? '')) return undefined;

  const body = document.body.cloneNode(true) as Element;
  body.querySelectorAll(`${CONTROLS}, .correct`).forEach(element => element.remove());
  const facts: string[] = [];
  let isCut = false;
  for (const element of body.querySelectorAll(`#QstnEndConfirm, ${REPORTS}`)) {
    // 表の中の知らせは、表の文に入っている。
    if (element.parentElement?.closest(`#QstnEndConfirm, ${REPORTS}`)) continue;
    for (const line of blockText(element).split('\n')) {
      const text = line.replace(/[\p{S}〇]/gu, '').replace(/\s+/g, ' ').trim();
      if (text === '' || facts.includes(text)) continue;
      if (facts.length === MAX_FACTS || text.length > MAX_FACT_LENGTH) isCut = true;
      if (facts.length < MAX_FACTS) facts.push(text.slice(0, MAX_FACT_LENGTH));
    }
  }
  body.querySelectorAll(`#QstnEndConfirm, ${REPORTS}`).forEach(element => element.remove());
  return { url, html, facts, hasOtherText: isCut || blockText(body) !== '' };
}

function isSendable(form: HTMLFormElement): boolean {
  try {
    assertSendable(form);
    return true;
  } catch (error) {
    if (error instanceof UnwcError) return false;
    throw error;
  }
}

/** 画面から分かる未回答の問題。分からないページがあれば undefined。sent は、終了と一緒に回答を送る問題。 */
export function unansweredOf(answer: AnswerPage, sent: readonly number[] = []): ReadonlySet<number> | undefined {
  const others = answer.pages.filter(({ page }) => page !== answer.page);
  if (answer.layout === 'single' && (answer.pages.length === 0 || others.some(({ answered }) => answered === null))) return undefined;
  const here = answer.fields.filter(({ saved, report }) => (report ? report.submitted === null : saved === null)).map(({ questionNo }) => questionNo);
  const elsewhere = others.filter(({ answered }) => answered === false).map(({ page }) => page);
  return new Set([...here, ...elsewhere].filter(no => !sent.includes(no)));
}

/**
 * 確認の画面が、利用者がまだ知らないことを示しているか。unanswered は、利用者にもう伝えた未回答の問題。
 * 意味の決まらない文は、新しいこととして扱う。
 */
export function hasNews({ facts, hasOtherText }: FinishConfirmation, unanswered: ReadonlySet<number> | undefined): boolean {
  if (hasOtherText) return true;
  const sentences = facts.flatMap(fact => fact.normalize('NFKC').split(/[。!?]/)).map(text => text.trim());
  return sentences.some(sentence => {
    if (/^(?:本当に)?(?:採点|終了|提出)して(?:も)?(?:よろしい|いい|良い)ですか$/.test(sentence) || sentence === '') return false;
    if (!/未(?:回答|解答)/.test(sentence) || !unanswered) return true;
    const numbers = (sentence.match(/\d+/g) ?? []).map(Number);
    if (numbers.length === 0) return /(?:ありません|ない)$/.test(sentence) ? unanswered.size > 0 : unanswered.size === 0;
    if (numbers.length === 1 && /\d\s*(?:問|個|件)/.test(sentence)) return numbers[0] !== unanswered.size;
    return numbers.length !== unanswered.size || numbers.some(no => !unanswered.has(no));
  });
}
