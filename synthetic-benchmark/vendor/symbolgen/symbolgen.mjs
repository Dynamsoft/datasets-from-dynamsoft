/*
 * SymbolGen high-level ESM API for the browser (native ES module, no bundler required).
 *
 *   import { SymbolGen } from './vendor/symbolgen/symbolgen.mjs';
 *   const sg = await SymbolGen.init({ wasmUrl: './vendor/symbolgen/symbolgen_bg.wasm' });
 *   const png = sg.toPng({ symbology: 'qrcode', text: 'HELLO', scale: 8 });
 */
import init, * as wasm from './symbolgen.js';

function toError(e) {
  if (e instanceof Error) return e;
  if (e && e.message) return new Error(e.message);
  return new Error(String(e));
}

/**
 * Serialises a request for the wasm layer. `bytes` may be given as a Uint8Array (or any
 * ArrayBuffer view / ArrayBuffer) and is converted to the plain JSON array the engine expects,
 * so binary QR payloads do not have to be materialised by the caller.
 */
function toJson(request) {
  if (!request || typeof request !== 'object' || request.bytes == null || Array.isArray(request.bytes)) {
    return JSON.stringify(request);
  }
  const b = request.bytes;
  let list;
  if (b instanceof ArrayBuffer) {
    list = Array.from(new Uint8Array(b));
  } else if (ArrayBuffer.isView(b)) {
    list = Array.from(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
  } else {
    list = b;
  }
  return JSON.stringify(Object.assign({}, request, { bytes: list }));
}

function withRender(request, renderOptions) {
  const merged = Object.assign({}, request, renderOptions || {});
  return toJson(merged);
}

export class SymbolGenSymbol {
  constructor(request) {
    this.request = Object.assign({}, request);
    this.freed = false;
  }

  structure() {
    if (this.freed) throw new Error('Symbol handle has been freed');
    try {
      return JSON.parse(wasm.encode_json(toJson(this.request)));
    } catch (e) {
      throw toError(e);
    }
  }

  renderRgba(renderOptions) {
    if (this.freed) throw new Error('Symbol handle has been freed');
    try {
      return wasm.render_rgba(withRender(this.request, renderOptions));
    } catch (e) {
      throw toError(e);
    }
  }

  toPng(renderOptions) {
    if (this.freed) throw new Error('Symbol handle has been freed');
    try {
      return wasm.render_png(withRender(this.request, renderOptions));
    } catch (e) {
      throw toError(e);
    }
  }

  toSvg(renderOptions) {
    if (this.freed) throw new Error('Symbol handle has been freed');
    try {
      return wasm.render_svg(withRender(this.request, renderOptions));
    } catch (e) {
      throw toError(e);
    }
  }

  matrix(renderOptions) {
    if (this.freed) throw new Error('Symbol handle has been freed');
    try {
      const m = wasm.module_matrix(withRender(this.request, renderOptions));
      return { width: m.width, height: m.height, modules: m.modules };
    } catch (e) {
      throw toError(e);
    }
  }

  free() {
    this.freed = true;
  }
}

export class SymbolGen {
  static async init(options) {
    const opts = options || {};
    try {
      if (opts.wasmUrl) {
        await init({ module_or_path: opts.wasmUrl });
      } else {
        await init();
      }
    } catch (e) {
      throw toError(e);
    }
    return new SymbolGen();
  }

  get version() {
    return wasm.version();
  }

  listSymbologies() {
    return JSON.parse(wasm.list_symbologies());
  }

  encode(request) {
    return new SymbolGenSymbol(request);
  }

  toPng(request) {
    try {
      return wasm.render_png(toJson(request));
    } catch (e) {
      throw toError(e);
    }
  }

  toRgba(request) {
    try {
      return wasm.render_rgba(toJson(request));
    } catch (e) {
      throw toError(e);
    }
  }

  toSvg(request) {
    try {
      return wasm.render_svg(toJson(request));
    } catch (e) {
      throw toError(e);
    }
  }

  matrix(request) {
    try {
      const m = wasm.module_matrix(toJson(request));
      return { width: m.width, height: m.height, modules: m.modules };
    } catch (e) {
      throw toError(e);
    }
  }

  payloadProfiles() {
    return JSON.parse(wasm.payload_profiles());
  }

  validatePayload(profile, fields) {
    return JSON.parse(wasm.payload_validate(profile, JSON.stringify(fields)));
  }

  buildPayload(profile, fields) {
    try {
      return wasm.payload_build(profile, JSON.stringify(fields));
    } catch (e) {
      throw toError(e);
    }
  }

  parsePayload(profile, rawText) {
    return JSON.parse(wasm.payload_parse(profile, rawText));
  }

  applyFix(fields, fix) {
    return JSON.parse(wasm.payload_apply_fix(JSON.stringify(fields), JSON.stringify(fix)));
  }

  expectedFields(profile, fields) {
    return JSON.parse(wasm.payload_expected(profile, JSON.stringify(fields)));
  }

  templateCatalog() {
    return JSON.parse(wasm.template_catalog());
  }

  markCatalog() {
    return JSON.parse(wasm.mark_catalog());
  }

  renderTemplate(template, request) {
    const req = JSON.stringify(request || {});
    try {
      const result = JSON.parse(wasm.template_meta(template, req));
      result.png = wasm.template_png(template, req);
      return result;
    } catch (e) {
      throw toError(e);
    }
  }

  renderMark(kind, request) {
    const req = JSON.stringify(request || {});
    try {
      const result = JSON.parse(wasm.mark_meta(kind, req));
      result.png = wasm.mark_png(kind, req);
      return result;
    } catch (e) {
      throw toError(e);
    }
  }

  renderArtQr(request) {
    const req = JSON.stringify(request || {});
    try {
      const result = JSON.parse(wasm.art_qr_meta(req));
      result.png = wasm.art_qr_png(req);
      return result;
    } catch (e) {
      throw toError(e);
    }
  }
}

export default SymbolGen;
