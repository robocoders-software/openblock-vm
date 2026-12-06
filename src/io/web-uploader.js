// Link-free upload: compile on a remote service, flash from the browser (Web Serial).
// AVR boards use a minimal STK500v1 client (Optiboot / old Nano bootloader); ESP32 uses esptool-js.
// Set the hosted compilers with window.OPENBLOCK_COMPILE_URL or localStorage 'openblock.compileUrl': one URL or a
// comma-separated list tried in order. A compile service on this computer is always tried last.
// The running web upload; abortWebUpload() cancels it while compiling (flashing cannot be interrupted safely).
let active = null;
const LOCAL_COMPILE_URL = 'http://127.0.0.1:20113/compile';
const compileUrls = () => {
    let saved = null;
    try {
        saved = localStorage.getItem('openblock.compileUrl');
    } catch (e) { /* storage unavailable */ }
    // The admin Compile settings (localStorage) override the site default (window.OPENBLOCK_COMPILE_URL).
    const urls = (saved || (typeof window !== 'undefined' && window.OPENBLOCK_COMPILE_URL) || '').split(',')
        .map(u => u.trim())
        .filter(Boolean);
    if (urls.indexOf(LOCAL_COMPILE_URL) === -1) urls.push(LOCAL_COMPILE_URL);
    return urls;
};

// Compile settings as the GUI dialog shows them (the same localStorage keys the code reads).
const getCompileSettings = () => {
    const get = k => {
        try {
            return localStorage.getItem(k) || '';
        } catch (e) {
            return '';
        }
    };
    return {
        local: get('openblock.localCompile') === '1',
        urls: get('openblock.compileUrl'),
        key: get('openblock.compileKey')
    };
};
const setCompileSettings = ({local, urls, key}) => {
    const put = (k, v) => {
        try {
            if (v) localStorage.setItem(k, v);
            else localStorage.removeItem(k);
        } catch (e) { /* storage unavailable */ }
    };
    put('openblock.localCompile', local ? '1' : '');
    put('openblock.compileUrl', urls.trim());
    put('openblock.compileKey', key.trim());
};

// Run fn(url) against each compile service until one answers. fn throws an error with .retry = true when the
// service itself is unavailable (network, 5xx, busy, bad key); real build errors are thrown as they are.
const withFailover = async (fn, log = () => {}) => {
    const failures = [];
    for (const url of compileUrls()) {
        try {
            return await fn(url); // eslint-disable-line no-await-in-loop
        } catch (e) {
            if (!e.retry || (active && active.aborted)) throw e;
            failures.push(`${url}: ${e.message}`);
            log(`Compile service ${url} is unavailable (${e.message}). Trying the next one...\n`);
        }
    }
    throw Object.assign(new Error(failures.length === 1 ? failures[0].replace(/^\S+: /, '') :
        `No compile service answered. ${failures.join(' ')}`), {unreachable: true});
};
const unavailable = message => Object.assign(new Error(message), {retry: true});
// Optional shared key for a hosted compiler (ACCESS_KEY on the server).
const keyHeader = () => {
    let k = typeof window !== 'undefined' && window.OPENBLOCK_COMPILE_KEY;
    try {
        k = k || localStorage.getItem('openblock.compileKey');
    } catch (e) { /* storage unavailable */ }
    return k ? {'X-Access-Key': k} : {};
};

// Turn browser/serial/network failures into messages a student can act on.
const friendlyError = e => {
    const m = `${e.name || ''} ${e.message || e}`;
    if (/No port selected|NotFoundError|cancelled the request/i.test(m)) {
        return 'No board was selected. Plug your board in with a data cable, click Upload and pick it in the popup.';
    }
    if (/Failed to open serial port|NetworkError.*open|InvalidStateError.*open|already open/i.test(m)) {
        return 'The port is busy. Close the Arduino IDE, the Link app, other serial monitors or other tabs ' +
            'using the board, then try again.';
    }
    if (/device has been lost|device was lost|NetworkError|disconnected/i.test(m) && !/fetch/i.test(m)) {
        return 'The board was unplugged during the upload. Reconnect it and try again.';
    }
    if (/Failed to fetch|Load failed|fetch failed/i.test(m)) {
        return 'Could not reach the compile service. Is it running and reachable from this page?';
    }
    return e.message || String(e);
};

const PREBUILT_BLINK = require('./prebuilt-blink');
const {boardKey, answerChallenge} = require('./board-key');
const staticUrl = require('./static-url');
require('./serial-fallback');
const adminMode = require('./admin');
const {makeKey: makeBuildKey, get: getBuild, put: putBuild} = require('./build-cache');
const {flashK210} = require('./k210-flasher');
const {flashSamba} = require('./samba-flasher');
const {compileLocal} = require('./web-compiler');
// Upload this instead of a program to test the board and cable with a built-in blink (no compile service).
const TEST_SKETCH = '// openblock: test blink';

// The five steps every upload shows, whatever the board: generate, prepare, connect, transfer, restart.
// status: pending (note only) | active | done | unconfirmed | skipped | failed.
const makeStages = cb => {
    const send = (stage, status, detail = '') => cb.stage && cb.stage(stage, status, detail);
    const st = {
        current: null,
        note (stage, detail) {
            st.current = stage;
            send(stage, 'pending', detail);
        },
        begin (stage, detail) {
            st.current = stage;
            send(stage, 'active', detail);
        },
        done: (stage, detail) => send(stage, 'done', detail),
        warn: (stage, detail) => send(stage, 'unconfirmed', detail),
        skip: (stage, detail) => send(stage, 'skipped', detail),
        fail: (stage, detail) => send(stage, 'failed', detail)
    };
    return st;
};
const NO_STAGES = makeStages({});

