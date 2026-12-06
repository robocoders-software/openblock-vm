const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const {execFileSync} = require('child_process');
const test = require('tap').test;

const {OPCODES, FEATURES, featureOf, featureOfBlock, UPLOAD_ONLY} = require('../../src/io/live/opcodes');
const {CommandClient, encode} = require('../../src/io/live/command-client');
const util = require('../../src/io/live/helpers');

const repo = path.join(__dirname, '..', '..', '..');
const extensions = path.join(repo, 'external-resources-v3', 'extensions');

test('opcodes are unique and fit the frame', t => {
    const seen = {};
    Object.keys(OPCODES).forEach(name => {
        const op = OPCODES[name];
        t.notOk(seen[op], `${name} does not reuse ${seen[op]}`);
        seen[op] = name;
        t.ok(op > 0 && op <= 0xffff, `${name} is 16 bit`);
    });
    t.end();
});

test('every opcode reaches the firmware header', t => {
    execFileSync('node', [path.join(repo, 'openblock-gui', 'scripts', 'gen-live-opcodes.js')]);
    ['openblock-live', 'openblock-live-avr'].forEach(dir => {
        const header = fs.readFileSync(path.join(repo, dir, 'opcodes.h'), 'utf8');
        Object.keys(OPCODES).forEach(name => {
            const hex = `0x${OPCODES[name].toString(16).padStart(4, '0')}`;
            t.ok(header.includes(`#define OP_${name} ${hex}`), `${dir} has OP_${name}`);
        });
        Object.keys(FEATURES).forEach(name => {
            t.ok(header.includes(`#define FEAT_${name} `), `${dir} has FEAT_${name}`);
        });
    });
    t.end();
});

test('features of commands and blocks', t => {
    t.equal(featureOf(OPCODES.OLED_PRINT), FEATURES.OLED);
    t.equal(featureOf(OPCODES.TONE), FEATURES.SOUND);
    t.equal(featureOf(OPCODES.HC_SR04_READ), FEATURES.HC_SR04);
    t.equal(featureOf(OPCODES.DHT_READ), FEATURES.DHT);
    t.equal(featureOf(OPCODES.SPI_TRANSFER), FEATURES.BUS);
    t.equal(featureOf(OPCODES.WATCH_TOUCH), FEATURES.EVENTS);
    t.equal(featureOf(OPCODES.PIN_MODE), 0);
    t.equal(featureOf(OPCODES.MILLIS), 0);
    t.equal(featureOfBlock('oled_drawLine'), FEATURES.OLED);
    t.equal(featureOfBlock('passiveBuzzer_setTempo'), FEATURES.SOUND);
    t.equal(featureOfBlock('passiveBuzzer_playRingtone'), FEATURES.BUZZER);
    t.equal(featureOfBlock('insertSourceCode_insert'), UPLOAD_ONLY);
    t.equal(featureOfBlock('mfrc522_printSectorData'), UPLOAD_ONLY);
    t.equal(featureOfBlock('motion_movesteps'), 0);
    t.end();
});

test('command client reassembles split frames and parses HELLO', async t => {
    const sent = [];
    const client = new CommandClient(bytes => sent.push(Array.from(bytes)));
    const pending = client.hello(500);
    t.same(sent[0], Array.from(encode(OPCODES.HELLO, 1, [1])));
    // Board answer, split over three notifications.
    const name = Buffer.from('Test');
    const features = Buffer.alloc(4);
    features.writeUInt32LE(FEATURES.PINS | FEATURES.EVENTS);
    const reply = [1, 7, 0, 3, ...features, name.length, ...name, 96, 20];
    const frame = [3 + reply.length, OPCODES.HELLO >> 8, OPCODES.HELLO & 255, 1, ...reply];
    client.feed(Uint8Array.from(frame.slice(0, 5)));
    client.feed(Uint8Array.from(frame.slice(5, 12)));
    client.feed(Uint8Array.from(frame.slice(12)));
    const info = await pending;
    t.equal(info.protocol, 1);
    t.equal(info.build, 7);
    t.equal(info.board, 3);
    t.equal(info.name, 'Test');
    t.equal(info.maxFrame, 96);
    t.equal(info.maxWrite, 20);
    t.ok(info.features & FEATURES.EVENTS);
    client.close();
    t.end();
});

