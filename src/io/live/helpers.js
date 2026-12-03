// Byte helpers shared by the live runtimes of the extension blocks (external-resources-v3/extensions/*/live.js).
// registerLive() receives them as `util`, so no extension carries its own copy.

const clamp = (value, min, max) => Math.max(min, Math.min(max, Math.round(Number(value) || 0)));

/**
 * @param {*} value - a number (anything else counts as 0).
 * @return {Array.<number>} signed 16 bit, little endian.
 */
const i16 = value => {
    const n = clamp(value, -32768, 32767);
    return [n & 255, (n >> 8) & 255];
};

/**
 * @param {*} value - a number.
 * @return {Array.<number>} unsigned 16 bit, little endian.
 */
const u16 = value => {
    const n = clamp(value, 0, 65535);
    return [n & 255, n >> 8];
};

/**
 * @param {number} value - an integer.
 * @return {Array.<number>} 32 bit, little endian.
 */
const i32 = value => [value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >> 24) & 255];

/**
 * @param {*} value - a number.
 * @return {Array.<number>} 32 bit float, little endian.
 */
const f32 = value => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, Number(value) || 0, true);
    return Array.from(b);
};

/**
 * @param {*} value - text.
 * @param {number} max - most characters.
 * @return {Array.<number>} length byte and the characters as latin1 bytes.
 */
const latin1 = (value, max) => {
    const t = String(value).slice(0, max);
    return [t.length, ...Array.from(t, c => c.charCodeAt(0) & 255)];
};

/**
 * @param {*} value - text.
 * @param {number} max - most bytes.
 * @return {Array.<number>} length byte and the UTF-8 bytes.
 */
const utf8 = (value, max) => {
    const t = unescape(encodeURIComponent(String(value))).slice(0, max);
    return [t.length, ...Array.from(t, c => c.charCodeAt(0) & 255)];
};

/**
 * @param {*} value - text.
 * @param {number} size - most characters per piece.
 * @return {Array.<string>} the text in pieces (one empty piece for empty text).
 */
const pieces = (value, size) => {
    const text = String(value);
    const out = [];
    for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
    return out.length ? out : [''];
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

module.exports = {clamp, i16, u16, i32, f32, latin1, utf8, pieces, sleep};
