// Arduino Uno R4 WiFi upload from the browser. The ESP32-S3 on the board bridges USB to the RA4M1's bootloader,
// which speaks Arduino's "SAM-BA extended" text protocol (arduino-renesas-bootloader, src/bossa.c):
//   N#  -> "\n\r"            V#  -> "Arduino Bootloader (SAM-BA extended) ..."
//   S<index>,<size>#  + raw bytes -> into the bootloader's 8 KiB buffer (no reply)
//   Y<index>,0#       -> "Y\n\r": next write copies from that buffer offset
//   Y<offset>,<size># -> "Y\n\r": erase + program <size> bytes at <offset> of the sketch area
//   Z<offset>,<size># -> "Z<crc16>#\n\r": CRC-16 (0x1021, init 0) of flash, at most 4096 bytes
//   K#                -> reset into the sketch
// The bootloader is entered with a 1200 baud "touch" on the board's USB port, as the Arduino IDE does.
// ponytail: built from the bootloader source and without a board to test; it assumes the bridge passes the bytes
// through unchanged once the board is in its bootloader.
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CHUNK = 4096;

const hex8 = n => (n >>> 0).toString(16).toUpperCase()
    .padStart(8, '0');

const crc16 = bytes => {
    let crc = 0;
    for (let i = 0; i < bytes.length; i++) {
        crc ^= bytes[i] << 8;
        for (let k = 0; k < 8; k++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    return crc;
};

class Samba {
    constructor (port) {
        this.port = port;
        this.text = '';
    }

    async open (baudRate) {
        await this.port.open({baudRate});
        this.reader = this.port.readable.getReader();
        this.writer = this.port.writable.getWriter();
        const decoder = new TextDecoder('latin1');
        this.pump = (async () => {
            try {
                for (;;) {
                    const {value, done} = await this.reader.read(); // eslint-disable-line no-await-in-loop
                    if (done) break;
                    this.text += decoder.decode(value, {stream: true});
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

    send (text) {
        return this.writer.write(Uint8Array.from(text, c => c.charCodeAt(0)));
    }

    // Send a command and wait for a reply ending in "\n\r" that contains `expect`.
    async ask (command, expect, timeout = 3000) {
        this.text = '';
        await this.send(command);
        const end = Date.now() + timeout;
        while (!(this.text.includes('\n\r') && this.text.includes(expect))) {
            if (Date.now() > end) throw new Error(`The board did not answer ${command}`);
            await sleep(10); // eslint-disable-line no-await-in-loop
        }
        return this.text;
    }
}

// Open the port at 1200 baud and close it: the board's USB bridge reads that as "restart into the bootloader".
const touch = async port => {
    await port.open({baudRate: 1200});
    await sleep(100);
    await port.close();
    await sleep(1500);
};

/**
 * @param {SerialPort} port - the board's port.
 * @param {Uint8Array} bin - the compiled sketch (.bin).
 * @param {Function} log - progress logger.
 * @param {object} st - stage reporter.
 * @return {Promise<object>} {verified, restart}
 */
const flashSamba = async (port, bin, log, st) => {
    st.begin('connect', 'Restarting the board into its bootloader');
    log('Restarting the board into its bootloader...\n');
    await touch(port);
    const s = new Samba(port);
    await s.open(115200);
    try {
        let version = '';
        for (let tries = 0; tries < 10 && !version; tries++) {
            try {
                await s.ask('N#', '\n\r', 500); // eslint-disable-line no-await-in-loop
                version = await s.ask('V#', 'Bootloader', 1000); // eslint-disable-line no-await-in-loop
            } catch (e) {
                await sleep(300); // eslint-disable-line no-await-in-loop
            }
        }
        if (!version) {
            throw new Error(
                'The board did not enter its bootloader. Double-tap RESET (the L LED pulses) and try again.');
        }
        st.done('connect', 'The bootloader answered');
        st.begin('transfer', 'Writing');
        log('Writing...\n');
        const chunks = [];
        for (let off = 0; off < bin.length; off += CHUNK) {
            const part = new Uint8Array(Math.ceil(Math.min(CHUNK, bin.length - off) / 256) * 256).fill(0xFF);
            part.set(bin.slice(off, off + CHUNK));
            chunks.push({off, part});
            await s.send(`S${hex8(0)},${hex8(part.length)}#`); // eslint-disable-line no-await-in-loop
            await s.writer.write(part); // eslint-disable-line no-await-in-loop
            await s.ask(`Y${hex8(0)},${hex8(0)}#`, 'Y'); // eslint-disable-line no-await-in-loop
            await s.ask(`Y${hex8(off)},${hex8(part.length)}#`, 'Y', 10000); // eslint-disable-line no-await-in-loop
            log(`\r${Math.round(Math.min(off + CHUNK, bin.length) / bin.length * 100)}%`);
        }
        log('\nVerifying...\n');
        for (const {off, part} of chunks) {
            // eslint-disable-next-line no-await-in-loop
            const reply = await s.ask(`Z${hex8(off)},${hex8(part.length)}#`, 'Z', 5000);
            const got = parseInt(/Z([0-9A-Fa-f]+)#/.exec(reply)[1], 16);
            if (got !== crc16(part)) {
                throw new Error(`Verify failed near byte ${off}: the board did not keep the program. Try again.`);
            }
        }
        st.done('transfer', 'Written and checked (CRC)');
        st.begin('restart', 'Waiting for your program to start');
        await s.send('K#');
        await sleep(1500);
        s.text = '';
        await s.send('V#');
        await sleep(800);
        const still = s.text.includes('Bootloader');
        (still ? st.warn : st.done)('restart', still ?
            'The bootloader still answers. Press RESET to start your program.' :
            'Restarted: the bootloader handed over to your program');
        return {verified: true, restart: still ? 'unconfirmed' : 'restarted'};
    } finally {
        await s.close();
    }
};

module.exports = {flashSamba, crc16};