// What to try when a step fails, per upload kind (see webUpload's `route`).
const RECOVERY = {
    avr: 'Unplug and re-plug the board, check the board and port you picked, then try again. If it keeps failing, ' +
        'press RESET just before clicking Upload.',
    avr109: 'Double-tap RESET quickly (the LED pulses), then upload again and pick the bootloader port.',
    dfu: 'Double-tap RESET (the LED fades) so the board shows up as a USB device, then upload again. On Windows ' +
        'the DFU driver may need installing (Zadig).',
    uf2: 'Unplug the board, hold BOOTSEL while plugging it back in so the RPI-RP2 drive appears, then upload again.',
    microbit: 'Make sure the micro:bit runs MicroPython (python.microbit.org), unplug and re-plug it, then try again.',
    esp: 'Hold the BOOT button while the upload connects and release it when writing starts. Check the cable (some ' +
        'cables only charge) and try again.',
    wifi: 'Check the board is on the same Wi-Fi, the IP address and password in Wi-Fi settings, then try again. If ' +
        'the board no longer answers, upload once over USB.',
    ble: 'Move the board close, press its reset button and try again. If it no longer shows up, upload once over USB.',
    k210: 'Unplug and re-plug the board, check the cable and the selected board, then try again. Close other ' +
        'programs that use the port.',
    samba: 'Double-tap RESET (the L LED pulses), then upload again. If the board is still not found, unplug it and ' +
        'plug it back in.',
    prepare: 'Check the compile service address in the Compile settings, or try again in a minute.'
};
const recoveryFor = (route, stage) => {
    if (stage === 'prepare') return RECOVERY.prepare;
    return RECOVERY[route] || RECOVERY.avr;
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64ToBytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

// MD5 as 32 hex chars: the update services check the image with it and authenticate with md5(key + nonce).
const md5 = input => {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const K = Array.from({length: 64}, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
    const R = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    const n = bytes.length;
    const total = ((n + 72) >> 6) << 6;
    const buf = new Uint8Array(total);
    buf.set(bytes);
    buf[n] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(total - 8, (n << 3) >>> 0, true);
    dv.setUint32(total - 4, Math.floor(n / 536870912), true);
    const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    for (let off = 0; off < total; off += 64) {
        const m = Array.from({length: 16}, (_, i) => dv.getUint32(off + (i * 4), true));
        let [a, b, c, d] = h;
        for (let i = 0; i < 64; i++) {
            let f;
            let g;
            if (i < 16) {
                f = (b & c) | (~b & d);
                g = i;
            } else if (i < 32) {
                f = (d & b) | (~d & c);
                g = ((5 * i) + 1) % 16;
            } else if (i < 48) {
                f = b ^ c ^ d;
                g = ((3 * i) + 5) % 16;
            } else {
                f = c ^ (b | ~d);
                g = (7 * i) % 16;
            }
            f = (f + a + K[i] + m[g]) >>> 0;
            a = d;
            d = c;
            c = b;
            const r = R[((i >> 4) * 4) + (i % 4)];
            b = (b + ((f << r) | (f >>> (32 - r)))) >>> 0;
        }
        h[0] = (h[0] + a) >>> 0;
        h[1] = (h[1] + b) >>> 0;
        h[2] = (h[2] + c) >>> 0;
        h[3] = (h[3] + d) >>> 0;
    }
    return h.map(w => Array.from({length: 4}, (_, k) => ((w >>> (k * 8)) & 255).toString(16).padStart(2, '0')).join(''))
        .join('');
};


const parseHex = text => {
    const bytes = [];
    let base = 0;
    text.split(/\r?\n/).forEach(line => {
        if (line[0] !== ':') return;
        const len = parseInt(line.substr(1, 2), 16);
        const addr = parseInt(line.substr(3, 4), 16);
        const type = parseInt(line.substr(7, 2), 16);
        if (type === 0) {
            for (let i = 0; i < len; i++) bytes[base + addr + i] = parseInt(line.substr(9 + (i * 2), 2), 16);
        } else if (type === 2) {
            base = parseInt(line.substr(9, 4), 16) * 16;
        }
    });
    for (let i = 0; i < bytes.length; i++) if (typeof bytes[i] === 'undefined') bytes[i] = 0xff;
    return Uint8Array.from(bytes);
};

// Compare a page read back from the board with what was written.
const checkPage = (got, chunk, off) => {
    for (let i = 0; i < chunk.length; i++) {
        if (got[i] !== chunk[i]) {
            throw new Error(`Verify failed at byte ${off + i}: the board did not keep the program. Try again.`);
        }
    }
};

class Stk500 {
    constructor (port) {
        this.port = port;
        this.buf = [];
        this.reader = port.readable.getReader();
        this.writer = port.writable.getWriter();
        this.pump = this._pump();
    }

    async _pump () {
        try {
            for (;;) {
                const {value, done} = await this.reader.read();
                if (done) break;
                this.buf.push(...value);
            }
        } catch (e) { /* port closed */ }
    }

    async read (n, timeout = 1000) {
        const end = Date.now() + timeout;
        while (this.buf.length < n) {
            if (Date.now() > end) throw new Error('Timeout waiting for the board (is the bootloader running?)');
            await sleep(5); // eslint-disable-line no-await-in-loop
        }
        return this.buf.splice(0, n);
    }

    // Send a command and expect INSYNC (0x14) ... OK (0x10), returning the payload between.
    async cmd (bytes, respLen = 0) {
        this.buf.length = 0;
        await this.writer.write(Uint8Array.from([...bytes, 0x20]));
        const r = await this.read(2 + respLen);
        if (r[0] !== 0x14 || r[r.length - 1] !== 0x10) throw new Error('STK500 protocol error');
        return r.slice(1, 1 + respLen);
    }

    async reset () {
        await this.port.setSignals({dataTerminalReady: false, requestToSend: false});
        await sleep(250);
        await this.port.setSignals({dataTerminalReady: true, requestToSend: true});
        await sleep(50);
    }

    async sync () {
        for (let i = 0; i < 10; i++) {
            try {
                await this.cmd([0x30]); // eslint-disable-line no-await-in-loop
                return;
            } catch (e) {
                await sleep(50); // eslint-disable-line no-await-in-loop
            }
        }
        throw new Error('Could not sync with the bootloader. Check the board selection and cable.');
    }

    async program (data, pageSize, onProgress, log = () => {}) {
        await this.cmd([0x50]); // enter programming mode
        for (let off = 0; off < data.length; off += pageSize) {
            const chunk = data.slice(off, off + pageSize);
            const word = off >> 1;
            await this.cmd([0x55, word & 0xff, word >> 8]); // eslint-disable-line no-await-in-loop
            // eslint-disable-next-line no-await-in-loop
            await this.cmd([0x64, chunk.length >> 8, chunk.length & 0xff, 0x46, ...chunk]);
            onProgress(Math.min(100, Math.round(((off + chunk.length) / data.length) * 100)));
        }
        log('\nVerifying...\n');
        for (let off = 0; off < data.length; off += pageSize) {
            const chunk = data.slice(off, off + pageSize);
            const word = off >> 1;
            await this.cmd([0x55, word & 0xff, word >> 8]); // eslint-disable-line no-await-in-loop
            // eslint-disable-next-line no-await-in-loop
            checkPage(await this.cmd([0x74, chunk.length >> 8, chunk.length & 0xff, 0x46], chunk.length), chunk, off);
            onProgress(Math.min(100, Math.round(((off + chunk.length) / data.length) * 100)));
        }
        await this.cmd([0x51]); // leave programming mode
    }

    // After "leave programming mode" the bootloader must stop answering: that is the sign the program took over.
    async stillBootloader () {
        await sleep(500);
        this.buf.length = 0;
        await this.writer.write(Uint8Array.from([0x30, 0x20]));
        await sleep(600);
        return this.buf[0] === 0x14 && this.buf[1] === 0x10;
    }

    async close () {
        try {
            await this.reader.cancel();
        } catch (e) { /* ignore */ }
        this.reader.releaseLock();
        this.writer.releaseLock();
        await this.pump;
        await this.port.close().catch(() => {});
    }
}

// The browser's port picker would list system ports too (macOS "cu.Bluetooth-Incoming-Port", "cu.debug-console"), and
// a board can only be one of the USB serial devices. So the picker is limited to the USB vendors of the board's
// family (from its pnpid list) and a port without a USB vendor is refused.
const vendorFilters = pnpid => {
    const ids = new Set();
    (pnpid || []).forEach(p => {
        const m = /VID_([0-9A-F]{4})/i.exec(p);
        if (m) ids.add(parseInt(m[1], 16));
    });
    return Array.from(ids, usbVendorId => ({usbVendorId}));
};
const NOT_USB = 'That is a system port, not a USB board. Pick the port that appears when you plug your board in.';
// A board the page was already allowed to use is taken without a popup when it is the only one plugged in
// (opt.ask forces the popup, for boards whose USB id changes while uploading, like the Leonardo bootloader).
const requestPort = async opt => {
    const filters = vendorFilters(opt && opt.pnpid);
    if (!(opt && opt.ask)) {
        const known = (await navigator.serial.getPorts()).filter(p => {
            const id = p.getInfo().usbVendorId;
            return id && (!filters.length || filters.some(f => f.usbVendorId === id));
        });
        if (known.length === 1) return known[0];
    }
    const port = await navigator.serial.requestPort(filters.length ? {filters} : {});
    if (!port.getInfo().usbVendorId) throw new Error(NOT_USB);
    return port;
};

const WIFI_KEY = 'openblock.wifiUpload';
// mode: how to upload (usb | wifi | ble). embed: which update service to build into programs (none | wifi | ble).
const getWifiSettings = () => {
    const base = {mode: 'usb', ssid: '', pass: '', key: '', ip: '', embed: null};
    let saved = {};
    try {
        saved = JSON.parse(localStorage.getItem(WIFI_KEY)) || {};
    } catch (e) { /* storage unavailable */ }
    const s = Object.assign(base, saved);
    if (!s.embed) s.embed = s.ssid ? 'wifi' : 'none';
    return s;
};
const setWifiSettings = settings => {
    try {
        localStorage.setItem(WIFI_KEY, JSON.stringify(settings));
    } catch (e) { /* storage unavailable */ }
};

const abortWebUpload = () => {
    if (active) {
        active.aborted = true;
        active.ac.abort();
    }
};

const compileAt = async (url, code, opt, log, ota) => {
    let res;
    try {
        res = await fetch(url, {
            signal: active && active.ac.signal,
            method: 'POST',
            headers: Object.assign({'Content-Type': 'application/json'}, keyHeader()),
            body: JSON.stringify({code, fqbn: opt.fqbn, ota, libraries: opt.libraries || [], stream: true})
        });
    } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw unavailable('could not be reached');
    }
    if (res.status === 401) throw unavailable('needs an access key (localStorage openblock.compileKey)');
    if (res.status === 429) throw unavailable('is busy, wait a minute and try again');
    if (res.status >= 500) throw unavailable(`answered ${res.status}`);
    // The service streams {queue: n} lines (1 = building now) and then the result line.
    let json = null;
    let lastQueue = 0;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    try {
        for (;;) {
            const {value, done} = await reader.read(); // eslint-disable-line no-await-in-loop
            if (done) break;
            pending += decoder.decode(value, {stream: true});
            let nl = pending.indexOf('\n');
            while (nl >= 0) {
                const line = pending.slice(0, nl);
                pending = pending.slice(nl + 1);
                nl = pending.indexOf('\n');
                if (line) {
                    const msg = JSON.parse(line);
                    if (typeof msg.queue === 'undefined') {
                        json = msg;
                    } else if (msg.queue !== lastQueue) {
                        lastQueue = msg.queue;
                        log(msg.queue > 1 ? `Waiting in the build queue: ${msg.queue - 1} ahead of you...\n` :
                            'Your build is starting...\n');
                    }
                }
            }
        }
    } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw unavailable('closed the connection');
    }
    if (!json) throw unavailable('closed the connection before finishing');
    if (!json.ok) throw new Error(`Build failed: ${json.error}`);
    log(json.cached ? 'Build finished (reused a saved build).\n' : 'Build finished.\n');
    return json.files;
};