test('hello of older firmware assumes small buffers', async t => {
    const client = new CommandClient(() => {});
    const pending = client.hello(500);
    const reply = [1, 1, 0, 1, 0, 0, 0, 0, 0];
    client.feed(Uint8Array.from([3 + reply.length, 0, 1, 1, ...reply]));
    const info = await pending;
    t.equal(info.maxFrame, 60);
    t.equal(info.maxWrite, 20);
    client.close();
    t.end();
});

test('events reach listeners and a slow command is reported', t => {
    const client = new CommandClient(() => {});
    const got = [];
    client.on(OPCODES.EVENT_PIN, payload => got.push(Array.from(payload)));
    client.feed(Uint8Array.from([5, OPCODES.EVENT_PIN >> 8, OPCODES.EVENT_PIN & 255, 0, 5, 1]));
    t.same(got, [[5, 1]]);
    t.notOk(client.hasSlowCommand());
    client.send(OPCODES.PING, [], {timeout: 100}).catch(() => {});
    t.notOk(client.hasSlowCommand());
    client.send(OPCODES.BUZZER_RINGTONE, [1], {timeout: 12000}).catch(() => {});
    t.ok(client.hasSlowCommand());
    client.close();
    t.end();
});

// A board object that records what the extension runtimes send.
const fakeBoard = (replies = {}) => {
    const sent = [];
    return {
        sent,
        device: () => ({
            parsePin: pin => {
                const text = String(pin);
                return text[0] === 'A' ? 14 + Number(text.slice(1)) : Number(text);
            },
            command: (op, bytes) => {
                sent.push([op, ...bytes]);
                return Promise.resolve(replies[op] || new Uint8Array(0));
            }
        })
    };
};
const loadLive = (name, board) => {
    const source = fs.readFileSync(path.join(extensions, name, 'live.js'), 'utf8');
    return new Function('exports', `${source};return registerLive;`)({})({OPCODES, device: board.device, util});
};

test('every live runtime handles only blocks its extension defines', t => {
    const withLive = fs.readdirSync(extensions).filter(e => fs.existsSync(path.join(extensions, e, 'live.js')));
    withLive.forEach(e => {
        const blocks = fs.readFileSync(path.join(extensions, e, 'blocks.js'), 'utf8');
        const handlers = loadLive(e, fakeBoard());
        Object.keys(handlers).forEach(name => {
            t.ok(blocks.includes(`Blockly.Blocks.${name} =`), `${e}: ${name} is a block`);
        });
        const index = fs.readFileSync(path.join(extensions, e, 'index.js'), 'utf8');
        t.ok(index.includes("live: 'live.js'"), `${e} lists its live.js`);
    });
    t.end();
});

test('long text goes out in pieces', async t => {
    const board = fakeBoard();
    await loadLive('lcd', board).lcd_print({DATA: 'x'.repeat(70)});
    t.same(board.sent.map(s => s[1]), [32, 32, 6]);
    const oled = fakeBoard();
    await loadLive('oled', oled).oled_print({DATA: 'y'.repeat(130), EOL: 'warp'});
    t.same(oled.sent.map(s => [s[1], s[2]]), [[0, 60], [0, 60], [1, 10]], 'only the last piece ends the line');
    const tts = fakeBoard();
    await loadLive('chineseTTS', tts).chineseTTS_say({TEXT: 'a'.repeat(130)});
    t.same(tts.sent.map(s => s[2]), [60, 60, 10]);
    t.end();
});

