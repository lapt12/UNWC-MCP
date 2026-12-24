import { fakeId } from '../data.ts';
import type { FakeContent, FakeCourse } from '../data.ts';
import { acs, escapeHtml } from '../http.ts';
import type { UploadedFile } from '../http.ts';
import { LEAK } from './quizzes.ts';
import type { FakeQuestion, FakeQuiz, FakeReport } from './quizzes.ts';

/** 1 つの教材の受験。中断や終了の後も、回答を残しておく。 */
export interface FakeRun {
  content: FakeContent;
  course: FakeCourse;
  /** 画面に出る ID と名前。リンク教材では、一覧のもの (content) と違う。 */
  shownAs: { id: string; name: string };
  quiz: FakeQuiz;
  answerId: string;
  /** 1 から。 */
  page: number;
  /** この受験を始めた時刻 (ミリ秒)。 */
  startedAt: number;
  usedMs: number;
  status: 'open' | 'suspended' | 'finished';
  /** 回答の画面の URL に付けたトークン。 */
  token: string;
  /** 保存した回答。問題番号ごとに、項目の値を届いた順に並べたもの。 */
  answers: Map<number, string[]>;
  reports: Map<number, UploadedFile & { submittedAt: string }>;
  /** 最後に見せた画面。送られたフォームに、抜けや書き換えが無いかを確かめる。 */
  shown: { hidden: [name: string, value: string][]; questions: number[]; confirming: boolean } | undefined;
}

export interface Notice {
  kind: 'error' | 'warning' | 'info';
  text: string;
}

const base64 = (text: string): string => encodeURIComponent(Buffer.from(text).toString('base64'));
export const STUDENT = `${LEAK}した氏名`;
const SERVER_PATH = `/home/${LEAK}/contents`;
export const NOT_ANSWERED = '未解答';

export const htmlDocument = (title: string, head: string, body: string): string => `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd">
<html><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
${head}<title>${escapeHtml(title)}</title></head>
${body}
</html>`;

/** 説明画面で止まったときの frameset。狭い画面のときだけ動く location への代入は、受験では追ってはいけない。 */
export function infoFramePage(contentsId: string): string {
  const rnd = acs().slice(0, 5);
  const query = `set_contents_id=${contentsId}&language=JAPANESE&rnd=${rnd}&content_mode=i`;
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Frameset//EN" "http://www.w3.org/TR/html4/frameset.dtd">
<html lang="ja"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<script src="/webclass/js/jquery-1.9.1.min.js"></script>
<script>
    if($(window).width() < 767) {
        location.href='/webclass/show_info.php?${query}&mbl=1&acs_=${acs()}';
    }
</script>
<title>WebClass</title></head>
	<frameset rows="55,*" border="0" frameborder="0">
		<FRAME src='title_simple.php?${escapeHtml(query)}' Name='webclass_title' noresize scrolling="NO">
		<FRAME src='show_info.php?${escapeHtml(query)}' Name='contentsInfo' noresize>
	</frameset>
</html>`;
}

/** 途中の画面の URL に付くクエリー。 */
export function runQuery(run: FakeRun): string {
  return `rnd=${run.token.slice(0, 5)}&set_contents_id=${run.shownAs.id}&answer_id=${run.answerId}&score=&language=JAPANESE&content_mode=i&start_from_show_info=true&content_mode=q&acs_=${run.token}`;
}

/** 狭い画面のときだけスマートフォン用の画面へ移る script も、実物にある。HTTP だけで読むときに追ってはいけない。 */
export function framePage(run: FakeRun): string {
  const { quiz, course } = run;
  const query = escapeHtml(runQuery(run));
  const inner =
    quiz.layout === 'all'
      ? `<frame src="blank.html" name="button">
			<frame src="dqstn_answer_all.php?${query}" name="answer">`
      : `<frame src="blank.html" name="button" noresize>
			<frameset rows="55%,*" border="2" frameborder="1">
				<frame src="blank.html" name="question">
				<frame src="dqstn_answer.php?${query}" name="answer">
			</frameset>`;
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Frameset//EN" "http://www.w3.org/TR/html4/frameset.dtd">
<html lang="ja"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<meta id="viewport" name="viewport" content="width=device-width, initial-scale=1.0"><script src="/webclass/js/jquery-1.9.1.min.js"></script>
<script>
                if($(window).width() < 767) {
                    location.href='/webclass/mbl.php/questions/?${runQuery(run)}';
                }
            </script>
<title>
            ${escapeHtml(course.name)}(${course.id}) - WebClass        </title>
<script language="JavaScript">
			javascript:window.history.forward();
		</script></head>
	<frameset rows="55,*" border="0" frameborder="0">
		<frame src="title_simple.php?${query}" name="webclass_title" noresize scrolling="NO">
		<frameset cols="210,*" border="0" frameborder="0">
			${inner}
		</frameset>
	</frameset>
</html>`;
}