// Where a program is built is the product's decision, not the student's:
// 1. a build made earlier on this computer, 2. the browser (boards that support it), 3. the cloud services.
// If every cloud service is down, a board the browser can build still gets built here.
// `info.where` tells the caller which one it was: 'cache' | 'browser' | 'cloud'.
const compile = async (code, opt, log, ota = null, info = {}) => {
    const key = ota ? null : await makeBuildKey(code, opt).catch(() => null); // never store credentials
    if (key) {
        const hit = await getBuild(key);
        if (hit) {
            info.where = 'cache';
            log('Reusing your last build of this program.\n');
            return hit;
        }
    }
    let files = null;
    const local = async force => {
        try {
            const out = await compileLocal(code, opt, log, force);
            if (out) info.where = 'browser';
            return out;
        } catch (e) {
            log(`Browser build did not work (${String(e.message).split('\n')[0]}).\n`);
            return null;
        }
    };
    if (!ota) files = await local(false);
    if (!files) {
        log('Compiling on the cloud compiler...\n');
        try {
            files = await withFailover(url => compileAt(url, code, opt, log, ota), log);
            info.where = 'cloud';
        } catch (e) {
            // Only "no service answered" can be rescued here; a real build error is the program's own.
            files = !ota && e.unreachable ? await local(true) : null;
            if (!files) throw e;
        }
    }
    if (key) putBuild(key, files);
    return files;
};

// RP2040/RP2350 boards: the compiled .uf2 is copied onto the RPI-RP2 drive (board in BOOTSEL mode).
// The folder picker needs the click's user activation, so it opens before compiling; cancel = plain download.
const pickUf2Drive = async log => {
    if (!window.showDirectoryPicker) return null;
    log('Select the board drive (RPI-RP2). Hold BOOTSEL while plugging the board in so the drive appears.\n');
    try {
        return await window.showDirectoryPicker({mode: 'readwrite'});
    } catch (e) {
        return null;
    }
};

// The drive's INFO_UF2.txt names the chip ("Board-ID: RPI-RP2" for RP2040, "RP2350" for Pico 2); the UF2's first
// block carries the chip family. A mismatch is silently ignored by the board, so stop here with a clear message.
const UF2_FAMILY = {0xe48bff56: 'RPI-RP2', 0xe48bff59: 'RP2350', 0xe48bff5a: 'RP2350', 0xe48bff5b: 'RP2350'};
const checkUf2Board = async (drive, bytes) => {
    let info = '';
    try {
        info = await (await (await drive.getFileHandle('INFO_UF2.txt')).getFile()).text();
    } catch (e) {
        return false;
    }
    const board = (info.match(/Board-ID:\s*(\S+)/) || [])[1];
    const want = UF2_FAMILY[new DataView(bytes.buffer, bytes.byteOffset).getUint32(28, true)];
    if (board && want && board !== want) {
        throw new Error(`This drive is a ${board} board but the selected device builds for ${want}. ` +
            'Choose the matching Pico in the device library and try again.');
    }
    return true;
};

// Once the board accepts the file it reboots and the drive disappears.
const driveGone = async drive => {
    for (let t = 0; t < 8000; t += 250) {
        try {
            await drive.getFileHandle('INFO_UF2.txt'); // eslint-disable-line no-await-in-loop
        } catch (e) {
            return true;
        }
        await sleep(250); // eslint-disable-line no-await-in-loop
    }
    return false;
};

const saveUf2 = async (drive, files, log, st = NO_STAGES) => {
    const bytes = b64ToBytes(files['code.ino.uf2']);
    let isBootsel = false;
    if (drive) {
        st.begin('connect', 'Checking the board drive');
        isBootsel = await checkUf2Board(drive, bytes);
        st.done('connect', isBootsel ? 'The drive is a Pico in BOOTSEL mode' : 'Drive chosen');
    } else {
        st.skip('connect', 'No drive chosen');
    }
    if (drive) {
        try {
            st.begin('transfer', 'Copying code.uf2');
            const file = await drive.getFileHandle('code.uf2', {create: true});
            const w = await file.createWritable();
            await w.write(bytes);
            await w.close();
            log('Copied to the board.\n');
        } catch (e) {
            // The board reboots the moment the copy finishes, which can surface as an error on close.
            if (!/state|NotFound|Invalid|gone|Network/i.test(e.name + e.message)) {
                log(`Could not write to the drive (${e.message}). Downloading the file instead.\n`);
                drive = null;
            }
        }
    }
    if (drive) {
        st.done('transfer', 'Copied. The board checks the file itself when it reboots');
        st.begin('restart', 'Waiting for the board to restart');
        const gone = isBootsel ? await driveGone(drive) : false;
        (gone ? st.done : st.warn)('restart', gone ?
            'Restarted: the board accepted the file and its drive disappeared' :
            'The drive is still there. If the program does not run, unplug and replug the board.');
        return {verified: true, restart: gone ? 'restarted' : 'unconfirmed'};
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], {type: 'application/octet-stream'}));
    a.download = 'code.uf2';
    a.click();
    log('Downloaded code.uf2. Drag it onto the RPI-RP2 drive (hold BOOTSEL while plugging the board in).\n');
    st.warn('transfer', 'Only downloaded: drag code.uf2 onto the RPI-RP2 drive yourself');
    st.skip('restart', 'Not checked');
    return {verified: false, restart: 'manual'};
};

// micro:bit runs MicroPython: write main.py through the board's raw REPL (what microfs does in Link), then restart.
const flashMicrobit = async (port, code, log, st = NO_STAGES) => {
    st.begin('connect', 'Opening the micro:bit');
    await port.open({baudRate: 115200});
    const writer = port.writable.getWriter();
    const reader = port.readable.getReader();
    let buf = '';
    const decoder = new TextDecoder('latin1');
    const readLoop = (async () => {
        try {
            for (;;) {
                const {value, done} = await reader.read(); // eslint-disable-line no-await-in-loop
                if (done) break;
                buf += decoder.decode(value, {stream: true});
            }
        } catch (e) { /* port closed */ }
    })();
    const send = text => writer.write(Uint8Array.from(text, c => c.charCodeAt(0)));
    const NOT_PYTHON = 'The micro:bit did not answer like a MicroPython board. It may be running a MakeCode or ' +
        'other program, or you picked the wrong port. Install MicroPython first (python.microbit.org, "Send to ' +
        'micro:bit"), then pick the micro:bit port again.';
    const until = async (marker, ms) => {
        for (let t = 0; !buf.includes(marker); t += 20) {
            if (t > ms) throw new Error(NOT_PYTHON);
            await sleep(20); // eslint-disable-line no-await-in-loop
        }
    };
    // Run one command in raw REPL: "OK" <stdout> \x04 <stderr> \x04 ">".
    const exec = async cmd => {
        buf = '';
        await send(`${cmd}\x04`);
        await until('OK', 3000);
        await until('\x04>', 5000).catch(() => until('\x04', 5000));
        const err = buf.split('\x04')[1];
        if (err && err.trim()) throw new Error(`The micro:bit reported: ${err.trim()}`);
        return buf.split('\x04')[0].replace(/^OK/, '').trim();
    };
    try {
        log('Connecting to the micro:bit...\n');
        await send('\r\x03\x03');
        await sleep(300);
        buf = '';
        await send('\r\x01');
        await until('raw REPL; CTRL-B to exit\r\n>', 3000);
        st.done('connect', 'MicroPython answered');
        st.begin('transfer', 'Writing main.py');
        log('Writing main.py...\n');
        const bytes = new TextEncoder().encode(code);
        await exec('f = open("main.py", "wb")');
        for (let i = 0; i < bytes.length; i += 64) {
            const lit = Array.from(bytes.slice(i, i + 64), b => `\\x${b.toString(16).padStart(2, '0')}`).join('');
            await exec(`f.write(b"${lit}")`); // eslint-disable-line no-await-in-loop
            log(`\r${Math.min(100, Math.round(((i + 64) / bytes.length) * 100))}%`);
        }
        await exec('f.close()');
        const stored = await exec('import os\nprint(os.size("main.py"))');
        if (Number(stored) !== bytes.length) {
            throw new Error(`The micro:bit stored ${stored} of ${bytes.length} bytes. Try again.`);
        }
        st.done('transfer', 'Written and the file size checked');
        st.begin('restart', 'Restarting your micro:bit');
        buf = '';
        await send('\x02\x04'); // leave raw REPL, soft reset: main.py starts
        const seen = () => /MPY|MicroPython|>>>/.test(buf);
        for (let t = 0; t < 2500 && !seen(); t += 50) await sleep(50); // eslint-disable-line no-await-in-loop
        (seen() ? st.done : st.warn)('restart', seen() ?
            'Confirmed: the micro:bit restarted and MicroPython is running your program' :
            'Reset sent, but the micro:bit did not answer. Press its reset button.');
        return {verified: true, restart: seen() ? 'confirmed' : 'unconfirmed'};
    } finally {
        await reader.cancel().catch(() => {});
        await readLoop;
        reader.releaseLock();
        writer.releaseLock();
        await port.close().catch(() => {});
    }
};

// A first reset can miss the bootloader window (slow USB-serial chips): retry once.
const resetAndSync = async stk => {
    try {
        await stk.reset();
        await stk.sync();
    } catch (e) {
        await stk.reset();
        await stk.sync();
    }
};

