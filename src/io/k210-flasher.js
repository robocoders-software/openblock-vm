// Kendryte K210 (Maixduino / Maix M1) flasher over Web Serial: a port of the ISP protocol in kflash.py
// (Maixduino tools/kflash). Steps: reset into the ROM's ISP mode, load a flash stub into SRAM, boot it, then write
// the firmware in 64 KiB frames. The stub (static/k210-isp.bin) is the one kflash.py embeds.
// ponytail: written from kflash.py's source without a board to test; the OS may reset the chip when the port is
// reopened for the faster baud rate, so a failed fast attempt falls back to 115200.
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();
const crc32 = bytes => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
};

const u32 = (...values) => {
    const b = new Uint8Array(values.length * 4);
    const dv = new DataView(b.buffer);
    values.forEach((v, i) => dv.setUint32(i * 4, v >>> 0, true));
    return b;
};
const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    parts.forEach(p => {
        out.set(p, off);
        off += p.length;
    });
    return out;
};
// op (u16), 0 (u16), crc32 of the body (u32), body: the frame every ISP command uses.
const frame = (op, body) => concat(Uint8Array.from([op & 0xFF, op >> 8, 0, 0]), u32(crc32(body)), body);

const slipEncode = packet => {
    const out = [0xC0];
    packet.forEach(b => {
        if (b === 0xC0) out.push(0xDB, 0xDC);
        else if (b === 0xDB) out.push(0xDB, 0xDD);
        else out.push(b);
    });
    out.push(0xC0);
    return Uint8Array.from(out);
};

// Port reset sequences from kflash.py: [dtr, rts] pairs applied 100 ms apart.
const RESETS = {
    dan: {isp: [[false, false], [false, true], [true, false]], boot: [[false, false], [false, true], [false, false]]},
    kd233: {isp: [[false, false], [true, false], [false, true]], boot: [[false, false], [true, false], [false, false]]},
    goD: {isp: [[true, true], [true, false], [true, false]], boot: [[false, false], [true, false], [true, true]]}
};
const AUTO_ORDER = ['dan', 'kd233', 'goD', 'kd233'];

const OK = 0xE0;

class K210 {
    constructor (port, log) {
        this.port = port;
        this.log = log;
        this.buf = [];
        this.baud = 115200;
    }