export function titlePage(run: FakeRun): string {
  return htmlDocument(
    'WebClass',
    '',
    `<body class="GlNav"><div id="PageBody"><form name="msg" method="POST"><ul id="ContentQuitMenu">
<li><input type="button" name="quit_contents" value="${gradeLabel(run)}" onclick="javascript:quitContents()"></li></ul></form>
<form name="jumpto"><input type="hidden" name="url" value="login.php?acs_=${acs()}"></form></div></body>`
  );
}

const gradeLabel = (run: FakeRun): string => (run.content.kind === '自習' ? '採点' : '終了');

export function isAnswered(run: FakeRun, no: number): boolean {
  if (run.reports.has(no)) return true;
  return (run.answers.get(no) ?? []).some(value => value !== '' && value !== NOT_ANSWERED);
}

export function isCorrect(run: FakeRun, no: number): boolean {
  const expected = run.quiz.questions[no - 1]?.answer;
  return expected !== undefined && JSON.stringify(expected) === JSON.stringify(run.answers.get(no));
}

/** ページごとに回答済みか。 */
function marks(run: FakeRun): string {
  const values = run.quiz.questions.map((_, index) => {
    if (run.quiz.noReturn) return '';
    return isAnswered(run, index + 1) ? '1' : '0';
  });
  return Buffer.from(values.join('!#!')).toString('base64');
}

/** レポート 1 件の実物では 13、自習では 4。ほかの種類は未確認。 */
const enqueteOf = ({ content }: FakeRun): string => (content.kind.startsWith('レポート') ? '13' : '4');

function buttonUrl(run: FakeRun, token: string, time: Timing): string {
  const { quiz, shownAs, course } = run;
  const common = `&utitle=${base64(STUDENT)}&course_name=${encodeURIComponent(`${course.name}(${course.id})`)}&unit_name=${encodeURIComponent('架空の単元')}&ch=${run.answerId}&acs_=${token}`;
  const limits = `time_limit=${time.limitMinutes}&deadline=${time.deadline}&set_auth_perm=user`;
  const name = encodeURIComponent(shownAs.name);
  if (quiz.layout === 'all') return `dqstn_button.php?single_page=1&language=JAPANESE&contents_name=${name}&${limits}${common}`;
  return (
    `dqstn_button.php?set_contents_id=${shownAs.id}&contents_name=${name}&page=${run.page}&end_page=${quiz.questions.length}&${limits}&enquete=${enqueteOf(run)}` +
    `${quiz.noReturn ? '&show_current_question=1' : ''}&check_unanswered=&check=&ans=${encodeURIComponent(marks(run))}` +
    `&enable_bookmark=${quiz.noBookmark ? 0 : 1}&language=JAPANESE&timer=${Math.floor(time.now / 1000)}&label=${common}`
  );
}

