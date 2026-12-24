import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** UNWC_DEBUG_DIR に応答の HTML を順に保存する。画面が変わったときの調査に使う。 */
export class DebugRecorder {
  readonly #directory: string | undefined;
  #count = 0;

  constructor(directory: string | undefined) {
    this.#directory = directory;
  }

  async save(session: string, method: string, url: URL, html: string, secrets: readonly string[]): Promise<void> {
    if (this.#directory === undefined) return;
    const number = String(++this.#count).padStart(4, '0');
    const page = url.pathname.replace(/^\/webclass\//, '').replace(/[^\w.-]+/g, '_').slice(0, 80);
    // 値は、属性や JSON の中では別の書き方になる。
    const spellings = secrets.flatMap(secret => [secret, escapeHtml(secret), encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]);
    const text = spellings.filter(secret => secret !== '').reduce((masked, secret) => masked.replaceAll(secret, '***'), html);
    try {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      await writeFile(join(this.#directory, `${process.pid}-${number}-${session}-${method}-${page}.html`), text, { mode: 0o600 });
    } catch (error) {
      console.error(`unwc-mcp: 応答を保存できなかった: ${(error as Error).message}`);
    }
  }
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}
