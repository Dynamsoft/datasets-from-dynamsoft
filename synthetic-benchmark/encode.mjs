import { createReadStream } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { SymbolGen } from './vendor/symbolgen/symbolgen.node.mjs';

// SymbolGen ships as a local Node build in vendor/symbolgen/ (pure WebAssembly,
// no install step). init() reads symbolgen_bg.wasm from the same folder.
const sg = await SymbolGen.init();

const input = createInterface({ input: createReadStream(process.argv[2]), crlfDelay: Infinity });
for await (const line of input) {
    if (!line.trim()) continue;
    const sample = JSON.parse(line);
    const symbols = [];
    for (const { encoder, text, options } of sample.symbols) {
        const png = sg.toPng({
            symbology: encoder, text, scale: 4, backgroundcolor: 'ffffff', ...options,
        });
        symbols.push(Buffer.from(png).toString('base64'));
    }
    if (!process.stdout.write(`${JSON.stringify(symbols)}\n`)) {
        await once(process.stdout, 'drain');
    }
}