function questionUrl(run: FakeRun, token: string): string {
  const question = run.quiz.questions[run.page - 1]!;
  const attached = question.image || question.audio ? base64(`${LEAK}した添付の名前`) : '';
  return (
    `/webclass/dqstn_question.php?text_id=${base64(`${run.shownAs.id}:${run.page}`)}&file=&image=${attached}&enquete=NA%3D%3D` +
    `&kakuu=${base64(SERVER_PATH)}&contents_url=${base64(dataUrl(run))}&acs_=${token}`
  );
}

export const dataUrl = (run: FakeRun): string => `/webclass/data/course/99/${run.course.id}/`;

export interface Timing {
  now: number;
  /** 制限時間 (分)。無ければ 0。 */
  limitMinutes: number;
  /** 制限時間の残り (秒)。無ければ null。 */
  remaining: number | null;
  /** 締切の UNIX 秒。無ければ 0。 */
  deadline: number;
}

function configScripts(run: FakeRun, time: Timing): string {
  const id = run.shownAs.id;
  const config = {
    TOP_URL: '/webclass/',
    language: 'JAPANESE',
    max_upload_file_size: 314572800,
    contents_id: id,
    ...(run.quiz.layout === 'single' && { branch_mode: run.quiz.branching ?? false }),
    contents_end_datetime: time.deadline,
    deadlineRemainTime: time.deadline === 0 ? -1 : time.deadline - Math.floor(time.now / 1000),
    'do_contents.update_interval': 60
  };
  const script = (value: unknown) => JSON.stringify(value).replaceAll('/', '\\/');
  return `<script id="json-data" class="js-config" type="application/json">${script(config)}</script>
<script class="js-config" type="application/json">${script({ question_file_base_url: `/webclass/question.php/${id}`, contents_id: id })}</script>
<script id="json-lang" class="js-message" type="application/json">{"Wait_until_uploading_finishes":"\\u304a\\u5f85\\u3061\\u304f\\u3060\\u3055\\u3044\\u3002"}</script>
`;
}

const renderNotices = (notices: readonly Notice[]): string =>
  notices.map(({ kind, text }) => `<div class="${kind}Report">${escapeHtml(text)}</div>`).join('\n');

const hiddenInputs = (hidden: readonly (readonly [string, string])[]): string =>
  hidden.map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join('\n');