// Shared by the Uno/Nano/Mega flashers: reset, write, verify (inside program()), then check the program took over.
const flashStk = async (stk, port, hex, pageSize, log, st) => {
    try {
        st.begin('connect', 'Resetting the board');
        log('Resetting board...\n');
        await resetAndSync(stk);
        st.done('connect', 'The bootloader answered');
        st.begin('transfer', 'Writing');
        log('Uploading...\n');
        await stk.program(parseHex(atob(hex)), pageSize, p => log(`\r${p}%`), log);
        st.done('transfer', 'Written and read back correctly');
        st.begin('restart', 'Waiting for your program to start');
        const gone = !(await stk.stillBootloader());
        (gone ? st.done : st.warn)('restart', gone ?
            'Restarted: the bootloader handed over to your program' :
            'The bootloader still answers, so your program may not have started. Press RESET.');
        return {verified: true, restart: gone ? 'restarted' : 'unconfirmed'};
    } finally {
        await stk.close();
    }
};

const flashAvr = async (port, files, opt, log, st = NO_STAGES) => {
    st.begin('connect', 'Opening the port');
    await port.open({baudRate: opt.webUpload.baudRate});
    return flashStk(new Stk500(port), port, files['code.ino.hex'], opt.webUpload.pageSize || 128, log, st);
};

// STK500v2 (Arduino Mega 2560 "wiring" bootloader): framed messages 0x1B seq lenHi lenLo 0x0E body xor.
class Stk500v2 extends Stk500 {
    async msg (body, timeout = 2000) {
        this.buf.length = 0;
        this.seq = ((this.seq || 0) + 1) & 0xff;
        const head = [0x1b, this.seq, body.length >> 8, body.length & 0xff, 0x0e, ...body];
        await this.writer.write(Uint8Array.from([...head, head.reduce((x, y) => x ^ y, 0)]));
        const h = await this.read(5, timeout);
        if (h[0] !== 0x1b) throw new Error('STK500v2 protocol error');
        const rest = await this.read(((h[2] << 8) | h[3]) + 1, timeout);
        if (rest[1] !== 0x00) throw new Error(`The bootloader rejected a command (0x${rest[1].toString(16)})`);
        return rest;
    }

    async sync () {
        for (let i = 0; i < 10; i++) {
            try {
                await this.msg([0x01], 500); // eslint-disable-line no-await-in-loop
                return;
            } catch (e) {
                await sleep(50); // eslint-disable-line no-await-in-loop
            }
        }
        throw new Error('Could not sync with the bootloader. Check the board selection and cable.');
    }

    async stillBootloader () {
        await sleep(500);
        try {
            await this.msg([0x01], 600);
            return true;
        } catch (e) {
            return false;
        }
    }

    // Bit 31 selects extended (>128 KB) addressing, needed by the ATmega2560.
    setAddress (off) {
        const word = (off >> 1) >>> 0;
        return this.msg([0x06, 0x80 | (word >> 24), (word >> 16) & 0xff, (word >> 8) & 0xff, word & 0xff]);
    }

    async program (data, pageSize, onProgress, log = () => {}) {
        for (let off = 0; off < data.length; off += pageSize) {
            const chunk = data.slice(off, off + pageSize);
            await this.setAddress(off); // eslint-disable-line no-await-in-loop
            // eslint-disable-next-line no-await-in-loop
            await this.msg([0x13, chunk.length >> 8, chunk.length & 0xff, 0xc1, 0x0a, 0x40, 0x4c, 0x20, 0x00, 0x00,
                ...chunk], 5000);
            onProgress(Math.min(100, Math.round(((off + chunk.length) / data.length) * 100)));
        }
        log('\nVerifying...\n');
        for (let off = 0; off < data.length; off += pageSize) {
            const chunk = data.slice(off, off + pageSize);
            await this.setAddress(off); // eslint-disable-line no-await-in-loop
            // eslint-disable-next-line no-await-in-loop
            const r = await this.msg([0x14, chunk.length >> 8, chunk.length & 0xff, 0x20], 5000); // read flash
            checkPage(r.slice(2, 2 + chunk.length), chunk, off);
            onProgress(Math.min(100, Math.round(((off + chunk.length) / data.length) * 100)));
        }
        await this.msg([0x11, 0x01, 0x01]).catch(() => {}); // leave programming mode, starts the sketch
    }
}

const flashAvr2 = async (port, files, opt, log, st = NO_STAGES) => {
    st.begin('connect', 'Opening the port');
    await port.open({baudRate: opt.webUpload.baudRate});
    return flashStk(new Stk500v2(port), port, files['code.ino.hex'], opt.webUpload.pageSize, log, st);
};

// AVR109 (Arduino Leonardo/Micro "Caterina" bootloader). Its USB port only exists for ~8 s after a
// double-tap on RESET, and it is a different USB device from the sketch, so the user picks it in the popup.
class Avr109 extends Stk500 {
    async tx (bytes, respLen, timeout = 1000) {
        this.buf.length = 0;
        await this.writer.write(Uint8Array.from(bytes));
        return this.read(respLen, timeout);
    }

    async program (data, onProgress, log = () => {}) {
        const id = String.fromCharCode(...await this.tx([0x53], 7, 300)); // 'S' -> "CATERIN"
        // Leonardo/Micro answer "CATERIN"; other Caterina boards (Makey Makey) may name themselves differently.
        if (!/^[\x20-\x7e]{7}$/.test(id)) throw new Error('Not the Leonardo bootloader.');
        this.identified = true; // from here on, errors are real protocol or write errors
        await this.tx([0x50], 1); // 'P' enter programming mode
        const size = 128;
        for (let off = 0; off < data.length; off += size) {
            const chunk = data.slice(off, off + size);
            const word = off >> 1;
            await this.tx([0x41, word >> 8, word & 0xff], 1); // eslint-disable-line no-await-in-loop
            // eslint-disable-next-line no-await-in-loop
            await this.tx([0x42, chunk.length >> 8, chunk.length & 0xff, 0x46, ...chunk], 1, 3000); // 'B'lock, 'F'lash
            onProgress(Math.min(100, Math.round(((off + chunk.length) / data.length) * 100)));
        }
        log('\nVerifying...\n');
        for (let off = 0; off < data.length; off += size) {
            const chunk = data.slice(off, off + size);
            const word = off >> 1;
            await this.tx([0x41, word >> 8, word & 0xff], 1); // eslint-disable-line no-await-in-loop
            // eslint-disable-next-line no-await-in-loop
            const got = await this.tx([0x67, chunk.length >> 8, chunk.length & 0xff, 0x46], chunk.length, 3000);
            checkPage(got, chunk, off);
            onProgress(Math.min(100, Math.round(((off + chunk.length) / data.length) * 100)));
        }
        await this.tx([0x4c], 1); // 'L' leave programming mode
        await this.tx([0x45], 1).catch(() => {}); // 'E' exit the bootloader: starts the sketch
    }
}

// The bootloader's USB port disappears once the sketch starts (the board comes back as a normal device).
const bootloaderGone = async g => {
    for (let t = 0; t < 10000; t += 250) {
        const ports = await navigator.serial.getPorts(); // eslint-disable-line no-await-in-loop
        if (!ports.some(p => p.getInfo().usbProductId === g.usbProductId &&
            p.getInfo().usbVendorId === g.usbVendorId)) return true;
        await sleep(250); // eslint-disable-line no-await-in-loop
    }
    return false;
};

// After compiling, wait for the user's second double-tap: the granted bootloader port reappears.
const flashAvr109 = async (granted, files, log, st = NO_STAGES) => {
    const g = granted.getInfo();
    const data = parseHex(atob(files['code.ino.hex']));
    st.begin('connect', 'Waiting for the bootloader: double-tap RESET on the board again now');
    log('Double-tap RESET on the board again now (the LED pulses)...\n');
    let lastError = null;
    for (let t = 0; t < 40000; t += 250) {
        const ports = await navigator.serial.getPorts(); // eslint-disable-line no-await-in-loop
        const port = ports.find(p => p.getInfo().usbProductId === g.usbProductId &&
            p.getInfo().usbVendorId === g.usbVendorId);
        if (port) {
            let stk = null;
            try {
                await port.open({baudRate: 57600}); // eslint-disable-line no-await-in-loop
                stk = new Avr109(port);
                st.done('connect', 'The Leonardo bootloader answered');
                st.begin('transfer', 'Writing');
                log('Uploading...\n');
                await stk.program(data, p => log(`\r${p}%`), log); // eslint-disable-line no-await-in-loop
                st.done('transfer', 'Written and read back correctly');
                await stk.close(); // eslint-disable-line no-await-in-loop
                st.begin('restart', 'Waiting for your program to start');
                const gone = await bootloaderGone(g); // eslint-disable-line no-await-in-loop
                (gone ? st.done : st.warn)('restart', gone ?
                    'Restarted: the bootloader left and your program took over' :
                    'The bootloader is still there. Press RESET to start your program.');
                return {verified: true, restart: gone ? 'restarted' : 'unconfirmed'};
            } catch (e) {
                if (stk) await stk.close().catch(() => {}); // eslint-disable-line no-await-in-loop
                // Once the bootloader has answered, any error is real (write timeout, verify): report it as it is.
                if (stk && stk.identified) throw e;
                // Not in the bootloader yet (sketch port) or the port is not ready: keep waiting.
                lastError = e;
            }
        }
        await sleep(250); // eslint-disable-line no-await-in-loop
    }
    throw new Error('The Leonardo bootloader did not appear. Double-tap RESET quickly, then upload again.' +
        `${lastError ? ` (last error: ${lastError.message})` : ''}`);
};

