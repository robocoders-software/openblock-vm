const {OPCODES, PROTOCOL_VERSION} = require('./opcodes');

// Frame on the wire (both directions): [len u8][opcode u16 BE][reqId u8][payload...]. `len` counts every byte after
// itself, so it also works on a byte stream (USB serial) and when Bluetooth splits a frame across packets.
// A reply carries the opcode and reqId of its request. Events from the board use reqId 0.
const HEADER = 3;
const MAX_PAYLOAD = 250 - HEADER;
const DEFAULT_TIMEOUT = 3000;
// A command allowed to take longer than this keeps the board busy (a melody, speech): the heartbeat waits for it.
const SLOW_TIMEOUT = 3500;

const encode = (opcode, reqId, payload = []) => {
    if (payload.length > MAX_PAYLOAD) throw new Error('Command is too long');
    const frame = new Uint8Array(1 + HEADER + payload.length);
    frame[0] = HEADER + payload.length;
    frame[1] = (opcode >> 8) & 0xff;
    frame[2] = opcode & 0xff;
    frame[3] = reqId;
    frame.set(payload, 4);
    return frame;
};

/**
 * Talks the live protocol over any link that can write bytes and be fed incoming bytes.
 */
class CommandClient {
    /**
     * @param {Function} write - (Uint8Array) => void, sends bytes to the board.
     */
    constructor (write) {
        this._write = write;
        this._buffer = [];
        this._next = 1;
        this._pending = new Map();
        this._listeners = new Map();
    }

    /**
     * Feed bytes that arrived from the board.
     * @param {Uint8Array} bytes - incoming data.
     */
    feed (bytes) {
        for (let i = 0; i < bytes.length; i++) this._buffer.push(bytes[i]);
        for (;;) {
            const len = this._buffer[0];
            if (typeof len === 'undefined' || this._buffer.length < 1 + len) return;
            const frame = this._buffer.splice(0, 1 + len);
            if (len < HEADER) continue; // damaged length: skip it
            this._handle((frame[1] << 8) | frame[2], frame[3], Uint8Array.from(frame.slice(4)));
        }
    }

    /**
     * @return {boolean} whether a slow command (long timeout) is still waiting for its answer.
     */
    hasSlowCommand () {
        for (const wait of this._pending.values()) {
            if (wait.slow) return true;
        }
        return false;
    }

    _handle (opcode, reqId, payload) {
        const wait = reqId ? this._pending.get(reqId) : null;
        if (wait && wait.opcode === opcode) {
            this._pending.delete(reqId);
            clearTimeout(wait.timer);
            wait.resolve(payload);
            return;
        }
        const listeners = this._listeners.get(opcode);
        if (listeners) listeners.forEach(fn => fn(payload));
    }

    /**
     * Run when the board sends an event frame with this opcode.
     * @param {number} opcode - event opcode.
     * @param {Function} fn - called with the payload bytes.
     */
    on (opcode, fn) {
        if (!this._listeners.has(opcode)) this._listeners.set(opcode, []);
        this._listeners.get(opcode).push(fn);
    }

    /**
     * Send a command; resolves with the reply payload (an empty one for commands that only act).
     * @param {number} opcode - what to do.
     * @param {Array.<number>} payload - argument bytes.
     * @param {object} options - {timeout} in ms, or {reply: false} to resolve at once without waiting.
     * @return {Promise.<Uint8Array>} the reply payload.
     */
    send (opcode, payload = [], options = {}) {
        const reqId = this._next;
        this._next = this._next >= 255 ? 1 : this._next + 1;
        const frame = encode(opcode, reqId, payload);
        if (options.reply === false) {
            this._write(frame);
            return Promise.resolve(new Uint8Array(0));
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this._pending.delete(reqId);
                reject(new Error('The board did not answer'));
            }, options.timeout || DEFAULT_TIMEOUT);
            const slow = (options.timeout || DEFAULT_TIMEOUT) > SLOW_TIMEOUT;
            this._pending.set(reqId, {opcode, resolve, timer, slow});
            this._write(frame);
        });
    }

    /**
     * Ask the board who it is.
     * @param {number} timeout - ms to wait.
     * @return {Promise.<object>} {protocol, build, board, features, name, maxFrame, maxWrite}.
     */
    async hello (timeout = 2500) {
        const p = await this.send(OPCODES.HELLO, [PROTOCOL_VERSION], {timeout});
        const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
        return {
            protocol: p[0],
            build: view.getUint16(1, true),
            board: p[3],
            features: view.getUint32(4, true),
            name: String.fromCharCode(...p.slice(9, 9 + p[8])),
            // Older firmware does not say: assume the smallest buffers.
            maxFrame: p.length > 9 + p[8] ? p[9 + p[8]] : 60,
            maxWrite: p.length > 10 + p[8] ? p[10 + p[8]] : 20
        };
    }

    /**
     * Stop waiting for everything (the link closed).
     */
    close () {
        this._pending.forEach(w => {
            clearTimeout(w.timer);
            w.resolve(new Uint8Array(0));
        });
        this._pending.clear();
        this._buffer = [];
    }
}

module.exports = {CommandClient, encode};