test('stepper, sharp IR and RFID block data', async t => {
    const left = new Uint8Array(4);
    const board = fakeBoard({[OPCODES.STEPPER_LEFT]: left, [OPCODES.SHARPIR_READ]: Uint8Array.from([30, 0])});
    const stepper = loadLive('stepper', board);
    await stepper.stepper_init({MODE: '0', PIN1: '8', PIN2: '9', PIN3: '10', PIN4: '11', REV: '2048'});
    await stepper.stepper_move({STEPS: '-4', RPM: '60'});
    t.same(board.sent[0], [OPCODES.STEPPER_INIT, 0, 8, 9, 10, 11, 0, 8]);
    t.same(board.sent[1].slice(0, 5), [OPCODES.STEPPER_MOVE, 252, 255, 255, 255], 'negative steps wrap');
    const sharp = loadLive('sharpIR', fakeBoard({[OPCODES.SHARPIR_READ]: Uint8Array.from([30, 0])}));
    await sharp.sharpIR_init({NO: '1', PIN: 'A0', MODEL: 'GP2Y0A02YK0F'});
    t.equal(await sharp.sharpIR_readDistance({NO: '1'}), 30);
    const block = new Uint8Array(17);
    block[0] = 1;
    new DataView(block.buffer).setFloat32(1, 2.5, true);
    const rfid = loadLive('mfrc522', fakeBoard({[OPCODES.RFID_READ_BLOCK]: block}));
    t.ok(await rfid.mfrc522_readBlockData({BLOCK: '4'}));
    t.equal(rfid.mfrc522_getBlockData({TYPE: 'number'}), 2.5);
    t.end();
});

test('live peripheral gates blocks the firmware lacks and dispatches events', async t => {
    global.window = global;
    const navigatorStub = {serial: {addEventListener () {}}};
    Object.defineProperty(global, 'navigator', {value: navigatorStub, configurable: true});
    const LivePeripheral = require('../../src/devices/common/live-peripheral'); // eslint-disable-line global-require
    const runtime = new EventEmitter();
    runtime.registerPeripheralExtension = () => {};
    runtime.setRealtimeBaudrate = () => {};
    runtime.isRealtimeMode = () => true;
    const peripheral = new LivePeripheral(runtime, 'dev', 'orig_dev', [], {baudRate: 115200}, {});
    const sent = [];
    peripheral._client = new CommandClient(bytes => sent.push(Array.from(bytes)));
    peripheral._isLive = true;
    peripheral._info = {protocol: 1, features: FEATURES.PINS};
    peripheral._missing = {};
    const missing = [];
    runtime.on('LIVE_FEATURE_MISSING', name => missing.push(name));
    t.equal(await peripheral.command(OPCODES.OLED_PRINT, [0, 1, 65]), null, 'not sent');
    await peripheral.command(OPCODES.OLED_PRINT, [0, 1, 65]);
    t.same(missing, ['OLED'], 'warned once');
    t.equal(sent.length, 0);
    peripheral.command(OPCODES.PIN_MODE, [2, 1], {reply: false});
    t.equal(sent.length, 1, 'a command every firmware has is sent');

    const levels = [];
    peripheral._info.features |= FEATURES.EVENTS;
    peripheral.watchPin(5, 2, 5, level => levels.push(level));
    t.same(sent[1].slice(1, 3), [OPCODES.WATCH_PIN >> 8, OPCODES.WATCH_PIN & 255]);
    peripheral._dispatchWatch('pin', 5, 1);
    peripheral._dispatchWatch('pin', 6, 1);
    t.same(levels, [1], 'only the watched pin');
    runtime.emit('PROJECT_STOP_ALL');
    t.same(peripheral._watches, [], 'a stopped project drops its watches');
    peripheral._stopHeartbeat();
    t.end();
});