/** 回答の画面。1 ページ 1 問と、全問を 1 ページの両方。 */
export function answerPage(run: FakeRun, time: Timing, notices: readonly Notice[] = []): string {
  const { quiz } = run;
  const all = quiz.layout === 'all';
  // 同じ応答の button_url と question_url は同じ値で、この画面の URL の値とは違う。
  const token = acs();
  const common = {
    timer: ['timer', String(Math.floor(time.now / 1000))],
    session: ['QstnSession[s]', '1'],
    size: ['MAX_FILE_SIZE', '314572800'],
    perm: ['set_auth_perm', 'user'],
    button: ['button_url', buttonUrl(run, token, time)],
    question: ['question_url', questionUrl(run, token)],
    enquete: ['enquete', enqueteOf(run)]
  } satisfies Record<string, [string, string]>;
  const hidden: [string, string][] = all
    ? [common.size, common.timer, common.session, ['page', '1'], common.perm, common.button, common.enquete, common.question]
    : [
        common.timer,
        common.session,
        ['page', String(run.page)],
        ['pre_page', String(run.page)],
        ['time_limit', String(time.limitMinutes)],
        common.perm,
        common.button,
        common.enquete,
        common.size,
        common.question
      ];
  const questions = all ? quiz.questions.map((_, index) => index + 1) : [run.page];
  run.shown = { hidden, questions, confirming: false };

  const unanswered = quiz.questions.some((_, index) => !isAnswered(run, index + 1));
  const blocks = questions.map(no => {
    const field = answerField(run, no);
    const question = quiz.questions[no - 1]!;
    // 実物では、担当者の添付は、設問の画面でなく、ここに出る。
    if (!all) return handoutLinks(run, question) + field;
    // 全問 1 ページの画面で、担当者の添付がどこに出るかは未確認。
    const attached = attachments(run, question) + handoutLinks(run, question);
    const media = attached === '' ? '' : `<div class="section">${attached}</div>`;
    return `<dl class="question" id="id_question_${no}"><dt>設問 ${no}</dt><dd>${question.text}</dd></dl>
${media}
<div class="section"><div class="answer-form-container"><div class="answer-form">${field}</div></div>
<div id="User"><input name="saveanswer" type="button" value="回答を保存" onclick="submitCheckText(${no})"></div></div>`;
  });
  const remaining = time.remaining === null ? '' : `<input type="hidden" id="RemainSecondAtStart" value="${time.remaining}">`;
  return htmlDocument(
    '-',
    `${configScripts(run, time)}<style>.errorReport, .warningReport { color: red } .d-and-d-upload { border: 1px solid }</style>`,
    `<body link="#4169E1"${all ? '' : ' onload="javascript:formchanged()"'}>
${renderNotices(notices)}${remaining}
<form name="answer_form" method="POST" enctype="multipart/form-data" autocomplete="off">
${all ? '<input type="hidden" name="answerAllForm">' : ''}<input type="hidden" name="sendCmd">
${hiddenInputs(hidden)}
${blocks.join('\n')}
${quiz.mustAnswerAll && unanswered ? '<input type="button" name="continuebutton" value="続ける" onclick="nextPage()">' : ''}
${operations(run)}
</form><script src="/webclass/js/dqstn_answer.js"></script></body>`
  );
}

function operations(run: FakeRun): string {
  const { quiz, page } = run;
  const grade = `<button id="GradeBtn" name="grade" type="button" onclick="gradeAndClose()">${gradeLabel(run)}</button>`;
  if (quiz.layout === 'all') return `<table id="QstnOperation"><tbody><tr><td align="right">${grade}</td></tr></tbody></table>`;
  const previous = canGoBack(run)
    ? '<input id="QstnPrevBtn" name="pre" type="button" value="前のページ" onclick="prevPage()">'
    : '[前のページ]';
  const next = page < quiz.questions.length ? '<input id="QstnNextBtn" name="next" type="button" value="次のページ" onclick="nextPage()">' : '[次のページ]';
  const bookmark = quiz.noBookmark
    ? ''
    : '<input id="BkmkBtn" name="bookmark" type="button" value="しおりをつけて閉じる" onclick="bookmarkAndClose()">';
  return `<table id="QstnOperation"><tbody><tr><td align="left" nowrap>${previous}</td><td align="right" nowrap>${next}</td></tr>
<tr><td colspan="2" align="right">${bookmark}</td></tr><tr><td align="right" colspan="2">${grade}</td></tr></tbody></table>`;
}

export const canGoBack = (run: FakeRun): boolean => run.page > 1 && !run.quiz.noReturn;

