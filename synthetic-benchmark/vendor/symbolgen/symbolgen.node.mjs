/*
 * SymbolGen high-level ESM API for Node.js.
 *
 * Selected automatically through the package `node` export condition; the API is identical to
 * `symbolgen.mjs`. Unlike the browser entry, `SymbolGen.init()` reads the packaged
 * `symbolgen_bg.wasm` from disk with `node:fs` instead of fetching a URL.
 *
 *   import { SymbolGen } from 'symbolgen';
 *   const sg = await SymbolGen.init();
 *   const png = sg.toPng({ symbology: 'qrcode', text: 'HELLO', scale: 8 });
 */
import { readFile } from 'node:fs/promises';
import init from './symbolgen.js';
import { SymbolGen as BaseSymbolGen, SymbolGenSymbol } from './symbolgen.mjs';

const DEFAULT_WASM_URL = new URL('./symbolgen_bg.wasm', import.meta.url);

function toError(e) {
  if (e instanceof Error) return e;
  if (e && e.message) return new Error(e.message);
  return new Error(String(e));
}

export class SymbolGen extends BaseSymbolGen {
  static async init(options) {
    const opts = options || {};
    try {
      let source = opts.wasmPath !== undefined ? opts.wasmPath : opts.wasmUrl;
      if (source === undefined) {
        source = await readFile(DEFAULT_WASM_URL);
      } else if (typeof source === 'string') {
        if (!/^https?:\/\//i.test(source)) {
          source = await readFile(source.startsWith('file:') ? new URL(source) : source);
        }
      } else if (source instanceof URL) {
        source = await readFile(source);
      }
      await init({ module_or_path: source });
    } catch (e) {
      throw toError(e);
    }
    return new SymbolGen();
  }
}

export { SymbolGenSymbol };
export default SymbolGen;
