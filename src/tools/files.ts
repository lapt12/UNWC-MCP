import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { AppContext } from '../context.ts';
import { resolveSaveDirectory } from '../http/files.ts';
import { downloadAttachment } from '../webclass/attachments.ts';
import { downloadSubmission } from '../webclass/submissions.ts';
import { registerTool } from './support.ts';

/** webclass_download_file */
export function registerFileTools(server: McpServer, ctx: AppContext): void {
  registerTool(
    server,
    ctx,
    'webclass_download_file',
    {
      title: 'ファイルの保存',
      description:
        '資料の PDF、HTML、添付、マイレポートの提出物と添削、メッセージの添付を、パソコンに保存する。ほかの道具が返した WebClass のファイルの URL と、webclass_list_submissions の ref だけを受け付ける。' +
        '掲示板、タイムライン、お知らせの添付は、URL の形が対応していれば保存できる。' +
        'HTML は文字コードを UTF-8 にそろえて保存し、中で使う画像などは保存しない。' +
        `保存先は ${ctx.config.downloadDir} の下。同じ名前のファイルがあれば、上書きせずに名前を変える。`,
      input: z.strictObject({
        url: z.string().min(1).max(4000).describe('ほかの道具が返したファイルの URL か、webclass_list_submissions の ref'),
        save_dir: z.string().min(1).max(500).optional().describe('保存先の下に作るフォルダーの相対パス (例: 架空学/第1回)。省くと保存先の直下'),
        file_name: z.string().min(1).max(500).optional().describe('保存する名前。拡張子も付ける。省くと WebClass での名前 (資料の本体では、意味の無い英数字)')
      }),
      output: z.object({
        path: z.string().describe('保存したファイルの絶対パス'),
        size: z.number().describe('バイト数'),
        content_type: z.string()
      }),
      // WebClass に跡は残さないが、パソコンにファイルを作るので read にしない。
      effect: 'trace'
    },
    async ({ url, save_dir, file_name }) => {
      const directory = await resolveSaveDirectory(ctx.config.downloadDir, save_dir);
      const target = { directory, fileName: file_name };
      const saved = url.startsWith('submission:')
        ? await downloadSubmission(ctx.info, url, target)
        : await downloadAttachment(ctx.material, ctx.config, url, target);
      return { data: { path: saved.path, size: saved.size, content_type: saved.contentType } };
    }
  );
}
