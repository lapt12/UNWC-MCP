import type { FakeContent } from './data.ts';
import { infoFramePage } from './attempt/pages.ts';
import { acs, escapeHtml, html, isOpening, isStart, jumpTo, pageJump } from './http.ts';
import type { FakeReply, FakeRequest } from './http.ts';
import type { FakeState } from './state.ts';

/**
 * 資料か掲示板を開く流れ。種類は呼ぶ側で確かめる。
 * 開くと PC 用の frameset に着く。その script が、幅の狭い端末だけを、スマートフォン用の画面へ移す。
 * 資料の frameset は、webclass-cli (MIT、https://github.com/virtual-ict-lab/webclass-cli) の試験用の HTML を参考にした。掲示板でも同じかは未確認。
 */
export function openReadable(request: FakeRequest, state: FakeState, content: FakeContent, screens: { frame: string; mobile: string }): FakeReply | undefined {
  const { method, path, query, session } = request;
  const { waiting, allowed } = state.attempt;
  const common = `set_contents_id=${content.id}&language=JAPANESE&rnd=${acs().slice(0, 5)}&content_mode=i`;
  const start = () => {
    content.execCount = (content.execCount ?? 0) + 1;
    return jumpTo(`${screens.frame}?${common}&acs_=${acs()}`);
  };

  if (isOpening(request)) {
    session.lastMaterialId = content.id;
    // 説明文か条件のある教材は、利用回数を増やさずに説明画面で止まる。
    if (!content.description && !content.absolute && !content.restrict) return start();
    waiting.set(session.id, content.id);
    return jumpTo(`show_frame.php?set_contents_id=${content.id}&language=JAPANESE&acs_=${acs()}`);
  }
  if (method === 'GET' && path === '/webclass/show_frame.php') return html(infoFramePage(content.id));
  if (isStart(request)) {
    if (waiting.get(session.id) === content.id) allowed.set(session.id, content.id);
    return jumpTo(`/webclass/do_contents.php?${common}&start_from_show_info=true&acs_=${acs()}`);
  }
  if (method === 'GET' && path === '/webclass/do_contents.php' && query.has('start_from_show_info')) {
    const isAllowed = allowed.get(session.id) === content.id;
    allowed.delete(session.id);
    return isAllowed ? start() : pageJump();
  }
  if (method === 'GET' && path === `/webclass/${screens.frame}`) return html(contentFramePage(common, screens.mobile));
  return undefined;
}

function contentFramePage(query: string, mobile: string): string {
  const escaped = escapeHtml(query);
  return `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Frameset//EN" "http://www.w3.org/TR/html4/frameset.dtd">
<html lang="ja">
<head>
    <script src="/webclass/js/jquery/jquery-1.9.1.min.js"></script>
    <script>
        function showTOC() {
            var elem = document.getElementById('naviFrameSet');
            elem.cols = '25%,75%';
        }
    </script>
            <script>
            if($(window).width() < 767) {
                location.href='${mobile}?${query}&content_mode=t&acs_=${acs()}';
            }
            $(document).ready(function() {
            });
        </script>
    <title>WebClass    </title>
</head>
<FRAMESET ROWS='55,*' BORDER='0' FRAMESPACING='0' FRAMEBORDER='0'>
    <FRAME src='title_simple.php?${escaped}' Name = 'webclass_title' scrolling=no noresize>
    <FRAMESET id='naviFrameSet' cols='0%,100%' frameborder='1' border='0' framespacing='0'>
        <FRAME src='txtbk_show_chapter.php?${escaped}' Name = 'webclass_chapter' noresize>
        <FRAME src='txtbk_show_text.php?${escaped}' Name = 'webclass_content' noresize>
    </FRAMESET>
</FRAMESET>
</html>`;
}