    async open (baudRate) {
        await this.port.open({baudRate});
        this.baud = baudRate;
        this.reader = this.port.readable.getReader();
        this.writer = this.port.writable.getWriter();
        this.pump = (async () => {
            try {
                for (;;) {
                    const {value, done} = await this.reader.read(); // eslint-disable-line no-await-in-loop
                    if (done) break;
                    this.buf.push(...value);
                }
            } catch (e) { /* port closed */ }
        })();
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

    // Change the line speed: Web Serial has no such call, so close and reopen, keeping the chip's pins as they were.
    async setBaud (baudRate, signals) {
        await this.close();
        await this.open(baudRate);
        await this.port.setSignals({dataTerminalReady: signals[0], requestToSend: signals[1]}).catch(() => {});
    }

    signals (dtr, rts) {
        return this.port.setSignals({dataTerminalReady: dtr, requestToSend: rts});
    }

    async sequence (steps) {
        for (const [dtr, rts] of steps) {
            await this.signals(dtr, rts); // eslint-disable-line no-await-in-loop
            await sleep(100); // eslint-disable-line no-await-in-loop
        }
        return steps[steps.length - 1];
    }

    write (bytes) {
        return this.writer.write(bytes);
    }

    // One SLIP packet from the chip: [op, reason, ...].
    async recv (timeout = 1000) {
        const end = Date.now() + timeout;
        for (;;) {
            const start = this.buf.indexOf(0xC0);
            if (start >= 0) {
                const stop = this.buf.indexOf(0xC0, start + 1);
                if (stop > start + 1) {
                    const raw = this.buf.splice(0, stop + 1).slice(start + 1, -1);
                    const out = [];
                    for (let i = 0; i < raw.length; i++) {
                        if (raw[i] === 0xDB) {
                            i++;
                            out.push(raw[i] === 0xDC ? 0xC0 : 0xDB);
                        } else {
                            out.push(raw[i]);
                        }
                    }
                    return out;
                }
                if (stop === start + 1) this.buf.splice(0, stop); // empty packet between frames
            }
            if (Date.now() > end) throw new Error('The K210 did not answer');
            await sleep(5); // eslint-disable-line no-await-in-loop
        }
    }

    // Raw "no operation" frames (not escaped, all zeros after the op) used to say hello.
    async hello (op, timeout = 1000) {
        this.buf.length = 0;
        await this.write(Uint8Array.from([0xC0, op, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xC0]));
        return this.recv(timeout);
    }

    async enterIsp (boardName) {
        const order = boardName && RESETS[boardName] ? [boardName] : AUTO_ORDER;
        for (let attempt = 0; attempt < 15; attempt++) {
            for (const name of order) {
                this.last = await this.sequence(RESETS[name].isp); // eslint-disable-line no-await-in-loop
                try {
                    await this.hello(0xC2, 1000); // eslint-disable-line no-await-in-loop
                    return name;
                } catch (e) { /* not this board type or not ready: try the next */ }
            }
        }
        throw new Error('The K210 did not answer. Check the cable and that the right board is selected.');
    }

    // Load the flash stub into SRAM at 0x80000000 (1 KiB per frame) and start it.
    async loadStub (stub) {
        for (let off = 0; off < stub.length; off += 1024) {
            const chunk = stub.slice(off, off + 1024);
            for (let tries = 0; ; tries++) {
                await this.write(slipEncode(frame(0xC3, concat(u32(0x80000000 + off, chunk.length), chunk)))); // eslint-disable-line no-await-in-loop, max-len
                const r = await this.recv(2000); // eslint-disable-line no-await-in-loop
                if (r[1] === 0 || r[1] === OK) break;
                if (tries > 10) throw new Error(`The K210 rejected the loader (code 0x${r[1].toString(16)})`);
            }
            this.log(`\r${Math.round(Math.min(off + 1024, stub.length) / stub.length * 100)}%`);
        }
        await this.write(slipEncode(frame(0xC5, u32(0x80000000, 0)))); // boot the stub
    }

    // Wait until the stub answers hello (op 0xD2).
    async stubHello () {
        for (let tries = 0; tries < 10; tries++) {
            try {
                const r = await this.hello(0xD2, 1000); // eslint-disable-line no-await-in-loop
                if (r[0] === 0xD2 && r[1] === OK) return;
            } catch (e) { /* retry */ }
            await sleep(100); // eslint-disable-line no-await-in-loop
        }
        throw new Error('The K210 flash loader did not start');
    }

    async command (op, body, what) {
        for (let tries = 0; tries <= 10; tries++) {
            try {
                await this.write(slipEncode(frame(op, body))); // eslint-disable-line no-await-in-loop
                const r = await this.recv(5000); // eslint-disable-line no-await-in-loop
                if (r[0] === op && r[1] === OK) return;
            } catch (e) { /* retry */ }
            await sleep(100); // eslint-disable-line no-await-in-loop
        }
        throw new Error(`The K210 would not ${what}`);
    }
}

/**
 * @param {SerialPort} port - the K210 board's port.
 * @param {Uint8Array} firmware - the compiled .bin.
 * @param {object} cfg - {board: 'dan'|'kd233'|'goD'|'auto', baudRate: fast speed, flash: 0 in-chip | 1 on-board}
 * @param {Function} log - progress logger.
 * @param {object} st - stage reporter (connect/transfer/restart).
 * @param {Uint8Array} stub - the ISP flash stub.
 * @return {Promise<object>} {verified, restart}
 */
const flashK210 = async (port, firmware, cfg, log, st, stub) => {
    const fast = cfg.baudRate && cfg.baudRate > 115200 ? cfg.baudRate : 0;
    const attempt = async baud => {
        const k = new K210(port, log);
        await k.open(115200);
        try {
            st.begin('connect', 'Putting the K210 in ISP mode');
            const board = await k.enterIsp(cfg.board);
            st.done('connect', `The K210 answered (${board} reset)`);
            st.begin('transfer', 'Loading the flash helper');
            log('Loading the flash helper...\n');
            await k.loadStub(stub);
            await sleep(100);
            await k.stubHello();
            if (baud) {
                // 0xD6: switch the chip's UART, then reopen at the new speed with the pins unchanged.
                await k.write(slipEncode(frame(0xD6, u32(0, 4, baud))));
                await sleep(50);
                await k.setBaud(baud, RESETS[board === 'auto' ? 'dan' : board].isp.slice(-1)[0]);
                await k.stubHello();
            }
            await k.command(0xD7, u32(cfg.flash === 0 ? 0 : 1, 0), 'start its flash'); // flash init
            log('\nWriting the program...\n');
            const body = concat(Uint8Array.from([0]), u32(firmware.length), firmware); // no encryption flag + size
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
            const image = concat(body, digest);
            const FRAME = 65536;
            for (let off = 0; off < image.length; off += FRAME) {
                const chunk = new Uint8Array(FRAME); // padded with zeros like kflash
                chunk.set(image.slice(off, off + FRAME));
                await k.command(0xD4, concat(u32(off, FRAME), chunk), 'write the program'); // eslint-disable-line no-await-in-loop, max-len
                log(`\r${Math.round(Math.min(off + FRAME, image.length) / image.length * 100)}%`);
            }
            st.done('transfer', 'Written. The K210 checks the checksum when it starts');
            st.begin('restart', 'Restarting the K210');
            await k.sequence(RESETS[board === 'auto' ? 'dan' : board].boot);
            return board;
        } finally {
            await k.close();
        }
    };
    try {
        await attempt(fast);
    } catch (e) {
        if (!fast) throw e;
        log(`\nFast mode failed (${e.message}). Trying the slower 115200 speed...\n`);
        await attempt(0);
    }
    st.warn('restart', 'The board was reset. The K210 prints nothing by itself, so the restart is not confirmed.');
    return {verified: true, restart: 'unconfirmed'};
};

module.exports = {flashK210, crc32, slipEncode, frame};
