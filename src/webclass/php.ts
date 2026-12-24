import { layoutChanged } from '../errors.ts';

export type PhpValue = string | number | boolean | null | Map<string | number, PhpValue>;

const MAX_DEPTH = 100;

/** PHP の serialize 形式を読む。文字列の長さはバイト数なので、Buffer のまま数える。オブジェクトも配列と同じ Map にする。 */
export function unserialize(data: Buffer): PhpValue {
  let at = 0;
  // 中身は利用者の教材なので、誤りの文には位置だけを出す。
  const fail = () => layoutChanged(`PHP の serialize 形式の値 (${at} バイト目)`);

  const until = (mark: string): string => {
    const end = data.indexOf(mark, at);
    if (end < 0) throw fail();
    const text = data.toString('latin1', at, end);
    at = end + mark.length;
    return text;
  };
  const expect = (mark: string): void => {
    if (data.toString('latin1', at, at + mark.length) !== mark) throw fail();
    at += mark.length;
  };
  const integer = (mark: string): number => {
    const text = until(mark);
    if (!/^-?\d+$/.test(text)) throw fail();
    return Number(text);
  };
  const quoted = (): string => {
    const length = integer(':');
    expect('"');
    const end = at + length;
    if (length < 0 || end > data.length) throw fail();
    const text = data.toString('utf8', at, end);
    at = end;
    expect('"');
    return text;
  };
  // 件数が大きすぎても、1 件ごとに必ず先へ進むか止まるので、終わらないことはない。
  const entries = (depth: number): Map<string | number, PhpValue> => {
    const size = integer(':');
    expect('{');
    const map = new Map<string | number, PhpValue>();
    for (let index = 0; index < size; index++) {
      const key = value(depth);
      if (typeof key !== 'string' && typeof key !== 'number') throw fail();
      map.set(key, value(depth));
    }
    expect('}');
    return map;
  };
  const value = (depth: number): PhpValue => {
    if (depth > MAX_DEPTH) throw fail();
    const type = data.toString('latin1', at, at + 2);
    switch (type) {
      case 'N;':
        at += 2;
        return null;
      case 'b:':
        at += 2;
        return integer(';') === 1;
      case 'i:':
        at += 2;
        return integer(';');
      case 'd:':
        at += 2;
        return Number(until(';'));
      case 's:': {
        at += 2;
        const text = quoted();
        expect(';');
        return text;
      }
      case 'a:':
        at += 2;
        return entries(depth + 1);
      case 'O:':
        at += 2;
        quoted();
        expect(':');
        return entries(depth + 1);
      case 'r:':
      case 'R:':
        // ほかの値への参照。使う項目では見ていないので、たどらない。
        at += 2;
        until(';');
        return null;
      default:
        throw fail();
    }
  };
  return value(0);
}
