// In-browser AVR compile (Uno/Nano, Mega 2560, Leonardo) with avr-gcc built for WebAssembly: no compile service.
// Assets (static/avr-wasm, built by the GUI's scripts/fetch-avr-wasm.sh and build-avr-assets.js) are served from
// window.OPENBLOCK_AVR_WASM_URL or static/avr-wasm/ next to the page.
// Only sketches that use the precompiled libraries are built here; anything else returns null so the caller falls
// back to the compile service.
const staticUrl = require('./static-url');

// Boards the browser can build, with the chip whose precompiled core and libraries they use
// (static/avr-wasm/assets/chips/<chip>, made by the GUI's scripts/build-avr-assets.js).
// `byDefault` stays false until a board passed the differential test against arduino-cli and a real-board check;
// localStorage 'openblock.localCompile' = '1' / '0' forces it on / off (admin).
const BOARDS = [
    {name: 'Uno and Nano', re: /^arduino:avr:(uno|nano)(:|$)/, chip: 'atmega328p', byDefault: false},
    {name: 'Mega 2560', re: /^arduino:avr:mega:cpu=atmega2560$/, chip: 'atmega2560', byDefault: false},
    {name: 'Leonardo', re: /^arduino:avr:leonardo$/, chip: 'atmega32u4', byDefault: false}
];
// Headers the browser build always has: Arduino's core, avr-libc and the C library. The precompiled libraries come
// from the chip's chip.json.
const CORE_HEADERS = ['Arduino.h'];
const SYSTEM_HEADER =
    /^(avr\/[\w.]+|util\/[\w.]+|(math|stdlib|string|stdint|stdio|ctype|stdbool|limits|inttypes|stddef|stdarg)\.h)$/;

const boardFor = opt => typeof opt.fqbn === 'string' && BOARDS.find(b => b.re.test(opt.fqbn));

const enabled = opt => {
    const board = boardFor(opt);
    if (!board) return false;
    try {
        const flag = localStorage.getItem('openblock.localCompile');
        if (flag === '1') return true;
        if (flag === '0') return false;
    } catch (e) { /* storage unavailable */ }
    return board.byDefault;
};

// ponytail: arduino-cli's prototype generation is not reproduced; sketches that need it fail here and fall back.
// `libraryHeaders` (names from chip.json) says which library headers are precompiled; without it only the core is
// known, which is what the quick check before loading the chip's data uses.
const usesOnlyKnownLibraries = (code, libraryHeaders = []) =>
    (code.match(/^\s*#\s*include\s*.*$/gm) || []).every(l => {
        const m = l.match(/#\s*include\s*<([\w./]+)>/);
        if (!m) return false;
        const name = m[1].split('/').pop();
        return CORE_HEADERS.indexOf(m[1]) !== -1 || SYSTEM_HEADER.test(m[1]) || libraryHeaders.indexOf(name) !== -1;
    });
const canBuildLocally = (code, opt, libraryHeaders = null) => {
    if (!boardFor(opt)) return false;
    if (libraryHeaders === null) return !/^\s*#\s*include\s*"/m.test(code);
    return usesOnlyKnownLibraries(code, libraryHeaders);
};

const chipHeaders = {};
const loadHeaders = async (base, chip) => { // eslint-disable-line require-await
    if (!chipHeaders[chip]) {
        chipHeaders[chip] = fetch(`${base}assets/chips/${chip}/chip.json`).then(r => r.json())
            .then(cfg => [].concat(...Object.keys(cfg.libraries).map(n => cfg.libraries[n].headers)));
    }
    return chipHeaders[chip];
};

// One build per Worker so a crash or a stuck build never leaves state behind; the WebAssembly tools run off the
// main thread.
let nextId = 1;
const buildInWorker = (base, request) => new Promise((resolve, reject) => {
    const worker = new Worker(`${base}worker.mjs`, {type: 'module'});
    let timer = null;
    const finish = (fn, value) => {
        clearTimeout(timer);
        worker.terminate();
        fn(value);
    };
    timer = setTimeout(() => finish(reject, new Error('the browser build took too long')), 90000);
    worker.addEventListener('message', e => {
        if (e.data.ok) finish(resolve, e.data.result);
        else finish(reject, new Error(e.data.error.message));
    }, {once: true});
    worker.addEventListener('error', e => finish(reject, new Error(e.message || 'the build worker failed')),
        {once: true});
    worker.postMessage(Object.assign({id: nextId++}, request));
});

/**
 * @param {string} code - generated Arduino sketch.
 * @param {object} opt - device option (fqbn).
 * @param {Function} log - progress logger.
 * @param {boolean} force - build here even when the board is not switched on by default (cloud unavailable).
 * @return {Promise<?object>} {'code.ino.hex': base64}, or null when this sketch/board needs the service.
 */
const compileLocal = async (code, opt, log, force = false) => {
    if (!(force || enabled(opt)) || !canBuildLocally(code, opt)) return null;
    const base = (typeof window !== 'undefined' && window.OPENBLOCK_AVR_WASM_URL) || staticUrl('avr-wasm/');
    // Every include must be a header this chip has precompiled; otherwise go straight to the cloud.
    if (!usesOnlyKnownLibraries(code, await loadHeaders(base, boardFor(opt).chip))) return null;
    log('Compiling in the browser...\n');
    const source = /#\s*include\s*<Arduino\.h>/.test(code) ? code : `#include <Arduino.h>\n${code}`;
    const result = await buildInWorker(base, {source, chip: boardFor(opt).chip, assetsBase: base});
    if (!result.fitsTarget) throw new Error('the program is too big for the browser build');
    log(`Build finished in the browser (${result.flashBytes} bytes).\n`);
    return {'code.ino.hex': btoa(result.hex)};
};

module.exports = {compileLocal, canBuildLocally};
