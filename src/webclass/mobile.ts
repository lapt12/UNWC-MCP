import { UnwcError } from '../errors.ts';
import { openingUncertain } from '../http/client.ts';
import type { Page, WebClassClient } from '../http/client.ts';
import { isInfoScreen } from '../http/urls.ts';

/** PC 用の画面が、幅の狭い端末をスマートフォン用の画面へ移す script。 */
const NARROW_JUMP = /\bif\s*\(\s*\$\(\s*window\s*\)\.width\(\)\s*<=?\s*\d+\s*\)\s*\{\s*(?:window\.)?location\.href\s*=\s*(["'])([^"'\\\n]+)\1/;

/**
 * 資料と掲示板は、スマートフォン用の画面で読む。PC 用の画面は frameset で、教材の種類もページの一覧も出ない。
 * 教材を開くと PC 用の画面に着くので、その画面の script が持つ、スマートフォン用の画面の URL へ移る。無ければ、そのまま返す。
 * client.ts は、条件つきの移動なので追わない。受験は PC 用の画面で読むので、使わない。
 */
export async function toMobile(client: WebClassClient, page: Page): Promise<Page> {
  for (const [, script = ''] of page.html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script/gi)) {
    const target = NARROW_JUMP.exec(script)?.[2];
    const url = target === undefined ? null : URL.parse(target.replaceAll('&amp;', '&'), page.url);
    if (!url) continue;
    return client.get(url.href).catch((error: unknown) => {
      // 説明画面なら、まだ利用回数を使っていない。中身の画面なら、開き直すと 2 回目になる。
      const isKnown = error instanceof UnwcError && ['OPERATION_UNCERTAIN', 'BLOCKED_URL'].includes(error.code);
      if (isInfoScreen(url) || isKnown) throw error;
      throw openingUncertain(url, `開いた後の画面を取れなかった (${(error as Error).message})`, error);
    });
  }
  return page;
}