/** 移動の画面。番号の一覧は、実物と同じく中の iframe (myFrameName=buttons) にある。 */
export function buttonPage(run: FakeRun, query: URLSearchParams): string {
  const { quiz, course, shownAs, page } = run;
  if (query.get('myFrameName') === 'buttons') return tocPage(run);
  const titles = `<div id="WsTitle" class="bgc_sub"><h1 title="">&gt; ${escapeHtml(course.name)}</h1><h2 class="unittitle">架空の単元</h2><h3 title="">${escapeHtml(shownAs.name)}</h3></div>
<div id="User">${STUDENT}</div><hr>`;
  if (quiz.layout === 'all') return htmlDocument('', '', `<body>${titles}</body>`);
  const button = (name: string, call: string, label: string) => `<button name="${name}" type="button" onclick="${call}()">${label}</button>`;
  return htmlDocument(
    '',
    '',
    `<body bgcolor="#EEEEEE"><div id="top">${titles}
<form name="button_form" autocomplete="off"><input type="hidden" name="language" value="JAPANESE"><table border="0" align="center" width="150"><tbody>
<tr><td align="left" nowrap>${canGoBack(run) ? button('pre', 'prevPage', '前のページ') : ''}</td>
<td align="right" nowrap>${page < quiz.questions.length ? button('next', 'nextPage', '次のページ') : ''}</td></tr>
<tr><td colspan="2" align="right">${quiz.noBookmark ? '' : button('bookmark', 'bookmarkAndClose', 'しおりをつけて閉じる')}</td></tr>
<tr><td align="right" colspan="2">${button('grade', 'gradeAndClose', gradeLabel(run))}</td></tr></tbody></table></form></div>
<div id="TOC"><iframe id="TOCContent" src="dqstn_button.php?${escapeHtml(query.toString())}&amp;myFrameName=buttons"></iframe></div>
<script type="text/javascript">var branchMode = ${quiz.branching ?? false};</script></body>`
  );
}

function tocPage(run: FakeRun): string {
  const rows = run.quiz.questions.map((_, index) => {
    const no = index + 1;
    const color = !run.quiz.noReturn && isAnswered(run, no) ? '#999999' : '#EEEEEE';
    const mark = no === run.page ? '<a name="showhere"><span class="red_moji"><b>&gt;</b></span></a>' : `<b><font color="${color}">*</font></b>`;
    const link = run.quiz.noReturn ? ` ${no}` : `<input type="button" name="page_num" value=" ${no} " onclick="javascript:setpage(${no})">`;
    return `<tr><td width="50%"${no === run.page ? ' class="bkkhaki"' : ''}>${mark}Q.${link}</td><td width="50%"></td></tr>`;
  });
  return htmlDocument('', '', `<body bgcolor="#EEEEEE"><table width="90%" border="0" align="CENTER"><tbody>${rows.join('\n')}</tbody></table></body>`);
}

/** 1 ページ 1 問の設問の画面。 */
export function questionPage(run: FakeRun, origin: string): string {
  const question = run.quiz.questions[run.page - 1]!;
  const media = question.image || question.audio ? `<div class="section1">${attachments(run, question)}</div>` : '';
  return htmlDocument(
    'テスト - WebClass',
    `<base href="${origin}${dataUrl(run)}">`,
    `<body><table height="95%" width="98%"><tbody><tr><td valign="bottom"><div class="question">${question.text}</div>
${media}</td></tr></tbody></table><script src="/webclass/js/dqstn_question.js"></script></body>`
  );
}

function attachments(run: FakeRun, question: FakeQuestion): string {
  const path = base64(SERVER_PATH);
  const id = run.shownAs.id;
  const audio = `/webclass/inc/Views/Tools/direct_download_inspector.php/${id}.mp3?tt=attach&amp;c=${path}&amp;group_id=${run.course.id}&amp;contents_id=${id}&amp;file=${path}&amp;download=0`;
  const image = (file: string) => `/webclass/show_image.php?c=${path}&amp;t=${base64(file)}&amp;acs_=${acs()}`;
  return [
    question.audio
      ? `<table border="0"><tbody><tr><td><audio controls preload="metadata" controlslist="nodownload"><source type="audio/mpeg" src="${audio}"><object><embed src="${audio}" type="audio/mpeg"></object></audio></td></tr></tbody></table>`
      : '',
    question.image
      ? `<a href="${image('figure.png')}" target="showimageWindow" onclick="javascript:showimageOpen('${image('figure.png')}', '535', '430')"><img src="${image('s_figure.png')}" alt=""><br>» 拡大</a>`
      : ''
  ].join('');
}