const buildOrPrebuilt = async (code, opt, log, ota, info = {}) => { // eslint-disable-line require-await
    if (code !== TEST_SKETCH) return compile(code, opt, log, ota, info);
    if (!PREBUILT_BLINK[opt.fqbn]) throw new Error('The built-in test is not available for this board.');
    log('Using the built-in blink test (no compile needed).\n');
    return {'code.ino.hex': PREBUILT_BLINK[opt.fqbn]};
};

// USB DFU 1.1 (Arduino Uno R4 Minima bootloader). DFU is not a serial protocol, so this uses WebUSB.
// Control requests: DNLOAD 1, GETSTATUS 3, CLRSTATUS 4, ABORT 6. States: idle 2, dnbusy 4, dnload-idle 5, error 10.
const flashDfu = async (device, bin, log, st = NO_STAGES) => {
    st.begin('connect', 'Opening the USB device');
    await device.open();
    try {
        if (!device.configuration) await device.selectConfiguration(1);
        const n = device.configuration.interfaces[0].interfaceNumber;
        await device.claimInterface(n);
        const ctl = (request, value = 0) => ({requestType: 'class', recipient: 'interface', request, value, index: n});
        // Transfer size comes from the DFU functional descriptor (type 0x21).
        let size = 1024;
        const std = length => device.controlTransferIn(
            {requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0}, length);
        const head = new Uint8Array((await std(9)).data.buffer);
        const all = new Uint8Array((await std(head[2] | (head[3] << 8))).data.buffer);
        for (let i = 0; i + 1 < all.length && all[i] > 0; i += all[i]) {
            if (all[i + 1] === 0x21 && all[i] >= 9) size = all[i + 5] | (all[i + 6] << 8);
        }
        const status = async () => {
            const b = new Uint8Array((await device.controlTransferIn(ctl(3), 6)).data.buffer);
            return {status: b[0], wait: b[1] | (b[2] << 8) | (b[3] << 16), state: b[4]};
        };
        const settle = async done => {
            for (;;) {
                const s = await status(); // eslint-disable-line no-await-in-loop
                if (s.state === 10 || s.status !== 0) {
                    await device.controlTransferOut(ctl(4)); // eslint-disable-line no-await-in-loop
                    throw new Error('The bootloader reported an error. Double-tap RESET and try again.');
                }
                if (done(s.state)) return;
                await sleep(Math.max(s.wait, 5)); // eslint-disable-line no-await-in-loop
            }
        };
        const first = await status();
        if (first.state === 10) await device.controlTransferOut(ctl(4));
        else if (first.state !== 2) await device.controlTransferOut(ctl(6)); // abort a half-finished transfer
        st.done('connect', 'The DFU bootloader answered');
        st.begin('transfer', 'Writing');
        log('Uploading...\n');
        let block = 0;
        for (let off = 0; off < bin.length; off += size, block++) {
            // eslint-disable-next-line no-await-in-loop
            await device.controlTransferOut(ctl(1, block), bin.slice(off, off + size));
            await settle(s => s === 5); // eslint-disable-line no-await-in-loop
            log(`\r${Math.min(100, Math.round(((off + size) / bin.length) * 100))}%`);
        }
        st.done('transfer', 'Every block was accepted by the bootloader');
        st.begin('restart', 'Waiting for the board to restart');
        try {
            await device.controlTransferOut(ctl(1, block)); // zero-length block: transfer finished, board restarts
            await settle(s => s === 7 || s === 8 || s === 2);
        } catch (e) { /* the board reset and left the bus */ }
        await sleep(2000);
        const still = !navigator.usb || (await navigator.usb.getDevices())
            .some(d => d.vendorId === device.vendorId && d.productId === device.productId);
        (still ? st.warn : st.done)('restart', still ?
            'The bootloader is still on the USB bus. Press RESET to start your program.' :
            'Restarted: the bootloader left the USB bus');
        return {verified: true, restart: still ? 'unconfirmed' : 'restarted'};
    } finally {
        await device.close().catch(() => {});
    }
};

// The flash helper the K210 ISP protocol loads first (from the GUI's static folder, 66 KB).
const flashK210Board = async (port, files, opt, log, st) => {
    const url = (typeof window !== 'undefined' && window.OPENBLOCK_K210_STUB_URL) || staticUrl('k210-isp.bin');
    const res = await fetch(url);
    if (!res.ok) throw new Error('Could not load the K210 flash helper (k210-isp.bin).');
    const stub = new Uint8Array(await res.arrayBuffer());
    return flashK210(port, b64ToBytes(files['code.ino.bin']), opt.webUpload, log, st, stub);
};

// Flash layouts per chip: [address, compiled file name].
const ESP_LAYOUT = {
    esp32: [[0x1000, 'code.ino.bootloader.bin'], [0x8000, 'code.ino.partitions.bin'],
        [0xe000, 'boot_app0.bin'], [0x10000, 'code.ino.bin']],
    esp32s3: [[0x0, 'code.ino.bootloader.bin'], [0x8000, 'code.ino.partitions.bin'],
        [0xe000, 'boot_app0.bin'], [0x10000, 'code.ino.bin']],
    esp8266: [[0x0, 'code.ino.bin']]
};

// esptool-js reports the connected chip, e.g. "ESP32-D0WD-V3 (revision v3.0)" or "ESP32-S3 (QFN56)".
const chipMatches = (kind, desc) => {
    if (kind === 'esp32s3') return /^ESP32-S3/.test(desc);
    if (kind === 'esp8266') return /^ESP8266/.test(desc);
    return /^ESP32/.test(desc) && !/^ESP32-(S2|S3|C\d|H\d|P4)/.test(desc);
};
const CHIP_NAMES = {esp32: 'ESP32', esp32s3: 'ESP32-S3', esp8266: 'ESP8266'};