test('pairing: the cable adds this laptop, a refused Bluetooth laptop is told so', async t => {
    global.window = global;
    const store = {};
    global.localStorage = {
        getItem: k => store[k] || null,
        setItem: (k, v) => {
            store[k] = v;
        }
    };
    const navigatorStub = {serial: {addEventListener () {}}};
    Object.defineProperty(global, 'navigator', {value: navigatorStub, configurable: true});
    const LivePeripheral = require('../../src/devices/common/live-peripheral'); // eslint-disable-line global-require
    const runtime = new EventEmitter();
    runtime.registerPeripheralExtension = () => {};
    runtime.setRealtimeBaudrate = () => {};
    runtime.isRealtimeMode = () => true;
    const peripheral = new LivePeripheral(runtime, 'dev', 'orig_dev', [], {baudRate: 115200}, {});
    const replies = {};
    const asked = [];
    peripheral._client = {
        close () {},
        send: op => {
            asked.push(op);
            return Promise.resolve(replies[op]);
        }
    };
    replies[OPCODES.AUTH_NONCE] = new Uint8Array(16).fill(7);
    replies[OPCODES.KEY_ADD] = new Uint8Array([1]);
    const link = {isBle: false};
    peripheral._serialport = {link, isConnected: () => false};

    t.equal(await peripheral._pair(), true);
    t.equal(peripheral.pairing, 'paired', 'by cable the key goes in');
    t.ok(asked.includes(OPCODES.KEY_ADD));

    link.isBle = true;
    replies[OPCODES.AUTH] = new Uint8Array([0]);
    t.equal(await peripheral._pair(), false, 'over Bluetooth a wrong proof is refused');
    t.equal(peripheral.pairing, 'refused');
    // The link is closed by the time the Connected window asks.
    const err = await peripheral.startLive().catch(e => e);
    t.equal(err.code, 'NOT_PAIRED', 'asked late, still told why');

    replies[OPCODES.AUTH] = new Uint8Array([1]);
    t.equal(await peripheral._pair(), true);
    t.equal(peripheral.pairing, 'paired', 'a trusted laptop gets in');

    replies[OPCODES.AUTH_NONCE] = new Uint8Array(0);
    await peripheral._pair();
    t.equal(peripheral.pairing, null, 'firmware without pairing: nothing to say');
    peripheral._stopHeartbeat();
    t.end();
});

test('byte helpers', t => {
    t.same(util.i16(-2), [254, 255]);
    t.same(util.i16(70000), [255, 127], 'clamped');
    t.same(util.u16(258), [2, 1]);
    t.same(util.i32(-4), [252, 255, 255, 255]);
    t.same(util.f32(1.5), [0, 0, 192, 63]);
    t.same(util.latin1('héllo', 3), [3, 104, 233, 108]);
    t.same(util.utf8('é', 8), [2, 195, 169]);
    t.same(util.pieces('abcde', 2), ['ab', 'cd', 'e']);
    t.same(util.pieces('', 2), ['']);
    t.end();
});

test('wifi link sends the board key first; https pages cannot use it', async t => {
    const sent = [];
    class FakeSocket {
        constructor (url) {
            this.url = url;
            FakeSocket.last = this;
            setTimeout(() => this.onopen(), 1);
        }
        send (bytes) {
            sent.push(Array.from(bytes));
        }
        close () {}
    }
    global.window = global;
    global.WebSocket = FakeSocket;
    global.location = {protocol: 'http:', hostname: '192.168.1.5'};
    // eslint-disable-next-line global-require
    const {WebSocketLink, canUseWifiLink} = require('../../src/io/websocket-link');
    t.ok(canUseWifiLink());
    global.location = {protocol: 'https:', hostname: 'studio.example.com'};
    t.notOk(canUseWifiLink(), 'an https page cannot open ws://');
    global.location = {protocol: 'https:', hostname: 'localhost'};
    t.ok(canUseWifiLink(), 'localhost can');
    const link = new WebSocketLink('192.168.1.23', 'ab12', () => {});
    await link.open();
    t.equal(FakeSocket.last.url, 'ws://192.168.1.23:81');
    t.same(sent[0], [97, 98, 49, 50], 'the key is the first message');
    link.write([1, 2, 3]);
    t.same(sent[1], [1, 2, 3]);
    t.end();
});