/** 担当者が付けたファイルへのリンク。 */
function handoutLinks(run: FakeRun, { handouts = [] }: FakeQuestion): string {
  return handouts
    .map(name => {
      const query = `target_type=attach&file=${fakeId(name).slice(0, 16)}&contents_id=${run.shownAs.id}&file_name=${encodeURIComponent(name)}&acs_=${acs()}`;
      const url = `/webclass/file_down.php?${escapeHtml(query)}`;
      return `<br><a href='${url}'   target='download' onClick="return filedownload('${url}')"> &raquo; 添付ファイル : ${escapeHtml(name)}</a>
`;
    })
    .join('');
}

function answerField(run: FakeRun, no: number): string {
  const question = run.quiz.questions[no - 1]!;
  if (question.report?.route === 'form') return `<table class='qstnoptions'><tr><td>${formReportField(run, question.report, no)}</TD></TR></TABLE>`;
  return `<table class="qstnoptions"><tbody><tr><td><fieldset id="QF_${no}">
<input type="hidden" name="QuestionAnswer[${no}][style]" value="${question.style}">
${fieldBody(run, question, no)}
</fieldset></td></tr><tr><td class="point">( ${question.points ?? 1} )</td></tr></tbody></table>`;
}

function fieldBody(run: FakeRun, question: FakeQuestion, no: number): string {
  const saved = run.answers.get(no) ?? [];
  const name = `QuestionAnswer[${no}][value]`;
  const { rows = [], choices = [] } = question;
  const select = (row: number, options: readonly string[], valueOf = (index: number) => String(index + 1)) => {
    if (question.scripted) return `<mobile-select-box name="${name}[]" options="${options.join(',')}" not_yet_label="${NOT_ANSWERED}"></mobile-select-box>`;
    const all = [[NOT_ANSWERED, NOT_ANSWERED], ...options.map((label, index) => [valueOf(index), label])];
    return `<select name="${name}[]">${all.map(([value, label]) => `<option value="${value}"${saved[row] === value ? ' selected' : ''}>${label}</option>`).join('')}</select>`;
  };
  const tableRows = (cells: (row: FakeQuestion['rows'] & object, index: number) => string) => rows.map((_, index) => cells(rows, index)).join('\n');
  switch (question.style) {
    case 'radio':
    case 'checkbox':
    // ここから 4 つは実物が無い。名前から推し量った形で、未確認。
    case 'tfcheckbox':
    case 'level':
    case 'line':
    case 'kakuu': {
      const multiple = question.style.endsWith('checkbox');
      const lines = choices.map((label, index) => {
        const value = String(index + 1);
        const id = `${no}_${value}`;
        const input = multiple
          ? `<input id="${id}" class="bkwhite" type="checkbox" name="${name}[]" value="${value}"${saved.includes(value) ? ' checked' : ''}>`
          : `<input id="${id}" class="bkwhite" type="radio" name="${name}" value="${value}"${saved[0] === value ? ' checked' : ''} onclick="javascript:textClear('QuestionAnswer[${no}][text]')">`;
        return `<tr><th class="prefix"><label for="${id}">${value}.</label></th><td align="right" valign="top">${input}</td><td class="option-label${multiple ? 's' : ''}"><label for="${id}">${escapeHtml(label)}</label></td></tr>`;
      });
      return `<table class="seloptions"><tbody>${lines.join('\n')}</tbody></table>`;
    }
    case 'ordinal':
      return `<table class="selcomplex"><tbody>${tableRows(
        (all, index) => `<tr><th>(${index + 1})</th><td>${select(index, all.map((_, order) => String(order + 1).padStart(2, '0')))}</td><td>${all[index]!.label}</td><td></td></tr>`
      )}</tbody></table>`;
    case 'matching':
      return `<table class="selcomplex"><tbody>${tableRows(
        (all, index) => `<tr><th>(${index + 1})</th><td>${all[index]!.label}</td><td>&gt;</td><td>${select(index, all[index]!.options ?? [])}<br></td></tr>`
      )}</tbody></table>`;
    case 'dropdown':
      return `<table class="selcomplex"><tbody>${tableRows((all, index) => `<tr><th>(${index + 1})</th><td>${select(index, all[index]!.options ?? [])}<br></td></tr>`)}</tbody></table>`;
    case 'wordinput':
    // numberinput の実物は無い。未確認。
    case 'numberinput':
      return `<table class="wordinput"><tbody>${tableRows(
        (_, index) => `<tr><td class="prefix">(${index + 1})</td><td class="inputField"><input type="text" name="${name}[]" value="${escapeHtml(saved[index] ?? '')}" size="110" maxlength="500" autocomplete="OFF" class="LangKeyboad"><br></td></tr>`
      )}</tbody></table>`;
    // 表形式の実物は無い。項目名も含めて未確認。
    case 'matrix':
    case 'rubric':
      return `<table class="qstnmatrix"><tbody>${tableRows(
        (all, index) =>
          `<tr><th>${all[index]!.label}</th>${(all[index]!.options ?? []).map((label, option) => `<td><label><input type="radio" name="${name}[${index}]" value="${option + 1}"${saved[index] === String(option + 1) ? ' checked' : ''}>${label}</label></td>`).join('')}</tr>`
      )}</tbody></table>`;
    case 'text': {
      // textarea の実物は無い。クラスと属性は JavaScript から分かるが、項目名は未確認。
      const id = `text_${no}`;
      return `<textarea id="${id}" class="inputcounter" name="QuestionAnswer[${no}][${question.textName ?? 'text'}]" rows="10" cols="80" data-min-length="${question.minLength ?? 0}" data-max-length="${question.maxLength ?? 0}">
${escapeHtml(saved[0] ?? '')}</textarea><div id="${id}_info"><span class="message1"></span><span class="message2"></span></div>
<input type="button" id="saveButton_${id}" name="saveanswer" value="回答を保存" onclick="submitCheckText(${no})">`;
    }
    case 'report':
      return uploadReportField(run, question.report!, no);
    default:
      throw new Error(`架空のサーバーが知らない style: ${question.style}`);
  }
}