// A firmware image built ahead of time (static/firmwares/<dir>/), in the same {name: base64} shape the compile
// service returns, so the flasher needs no build.
const prebuiltFirmware = async (dir, kind) => {
    const files = {};
    const names = {
        uf2: 'code.ino.uf2',
        dfu: 'code.ino.bin',
        samba: 'code.ino.bin',
        k210: 'code.ino.bin',
        microbit: 'main.py'
    };
    const layout = ESP_LAYOUT[kind] || [[0, names[kind] || 'code.ino.hex']];
    await Promise.all(layout.map(async ([, name]) => {
        const res = await fetch(staticUrl(`firmwares/${dir}/${name}`));
        if (!res.ok) throw new Error(`Firmware file ${name} is missing (${res.status}).`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        files[name] = btoa(bin);
    }));
    return files;
};

// {build} of a prebuilt live firmware (static/firmwares/<dir>/manifest.json), or null when there is none.
const firmwareManifest = async dir => {
    try {
        const res = await fetch(staticUrl(`firmwares/${dir}/manifest.json`));
        return res.ok ? await res.json() : null;
    } catch (e) {
        return null;
    }
};

// One esptool-js connection; used by the upload flow and the firmware flasher dialog.
class EspSession {
    constructor (log) {
        this.log = log;
        this.loader = null;
        this.transport = null;
        this.port = null;
        this.reader = null;
    }

    // Reset the board and stream whatever it prints at 115200 baud (boot log, Serial.print output).
    async monitor (baud = 115200) {
        if (!this.port) this.port = await requestPort();
        await this.port.open({baudRate: baud});
        await this.port.setSignals({dataTerminalReady: false, requestToSend: true});
        await sleep(100);
        await this.port.setSignals({dataTerminalReady: false, requestToSend: false});
        this.log(`--- serial monitor (${baud} baud) ---\n`);
        const decoder = new TextDecoder();
        let received = 0;
        const hint = setTimeout(() => {
            if (!received) this.log('(nothing received yet: press the EN/RST button on the board)\n');
        }, 4000);
        this.reader = this.port.readable.getReader();
        try {
            for (;;) {
                const {value, done} = await this.reader.read(); // eslint-disable-line no-await-in-loop
                if (done) break;
                received += value.length;
                this.log(decoder.decode(value, {stream: true}));
            }
        } catch (e) { /* port closed */ }
        clearTimeout(hint);
        this.reader.releaseLock();
        this.reader = null;
        await this.port.close();
        this.log('\n--- monitor stopped ---\n');
    }

    async stopMonitor () {
        if (this.reader) await this.reader.cancel();
    }

    async connect (port = null) {
        // eslint-disable-next-line no-new-func
        const {ESPLoader, Transport} = await new Function('u', 'return import(u)')(staticUrl('esptool/bundle.js'));
        this.port = port || await requestPort();
        this.transport = new Transport(this.port);
        const terminal = {clean () {}, writeLine: l => this.log(`${l}\n`), write: l => this.log(l)};
        // 115200 like CodeSkool's flasher; slower than 460800 but reliable on cheap USB-serial chips.
        this.loader = new ESPLoader({transport: this.transport, baudrate: 115200, terminal});
        this.chip = String(await this.loader.main());
    }

    async erase () {
        this.log('Erasing flash...\n');
        await this.loader.eraseFlash();
        this.log('Erase done.\n');
    }

    checkChip (kind) {
        if (this.chip && !chipMatches(kind, this.chip)) {
            throw new Error(`This board is an ${this.chip.split(' ')[0]}, but the selected device is an ` +
                `${CHIP_NAMES[kind]}. Choose the matching device in the device library and try again.`);
        }
    }

    async program (files, kind) {
        const bin = n => Array.from(b64ToBytes(files[n]), c => String.fromCharCode(c)).join('');
        const fileArray = ESP_LAYOUT[kind].map(([address, name]) => ({address, data: bin(name)}));
        // ponytail: esptool-js's flash-mode/freq patching does not work on binary strings, so the image is
        // flashed as built ('keep').
        await this.loader.writeFlash({
            fileArray,
            flashSize: 'keep',
            flashMode: 'keep',
            flashFreq: 'keep',
            eraseAll: false,
            compress: true,
            calculateMD5Hash: image => md5(Uint8Array.from(image, c => c.charCodeAt(0))),
            reportProgress: (i, w, t) => this.log(`\r${Math.round((w / t) * 100)}% (file ${i + 1}/${fileArray.length})`)
        });
        this.log('\nFlash written.\n');
    }

    async reset () {
        // esptool-js's own hard reset can hang on some adapters; pulse EN (RTS) with GPIO0 (DTR) high directly.
        this.log('Restarting the board...\n');
        await this.port.setSignals({dataTerminalReady: false, requestToSend: true});
        await sleep(150);
        await this.port.setSignals({dataTerminalReady: false, requestToSend: false});
    }

    async disconnect () {
        // transport.disconnect() can wait forever on a pending read; never block the upload on it.
        if (this.transport) await Promise.race([this.transport.disconnect(), sleep(2000)]);
        this.transport = null;
        this.loader = null;
        if (this.port) await this.port.close().catch(() => {}); // free the port if the transport left it open
    }
}

// After the reset, the ESP's ROM prints a boot message at 115200 baud: seeing it proves the board restarted.
const espBootSeen = async port => {
    let text = '';
    let reader = null;
    let stop = null;
    try {
        await port.open({baudRate: 115200});
        reader = port.readable.getReader();
        const r = reader;
        stop = setTimeout(() => r.cancel().catch(() => {}), 2500);
        await port.setSignals({dataTerminalReady: false, requestToSend: true});
        await sleep(100);
        await port.setSignals({dataTerminalReady: false, requestToSend: false});
        const decoder = new TextDecoder('latin1');
        for (;;) {
            const {value, done} = await reader.read(); // eslint-disable-line no-await-in-loop
            if (done) break;
            text += decoder.decode(value, {stream: true});
        }
    } catch (e) { /* port still held by the flasher, or closed: this check is best effort */ } finally {
        clearTimeout(stop);
        if (reader) reader.releaseLock();
        await port.close().catch(() => {});
    }
    return /rst:0x|boot:0x|ESP-ROM|configsip|rst cause|ets \w+ +\d+/.test(text);
};

const flashEsp = async (port, files, kind, log, st = NO_STAGES) => {
    const esp = new EspSession(log);
    st.begin('connect', 'Putting the board in download mode');
    await esp.connect(port);
    try {
        esp.checkChip(kind);
        st.done('connect', `Found ${esp.chip}`);
        st.begin('transfer', 'Writing');
        await esp.program(files, kind);
        st.done('transfer', 'Written and checked (MD5)');
        st.begin('restart', 'Restarting the board');
        await esp.reset();
    } finally {
        await esp.disconnect().catch(() => {});
    }
    const seen = await espBootSeen(port);
    (seen ? st.done : st.warn)('restart', seen ?
        'Confirmed: the board restarted and printed its boot message' :
        'The board was reset, but no boot message was seen (some boards print nothing). Check it runs.');
    return {verified: true, restart: seen ? 'confirmed' : 'unconfirmed'};
};

// POST the compiled app to the update server the sketch runs (see compile-server otaWrap). The board checks the
// size and md5 (a damaged transfer is rejected and the old program keeps running) and, if a password is set,
// md5(password + one-time nonce from /info), so the password itself is never sent.
// After a Wi-Fi update the board reboots: /info must answer again with an uptime shorter than the time since the
// update finished. Programs built before uptime was added answer without it: then going away and coming back counts.
const waitForWifiRestart = async (ip, t0) => {
    let sawDown = false;
    for (let t = 0; t < 30000; t += 1000) {
        try {
            const res = await fetch(`http://${ip}/info`, {signal: AbortSignal.timeout(900)}); // eslint-disable-line no-await-in-loop
            const up = Number((await res.text()).trim().split(' ')[2]); // eslint-disable-line no-await-in-loop
            if (Number.isFinite(up)) {
                if (up < Date.now() - t0 + 1500) return true;
            } else if (sawDown) {
                return true;
            }
        } catch (e) {
            sawDown = true;
        }
        await sleep(500); // eslint-disable-line no-await-in-loop
    }
    return false;
};

const uploadWifi = async (bin, ip, key, log, st = NO_STAGES) => {
    if (location.protocol === 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
        throw new Error('This page is https, so the browser blocks plain-http boards. ' +
            'Use USB, or open the GUI over http.');
    }
    const unreachable = () => new Error(
        `Could not reach the board at ${ip}. Same Wi-Fi? Was it flashed over USB once with Wi-Fi settings?`);
    const bytes = b64ToBytes(bin);
    st.begin('connect', `Contacting the board at ${ip}`);
    let nonce;
    try {
        nonce = (await (await fetch(`http://${ip}/info`)).text()).trim().split(' ')[1];
    } catch (e) {
        throw unreachable();
    }
    const auth = key && nonce ? md5(key + nonce) : ''; // an older program without a password has no nonce
    st.done('connect', key ? 'The board answered and the password was checked' : 'The board answered');
    st.begin('transfer', 'Sending');
    const form = new FormData();
    form.append('firmware', new Blob([bytes]), 'code.ino.bin');
    await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `http://${ip}/update?size=${bytes.length}&md5=${md5(bytes)}&auth=${auth}`);
        xhr.upload.onprogress = e => e.lengthComputable && log(`\r${Math.round((e.loaded / e.total) * 100)}%`);
        xhr.onload = () => {
            if (xhr.status === 200) resolve();
            else if (xhr.status === 401) reject(new Error('Wrong update password. Check it in the Wi-Fi settings.'));
            else {
                reject(new Error('The board rejected the program (too big, or the transfer was damaged). ' +
                'Your old program is still running. Try again.'));
            }
        };
        xhr.onerror = () => reject(unreachable());
        xhr.send(form);
    });
    st.done('transfer', 'Sent. The board checked the size and MD5 before accepting it');
    st.begin('restart', 'Waiting for the board to come back');
    const back = await waitForWifiRestart(ip, Date.now());
    (back ? st.done : st.warn)('restart', back ?
        'Confirmed: the board restarted and is back on Wi-Fi' :
        'The board did not come back on Wi-Fi within 30 seconds. Check its power and Wi-Fi.');
    return {verified: true, restart: back ? 'confirmed' : 'unconfirmed'};
};

const OB_SVC = '6f5e0001-6f5e-4b8a-9c3d-0b10ec4ab1e0';
const OB_CTRL = '6f5e0002-6f5e-4b8a-9c3d-0b10ec4ab1e0';
const OB_DATA = '6f5e0003-6f5e-4b8a-9c3d-0b10ec4ab1e0';
const BLE_CHUNK = 200;

const requestBleDevice = () => navigator.bluetooth.requestDevice({
    // Programs with the update service advertise "RoboCoders ESP32", the live firmware "RoboCoders Live".
    filters: [{namePrefix: 'RoboCoders ESP32'}, {namePrefix: 'RoboCoders Live'}],
    optionalServices: [OB_SVC]
});

// The BluetoothDevice of a board connected in Live mode over Bluetooth (handed over as the "port"), else null.
// Tells the progress window what this upload is, for its heading: what ('program' or 'live') and how it goes
// ('cable', 'bluetooth' or 'wifi'). Sent as an extra stage, 'job', which the step wire does not draw.
const announce = (cb, what, via) => cb.stage && cb.stage('job', what, via);
const CABLE_NOTE = 'This board needs the USB cable for Upload (Run works without it). Plug it in.';
const bleDeviceOf = port => (port && port.gatt && port) || null;

