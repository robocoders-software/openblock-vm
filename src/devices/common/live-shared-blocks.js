// Live (Run) versions of the Serial and Data blocks that every Arduino-family board defines. Upload turns them into
// C++; with Run the board's USB serial port carries the live commands, so Serial goes through the app's console:
// print shows there, and what the user sends from the console is what "serial read" gets.
const Buffer = require('buffer').Buffer;
const Cast = require('../../util/cast');

const input = runtime => {
    if (!runtime.liveSerialInput) runtime.liveSerialInput = [];
    return runtime.liveSerialInput;
};

module.exports = {
    multiSerialBegin () {},
    multiSerialPrint (args, util) {
        const text = `${Cast.toString(args.VALUE)}${args.EOL === 'warp' ? '\r\n' : ''}`;
        util.runtime.emit(util.runtime.constructor.PERIPHERAL_RECIVE_DATA, Buffer.from(text));
    },
    multiSerialAvailable (args, util) {
        return input(util.runtime).length;
    },
    multiSerialReadAByte (args, util) {
        const queue = input(util.runtime);
        return queue.length ? queue.shift() : -1;
    },
    // Arduino's map() works on whole numbers (long), so the result is truncated the same way.
    dataMap (args) {
        const [x, inLo, inHi, outLo, outHi] = [args.DATA, args.ARG0, args.ARG1, args.ARG2, args.ARG3]
            .map(v => Math.trunc(Cast.toNumber(v)));
        if (inHi === inLo) return outLo;
        return Math.trunc(((x - inLo) * (outHi - outLo)) / (inHi - inLo)) + outLo;
    },
    dataConstrain (args) {
        const x = Cast.toNumber(args.DATA);
        const lo = Cast.toNumber(args.ARG0);
        const hi = Cast.toNumber(args.ARG1);
        return Math.min(Math.max(x, lo), hi);
    },
    // String(x).toInt() / .toFloat(): the leading number of the text, 0 when there is none.
    dataConvert (args) {
        const text = Cast.toString(args.DATA);
        if (args.TYPE === 'STRING') return text;
        const n = args.TYPE === 'DECIMAL' ? parseFloat(text) : parseInt(text, 10);
        return isNaN(n) ? 0 : n;
    },
    dataConvertASCIICharacter (args) {
        return String.fromCharCode(Cast.toNumber(args.DATA) & 0xff);
    },
    dataConvertASCIINumber (args) {
        const text = Cast.toString(args.DATA);
        return text.length ? text.charCodeAt(0) & 0x7f : 0;
    }
};