/** 経路 A の、ファイルの欄の名前。 */
export const fileFieldName = (no: number): string => `QuestionAnswer_${no}_file`;

/**
 * レポートの経路 A。形は、送る前の実物 1 件に合わせた。形式と大きさの制限は文にしかなく、本当の上限は MAX_FILE_SIZE より小さい。
 * 提出済みのときと、送った後の画面は未確認。sendReport の第 2 引数が true になることだけを根拠にし、ほかの印は出さない。
 * 形式が 2 つ以上のときの区切りと、制限が無いときの形も未確認。
 */
function formReportField(run: FakeRun, { types, maxBytes }: FakeReport, no: number): string {
  const name = fileFieldName(no);
  return `<fieldset id="QF_${no}"><TABLE><TR><TD align=right>
<span id='file${name}'><input type="hidden" name="QuestionAnswer[${no}][style]" value="report"><input type="hidden" name="QuestionAnswer[${no}][value]" value='${name}'><INPUT type="file" name = "${name}"></span></TD></TR><TR><TD align=right>
  <div id="loading${name}" style="display:none" ><br><img src="/webclass/images/loading.gif" alt="loading"/><br><br>Uploading...<br><br></div>
  <div id="submitReport${name}"><INPUT name='report_upload' type='button' value='レポート提出' onclick="sendReport('${name}', ${run.reports.has(no)})"><p class='tips'>最大アップロードファイルサイズ: <b>${maxBytes / 1024 ** 2} MB</b></p>                </div>
  ${types.length === 0 ? '' : `<p class='tips'>指定された型式のファイルのみ受け付けます -> <b>${types.join(', ')}</b></p>`}</TD></TR></TABLE></fieldset>`;
}