// Send the compiled app over the BLE update service built by compile-server bleWrap (also in the ESP32 live firmware).
const uploadBle = async (device, bin, key, log, st = NO_STAGES) => {
    st.begin('connect', 'Connecting over Bluetooth');
    log('Connecting over Bluetooth...\n');
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(OB_SVC).catch(() => {
        throw new Error('This board has no Bluetooth update service: it runs an older live firmware or a program ' +
            'built without it. Install the live firmware once over USB, then updates work over Bluetooth.');
    });
    const ctrl = await service.getCharacteristic(OB_CTRL);
    const data = await service.getCharacteristic(OB_DATA);
    await ctrl.startNotifications();
    // Resolves with the reply bytes; byte 0 is 0 for ok.
    const reply = () => new Promise((resolve, reject) => {
        const onChange = e => {
            ctrl.removeEventListener('characteristicvaluechanged', onChange);
            const code = e.target.value.getUint8(0);
            if (code === 0) resolve(new Uint8Array(e.target.value.buffer));
            else if (code === 2) {
                reject(new Error('This laptop is not paired with this board yet. Connect the board with the cable ' +
                    'once (Upload or Run), then Bluetooth works from this laptop.'));
            } else {
                reject(new Error('The board rejected the update (program too big, a damaged transfer, or a memory ' +
                    'layout from before wireless updates: then connect it with the cable once). Your old program ' +
                    'is still running.'));
            }
        };
        ctrl.addEventListener('characteristicvaluechanged', onChange);
    });
    const ascii = text => Array.from(text, c => c.charCodeAt(0));
    st.done('connect', 'Connected to the board');
    st.begin('transfer', 'Sending');
    const bytes = b64ToBytes(bin);
    const n = bytes.length;
    let done = reply();
    await ctrl.writeValueWithResponse(Uint8Array.from([3])); // ask for a one-time nonce
    const nonce = (await done).slice(1, 17);
    // Begin: size, md5 of the image, HMAC-SHA256(this laptop's key, nonce): the board checks it against the laptops
    // that were plugged into it (boards from before pairing ignore it).
    const proof = await answerChallenge(nonce);
    done = reply();
    await ctrl.writeValueWithResponse(Uint8Array.from([1, n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255,
        ...ascii(md5(bytes)), ...proof]));
    await done;
    for (let off = 0; off < n; off += BLE_CHUNK) {
        await data.writeValueWithoutResponse(bytes.slice(off, off + BLE_CHUNK)); // eslint-disable-line no-await-in-loop
        if ((off / BLE_CHUNK) % 20 === 0) log(`\r${Math.round((off / n) * 100)}%`);
    }
    log('\r100%');
    done = reply();
    await ctrl.writeValueWithResponse(Uint8Array.from([2]));
    await done;
    st.done('transfer', 'Sent. The board checked the size and MD5 before accepting it');
    try {
        device.gatt.disconnect();
    } catch (e) { /* board is restarting */ }
    st.warn('restart', 'The board is restarting. Bluetooth cannot reconnect without a new click, so the restart ' +
        'is not confirmed.');
    return {verified: true, restart: 'unconfirmed'};
};

/**
 * @param {string} code - generated Arduino sketch.
 * @param {object} opt - device option (fqbn, webUpload).
 * @param {object} cb - {stdout, error, success}
 * @param {?object} selectedPort - SerialPort already chosen in the connection dialog.
 */
// The program of the latest browser upload, so "Try again" repeats exactly that (e.g. the built-in test).
let lastCode = null;
const lastUploadCode = () => lastCode;