/** レポートの経路 B の実物は無い。要素と属性の名前は JavaScript にあるもの、並びは未確認。 */
function uploadReportField(run: FakeRun, { types, maxBytes, allowsMultiple }: FakeReport, no: number): string {
  const submitted = run.reports.get(no);
  const [date, time] = submitted?.submittedAt.split(' ') ?? [];
  const data = submitted ? `<div class="answerData" data-file="${escapeHtml(submitted.fileName)}" data-date="${date}" data-time="${time}"></div>` : '';
  return `<div class="d-and-d-upload" id="upload_${no}" data-qnum="${no}" data-size-limit="${maxBytes}" data-type-limit="${types.join(',')}" data-allow-multiple="${allowsMultiple ? 1 : 0}">${data}</div>`;
}

/** 終了の前の確認の画面。CSS と関数の名前しか分かっておらず、並びと文は未確認。 */
export function confirmPage(run: FakeRun, time: Timing): string {
  const hidden: [string, string][] = [
    ['timer', String(Math.floor(time.now / 1000))],
    ['QstnSession[s]', '1'],
    ['page', String(run.page)],
    ['MAX_FILE_SIZE', '314572800']
  ];
  run.shown = { hidden, questions: [], confirming: true };
  const unanswered = run.quiz.questions.map((_, index) => index + 1).filter(no => !isAnswered(run, no));
  const note = run.quiz.confirmNote === undefined ? '' : `<div class="warningReport">${escapeHtml(run.quiz.confirmNote)}</div>`;
  return htmlDocument(
    '-',
    configScripts(run, time),
    `<body><form name="answer_form" method="POST" enctype="multipart/form-data" autocomplete="off"><input type="hidden" name="sendCmd">
${hiddenInputs(hidden)}
<table id="QstnEndConfirm"><tbody><tr><td>${unanswered.length === 0 ? '終了してよろしいですか？' : `<div class="warningReport">未回答の設問があります: ${unanswered.join(', ')}</div>`}${note}</td></tr>
<tr><td><input id="ContinueQstnBtn" type="button" value="設問に戻る" onclick="backToQuestion()">
<button id="GradeBtn" name="grade" type="button" onclick="gradeAndClose()">${gradeLabel(run)}</button></td></tr></tbody></table></form></body>`
  );
}

/** 終わった後や、続けられないときの画面。answer_form が無い。 */
export function messagePage(kind: 'succeeded' | 'failed' | 'warning' | 'notice', title: string, body = ''): string {
  return htmlDocument('WebClass', '', `<body><h3 class="${kind}">${escapeHtml(title)}</h3>\n${body}</body>`);
}

/** 採点の後の画面。文は公開のコードと同じで、点数の並びは未確認。正解の列には目立つ文字を入れてある。 */
export function finishedPage(run: FakeRun): string {
  if (!run.quiz.showsResult) return messagePage('succeeded', '登録は完了しました');
  const { score, points } = scoreOf(run);
  const rows = run.quiz.questions.map(
    (question, index) => `<tr><th>問${index + 1}</th><td>${isCorrect(run, index + 1) ? '○' : '×'}</td><td class="correct">${LEAK}した正解 ${escapeHtml((question.answer ?? []).join(' '))}</td></tr>`
  );
  return messagePage(
    'succeeded',
    '登録は完了しました',
    `<div class="resultsection"><dl class="resultdata"><dt>得点</dt><dd>${score}/${points}</dd></dl></div>
<table class="qstnmatrix"><thead><tr><th>問</th><th>結果</th><th>正解</th></tr></thead><tbody>${rows.join('\n')}</tbody></table>`
  );
}

export function scoreOf(run: FakeRun): { score: number; points: number } {
  const points = run.quiz.questions.map(question => question.points ?? 1);
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  return { score: sum(points.filter((_, index) => isCorrect(run, index + 1))), points: sum(points) };
}