// Closing or reloading the page while a board is being written leaves it without a working program (only a cable
// install brings it back), so the browser asks first for as long as an upload runs. Returns the release function.
const holdPage = () => {
    if (typeof window === 'undefined' || !window.addEventListener) return () => {};
    const ask = e => {
        e.preventDefault();
        e.returnValue = '';
        return '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
};

const webUpload = async (code, opt, cb, given = null) => {
    const release = holdPage();
    const liveBle = bleDeviceOf(given);
    const selectedPort = liveBle ? null : given;
    lastCode = code;
    active = {aborted: false, ac: new AbortController()};
    const ctl = active;
    const st = makeStages(cb);
    let route = 'avr';
    try {
        // The progress dialog mounts right after the click; wait so its first log lines are not lost.
        await sleep(300);
        const wifi = getWifiSettings();
        // Wi-Fi updates: ESP32, ESP32-S3 and ESP8266; Bluetooth updates: ESP32 family only.
        const kind = opt.webUpload.kind;
        const isEsp32 = kind === 'esp32' || kind === 'esp32s3' || kind === 'esp8266';
        if (kind === 'esp8266' && wifi.mode === 'ble') wifi.mode = 'usb';
        if (kind === 'esp8266' && wifi.embed === 'ble') wifi.embed = 'wifi';
        // ESP32 / ESP32-S3: every program carries the Bluetooth update service, over the cable too, so after its first
        // setup the board never needs the cable again. ESP8266 (no Bluetooth): Wi-Fi only, as configured.
        let embed = isEsp32 ? wifi.embed : 'none';
        if (kind === 'esp32' || kind === 'esp32s3') embed = 'ble';
        if (isEsp32 && wifi.mode === 'wifi') embed = 'wifi';
        let ota = null;
        if (embed === 'wifi' && wifi.ssid) ota = {type: 'wifi', ssid: wifi.ssid, pass: wifi.pass, key: wifi.key || ''};
        // The program trusts this laptop (its key), also when it goes on by cable: Bluetooth keeps working from here.
        if (embed === 'ble') ota = {type: 'ble', key: boardKey()};
        route = {avr2: 'avr', esp32: 'esp', esp32s3: 'esp', esp8266: 'esp'}[kind] || kind;
        if (isEsp32 && (wifi.mode === 'wifi' || wifi.mode === 'ble')) route = wifi.mode;
        announce(cb, 'program', {ble: 'bluetooth', wifi: 'wifi'}[route] || 'cable');

        // 1. Generate code
        st.begin('generate', 'Checking your program');
        if (!code || !String(code).trim()) throw new Error('There is no program to upload.');
        st.done('generate', code === TEST_SKETCH ? 'Built-in blink test' :
            `${kind === 'microbit' ? 'MicroPython' : 'Arduino C++'} ready (${String(code).length} characters)`);

        // 2. Prepare (build). Cancelable while building.
        const prepare = async (extra = null) => {
            st.begin('prepare', code === TEST_SKETCH ? 'Using the built-in blink test' : 'Building your program');
            if (cb.abortable) cb.abortable(true);
            const info = {};
            const files = await buildOrPrebuilt(code, opt, cb.stdout, extra, info);
            if (cb.abortable) cb.abortable(false);
            if (ctl.aborted) throw new Error('Upload cancelled.');
            const built = {cache: 'Reused your last build',
                browser: 'Built in your browser',
                cloud: 'Built on the RoboCoders cloud'};
            st.done('prepare', code === TEST_SKETCH ? 'Built-in test, no build needed' :
                built[info.where] || 'Build finished');
            return files;
        };
        // A picker must open from the click, before the build, so step 3 shows a note until the build is done.
        // Only the ESP32 family takes a program over Bluetooth; others connected that way (Pico W, R4) use the cable.
        const needsCable = (!!liveBle || wifi.mode === 'ble') && kind !== 'esp32' && kind !== 'esp32s3';
        if (needsCable) cb.stdout(`${CABLE_NOTE}\n`);
        const choose = (message, pick) => {
            st.note('connect', needsCable ? `${CABLE_NOTE} ${message}` : message);
            return pick();
        };
        const chosen = () => st.note('connect', 'Board chosen. Connecting after the build.');
        let result;

        if (isEsp32 && wifi.mode === 'wifi') {
            if (!ota) throw new Error('Enter the Wi-Fi name and password in the Wi-Fi settings first.');
            if (!wifi.ip) throw new Error('Enter the board IP in the Wi-Fi settings first.');
            const wfiles = await prepare(ota);
            result = await uploadWifi(wfiles['code.ino.bin'], wifi.ip, wifi.key, cb.stdout, st);
        } else if (isEsp32 && wifi.mode === 'ble') {
            // Must be first: requestDevice needs the click's user activation.
            const device = liveBle || await choose('Pick your board in the Bluetooth popup', requestBleDevice);
            chosen();
            const bfiles = await prepare(ota);
            result = await uploadBle(device, bfiles['code.ino.bin'], wifi.key, cb.stdout, st);
        } else if (kind === 'dfu') {
            // Must be first: requestDevice needs the click's user activation.
            if (!navigator.usb) throw new Error('This browser has no WebUSB. Use Chrome or Edge.');
            cb.stdout('Double-tap RESET on the board (the LED fades), then pick it in the browser popup...\n');
            const dev = await choose('Double-tap RESET, then pick the board in the popup',
                () => navigator.usb.requestDevice({filters: [{vendorId: 0x2341, productId: 0x0369}]}));
            chosen();
            const dfiles = await prepare();
            result = await flashDfu(dev, b64ToBytes(dfiles['code.ino.bin']), cb.stdout, st);
        } else if (kind === 'microbit') {
            // Must be first: requestPort needs the click's user activation. No compile step: it is Python.
            cb.stdout('Pick your micro:bit in the browser popup...\n');
            const mbPort = selectedPort || await choose('Pick your micro:bit in the popup', () => requestPort(opt));
            st.skip('prepare', 'No build needed: MicroPython runs as text');
            result = await flashMicrobit(mbPort, code, cb.stdout, st);
        } else if (kind === 'uf2') {
            // Must be first: the folder picker needs the click's user activation.
            const drive = await choose('Pick the board drive (RPI-RP2) in the popup', () => pickUf2Drive(cb.stdout));
            chosen();
            const ufiles = await prepare();
            result = await saveUf2(drive, ufiles, cb.stdout, st);
        } else if (kind === 'avr109') {
            // Must be first: requestPort needs the click's user activation, and the popup lists the bootloader
            // port live, so the user can double-tap RESET while it is open.
            cb.stdout('Double-tap RESET on the board (LED pulses), then pick the bootloader port in the popup...\n');
            const blPort = await choose('Double-tap RESET, then pick the bootloader port in the popup',
                () => requestPort(Object.assign({}, opt, {ask: true})));
            chosen();
            const lfiles = await prepare();
            result = await flashAvr109(blPort, lfiles, cb.stdout, st);
        } else {
            // Must be first: requestPort needs the click's user activation.
            cb.stdout('Starting upload...\n');
            const port = selectedPort || await choose('Pick your board in the browser popup', () => requestPort(opt));
            chosen();
            cb.stdout(`Upload mode: USB, embedded update service: ${ota ? ota.type : 'none'}\n`);
            const files = await prepare(ota);
            if (kind === 'avr') result = await flashAvr(port, files, opt, cb.stdout, st);
            else if (kind === 'avr2') result = await flashAvr2(port, files, opt, cb.stdout, st);
            else if (kind === 'samba') {
                result = await flashSamba(port, b64ToBytes(files['code.ino.bin']), cb.stdout, st);
            } else if (kind === 'k210') result = await flashK210Board(port, files, opt, cb.stdout, st);
            else result = await flashEsp(port, files, kind, cb.stdout, st);
        }
        cb.success(result);
    } catch (e) {
        if (ctl.aborted) {
            cb.cancelled();
        } else {
            const message = friendlyError(e);
            st.fail(st.current || 'generate', message);
            cb.error(message, recoveryFor(route, st.current));
        }
    } finally {
        if (cb.abortable) cb.abortable(false);
        if (active === ctl) active = null;
        release();
    }
};

// Which realtime firmware this browser last flashed to a board, to warn when the bundled one has changed.
// ponytail: only knows flashes made from this browser; the board itself is not asked for a version.
const FW_KEY = opt => `openblock.fw.${opt.fqbn}`;
const sha256 = async text => {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
};
const fetchFirmware = opt => withFailover(async url => {
    let json;
    try {
        const res = await fetch(`${url.replace(/\/compile$/, '')}/firmware/${opt.firmware}`, {headers: keyHeader()});
        if (res.status >= 500 || res.status === 401) throw unavailable(`answered ${res.status}`);
        json = await res.json();
    } catch (e) {
        throw e.retry ? e : unavailable('could not be reached');
    }
    if (!json.ok) throw new Error(`Firmware download failed: ${json.error}`);
    return json;
});
// 'current' | 'outdated' | 'unknown' (never flashed from this browser or no firmware).
// Live firmware ships as prebuilt images (static/firmwares/<opt.firmware>/): ESP image sets, AVR code.ino.hex.
const liveFirmware = async opt => {
    const files = ESP_LAYOUT[opt.webUpload.kind] || /^live-|-live$/.test(opt.firmware) ?
        await prebuiltFirmware(opt.firmware, opt.webUpload.kind) : (await fetchFirmware(opt)).files;
    const text = files['code.ino.hex'] || files['code.ino.bin'] || files['code.ino.uf2'] || files['main.py'];
    return {files, hash: await sha256(text)};
};
const firmwareStatus = async opt => {
    if (!opt || !opt.firmware || !opt.webUpload) return 'unknown';
    try {
        const stored = localStorage.getItem(FW_KEY(opt));
        if (!stored) return 'unknown';
        const {hash} = await liveFirmware(opt);
        return hash === stored ? 'current' : 'outdated';
    } catch (e) {
        return 'unknown';
    }
};

// Flash the prebuilt realtime firmware (boards that declare opt.firmware: AVR and ESP).
const webUploadFirmware = async (opt, cb, selected = null) => {
    const release = holdPage();
    const st = makeStages(cb);
    const kind = opt.webUpload.kind;
    // ESP32 / ESP32-S3 over Bluetooth: when Live mode is connected that way, or Bluetooth is the upload method.
    // Only the app image is sent; the board keeps its bootloader and partition table (needs two app slots).
    const ble = (kind === 'esp32' || kind === 'esp32s3') &&
        (!!bleDeviceOf(selected) || getWifiSettings().mode === 'ble');
    const selectedPort = bleDeviceOf(selected) ? null : selected;
    if (!ble && (bleDeviceOf(selected) || getWifiSettings().mode === 'ble')) {
        cb.stdout(`${CABLE_NOTE}\n`);
        st.note('connect', CABLE_NOTE);
    }
    try {
        // Must be first: requestDevice needs the click's user activation.
        const bleDevice = ble ? bleDeviceOf(selected) || await requestBleDevice() : null;
        await sleep(300);
        announce(cb, 'live', ble ? 'bluetooth' : 'cable');
        const esp = !!ESP_LAYOUT[kind];
        const other = ['uf2', 'dfu', 'samba', 'k210', 'microbit'].includes(kind);
        if (!opt.firmware || !(esp || kind.indexOf('avr') === 0 || other)) {
            throw new Error('This board has no realtime firmware. Use Upload mode instead.');
        }
        // The Leonardo family flashes through its bootloader: double-tap RESET, then pick the bootloader port.
        let port;
        if (ble) {
            port = bleDevice;
        } else if (kind === 'dfu') {
            if (!navigator.usb) throw new Error('This browser has no WebUSB. Use Chrome or Edge.');
            cb.stdout('Double-tap RESET on the board (the LED fades), then pick it in the browser popup...\n');
            port = await navigator.usb.requestDevice({filters: [{vendorId: 0x2341, productId: 0x0369}]});
        } else if (kind === 'uf2') {
            cb.stdout('Hold BOOTSEL while plugging the board in, then pick the RPI-RP2 drive in the popup...\n');
            port = await pickUf2Drive(cb.stdout);
        } else if (kind === 'avr109') {
            cb.stdout('Double-tap RESET on the board (LED pulses), then pick the bootloader port in the popup...\n');
            port = await requestPort(Object.assign({}, opt, {ask: true}));
        } else {
            port = selectedPort || await requestPort(opt);
        }
        cb.stdout('Loading the live-mode firmware...\n');
        st.done('generate', 'Live-mode firmware');
        st.done('prepare', esp ? 'Ready-made image' : 'Downloaded');
        const {files, hash} = await liveFirmware(opt);
        let result;
        if (ble) {
            result = await uploadBle(port, files['code.ino.bin'], getWifiSettings().key, cb.stdout, st);
        } else if (esp) {
            result = await flashEsp(port, files, kind, cb.stdout, st);
        } else if (kind === 'dfu') {
            result = await flashDfu(port, b64ToBytes(files['code.ino.bin']), cb.stdout, st);
        } else if (kind === 'samba') {
            result = await flashSamba(port, b64ToBytes(files['code.ino.bin']), cb.stdout, st);
        } else if (kind === 'k210') {
            result = await flashK210Board(port, files, opt, cb.stdout, st);
        } else if (kind === 'microbit') {
            result = await flashMicrobit(port, atob(files['main.py']), cb.stdout, st);
        } else if (kind === 'uf2') {
            result = await saveUf2(port, files, cb.stdout, st);
        } else if (kind === 'avr109') {
            result = await flashAvr109(port, files, cb.stdout, st);
        } else {
            await (kind === 'avr2' ? flashAvr2 : flashAvr)(port, files, opt, cb.stdout);
        }
        try {
            localStorage.setItem(FW_KEY(opt), hash);
        } catch (e) { /* storage or crypto unavailable */ }
        cb.success(result);
    } catch (e) {
        if (st.current) st.fail(st.current, friendlyError(e));
        const k = opt.webUpload.kind;
        const route = ble ? 'ble' : ESP_LAYOUT[k] ? 'esp' :
            (['uf2', 'dfu', 'samba', 'microbit', 'k210'].includes(k) ? k : 'avr');
        cb.error(friendlyError(e), recoveryFor(route, st.current));
    } finally {
        release();
    }
};

const canWebUpload = opt => typeof navigator !== 'undefined' && !!opt && !!opt.webUpload &&
    !!(opt.webUpload.kind === 'dfu' ? navigator.usb : navigator.serial);

module.exports = {
    adminMode,
    lastUploadCode,
    md5,
    getCompileSettings,
    setCompileSettings,
    firmwareStatus,
    flashDfu,
    TEST_SKETCH,
    PREBUILT_BLINK,
    friendlyError,
    abortWebUpload,
    flashMicrobit,
    Stk500v2,
    webUpload,
    webUploadFirmware,
    canWebUpload,
    parseHex,
    EspSession,
    prebuiltFirmware,
    firmwareManifest,
    compile,
    getWifiSettings,
    setWifiSettings
};
