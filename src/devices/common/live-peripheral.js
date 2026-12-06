const formatMessage = require('format-message');
const Buffer = require('buffer').Buffer;

const ArduinoPeripheral = require('./arduino-peripheral');
const Base64Util = require('../../util/base64-util');
const {CommandClient} = require('../../io/live/command-client');
const {OPCODES, FEATURES, PROTOCOL_VERSION, featureOf} = require('../../io/live/opcodes');
const {boardKey, answerChallenge, unhex} = require('../../io/board-key');

const NoLiveFirmware = formatMessage({
    id: 'livePeripheral.connection.noFirmware',
    default: 'The board did not answer. Install the live-mode firmware first (Settings, then Firmware).',
    description: 'label for connect live firmware timeout'
});

const WrongProtocol = formatMessage({
    id: 'livePeripheral.connection.wrongProtocol',
    default: 'The board runs another version of the live protocol. Update its firmware in the connect dialog.',
    description: 'label for a board whose live firmware does not match this app'
});

const NotPaired = formatMessage({
    id: 'livePeripheral.connection.notPaired',
    default: 'This laptop is not paired with this board yet. Connect it with the cable once, then Bluetooth works.',
    description: 'label for a board that refuses a laptop it was never plugged into'
});

const PingInterval = 1000;
const PingTimeout = 2200;
const Mode = {Input: 0, Output: 1, InputPullup: 2};

/**
 * A board that runs the openblock-live firmware: live mode sends one command per block action (see
 * docs/live-protocol.md) over USB serial or Bluetooth. Connection, upload and firmware handling are the same as
 * ArduinoPeripheral; only the live (realtime) half is replaced.
 */
class LivePeripheral extends ArduinoPeripheral {
    constructor (runtime, deviceId, originalDeviceId, pnpidList, serialConfig, diveceOpt) {
        super(runtime, deviceId, originalDeviceId, pnpidList, serialConfig, diveceOpt);
        this._client = null;
        this._info = null;
        // 'paired': this laptop is on the board's trusted list (added by cable, or proved over Bluetooth);
        // 'refused': the board did not accept this laptop over Bluetooth; null: firmware without pairing, or Wi-Fi.
        this.pairing = null;
        this._pingTimer = null;
        this._lastPong = 0;
        this._generation = 0;
        // Pins the program watches (interrupt blocks, touch): kept so a reconnected board gets them again.
        this._watches = [];
        runtime.on('PROJECT_STOP_ALL', () => this.clearWatches());
    }

    /**
     * What the connected firmware said about itself (protocol, build, board, features), or null.
     * @return {?object} the HELLO reply.
     */
    get firmwareInfo () {
        return this._info;
    }

    _onConnect () {
        this.pairing = null; // a new link: whether this laptop is trusted is found out again at HELLO
        super._onConnect();
        // ESP boards: a board that was left running is restarted so the handshake starts from a clean boot.
        if (this.resetOnConnect && this._serialport && this._serialport.resetEsp) this._serialport.resetEsp();
        // A board reached over Bluetooth or Wi-Fi starts in live mode (one running a program finds out at HELLO).
        const link = this._serialport && this._serialport.link;
        if (link && (link.isBle || link.isWifi) && !this._runtime.isRealtimeMode()) this._runtime.setRealtimeMode(true);
    }

    _onMessage (base64) {
        if (this._runtime.isRealtimeMode()) {
            if (this._client) this._client.feed(Base64Util.base64ToUint8Array(base64));
        } else {
            this._runtime.emit(this._runtime.constructor.PERIPHERAL_RECIVE_DATA, Buffer.from(base64, 'base64'));
        }
    }

    _startHeartbeat () {
        if (!this._runtime.isRealtimeMode() || !this.isConnected()) return;
        this._stopHeartbeat();
        const generation = ++this._generation;
        this._client = new CommandClient(bytes => this.send(bytes));
        this._client.on(OPCODES.EVENT_PIN, payload => this._dispatchWatch('pin', payload[0], payload[1]));
        this._client.on(OPCODES.EVENT_TOUCH, payload => this._dispatchWatch('touch', payload[0], payload[1]));
        // A Bluetooth board that runs an uploaded program has no live link to say HELLO on.
        const link = this._serialport && this._serialport.link;
        if (link && link.program) {
            this._noLive();
            return;
        }
        // The board may still be booting (a USB connection resets it): try HELLO until the ready time is used up.
        const deadline = Date.now() + 6500;
        const attempt = () => {
            this._client.hello(1200).then(info => {
                if (generation !== this._generation) return;
                if (info.protocol !== PROTOCOL_VERSION) {
                    this._stopHeartbeat();
                    this._serialport.handleRealtimeDisconnectError(WrongProtocol);
                    return;
                }
                this._info = info;
                return this._pair().then(paired => {
                    if (generation !== this._generation) return;
                    if (!paired) {
                        // Say why, then let go of the board: a half-open link that takes no commands helps nobody.
                        this._stopHeartbeat();
                        this._serialport.handleRealtimeDisconnectError(NotPaired);
                        this.disconnect();
                        return;
                    }
                    this._missing = {};
                    this._sendWatches();
                    this._probeChunk(generation);
                    this._isLive = true;
                    this._serialport.handleRealtimeConnectSucess();
                    this._lastPong = Date.now();
                    this._pingTimer = window.setInterval(() => this._ping(generation), PingInterval);
                });
            })
                .catch(() => {
                    if (generation !== this._generation) return;
                    if (Date.now() < deadline) {
                        attempt();
                    } else {
                        this._noLive();
                    }
                });
        };
        attempt();
    }

    // Pairing. Over USB (someone holds the board) this laptop's key joins the board's trusted list; over Bluetooth
    // the board wants proof, HMAC-SHA256(key, nonce), before it takes commands. Firmware from before pairing answers
    // AUTH_NONCE with an empty frame: nothing to do. Wi-Fi has its own key.
    async _pair () {
        const link = this._serialport && this._serialport.link;
        this.pairing = null;
        if (link && link.isWifi) return true;
        const nonce = await this._client.send(OPCODES.AUTH_NONCE, [], {timeout: 2000}).catch(() => null);
        if (!nonce || nonce.length < 16) return true;
        if (!link || !link.isBle) {
            const added = await this._client.send(OPCODES.KEY_ADD, Array.from(unhex(boardKey())), {timeout: 2000})
                .catch(() => null);
            if (added && added[0] === 1) this.pairing = 'paired';
            return true;
        }
        // No storage for the key (site data blocked): this laptop cannot prove anything, so it is not paired.
        const proof = await answerChallenge(nonce.slice(0, 16)).catch(() => null);
        const ok = proof && await this._client.send(OPCODES.AUTH, Array.from(proof), {timeout: 2000})
            .catch(() => null);
        this.pairing = ok && ok[0] === 1 ? 'paired' : 'refused';
        return this.pairing === 'paired';
    }

    // The board runs an uploaded program (no HELLO over USB, or only the update service over Bluetooth): stay
    // connected and tell the GUI, which offers to install the live firmware when Run is pressed (by cable or over
    // Bluetooth). A Bluetooth live link that stops answering, or Wi-Fi, has nothing else to talk to: an error.
    _noLive () {
        const link = this._serialport && this._serialport.link;
        if (link && (link.isWifi || (link.isBle && !link.program))) {
            this._serialport.handleRealtimeDisconnectError(NoLiveFirmware);
            return;
        }
        this._runtime.setRealtimeMode(false);
        this._runtime.emit('PERIPHERAL_LIVE_UNAVAILABLE', {deviceId: this._deviceId});
    }

    /**
     * Get the board ready for Run: (re)check with HELLO that it runs the live firmware.
     * @return {Promise} resolves when live commands work. Rejects with error.code: 'NO_LIVE' (the board runs an
     * uploaded program, by cable or over Bluetooth), 'NOT_PAIRED' (refused over Bluetooth: this laptop never
     * connected by cable), 'LOST' (error.message says why: wrong
     * firmware, link gone), 'TIMEOUT'.
     */
    startLive () {
        if (this.isReady()) return Promise.resolve();
        // The board may have refused this laptop (and the link closed) before anyone asked.
        if (!this.isConnected()) {
            return Promise.reject(this.pairing === 'refused' ?
                Object.assign(new Error('This laptop is not paired with this board.'), {code: 'NOT_PAIRED'}) :
                Object.assign(new Error('Not connected.'), {code: 'LOST'}));
        }
        const rt = this._runtime;
        const C = rt.constructor;
        return new Promise((resolve, reject) => {
            const on = {};
            const finish = (code, message) => {
                window.clearTimeout(on.timer);
                rt.removeListener(C.PERIPHERAL_REALTIME_CONNECT_SUCCESS, on.ready);
                rt.removeListener('PERIPHERAL_LIVE_UNAVAILABLE', on.missing);
                rt.removeListener(C.PERIPHERAL_REALTIME_CONNECTION_LOST_ERROR, on.lost);
                if (code) reject(Object.assign(new Error(message), {code}));
                else resolve();
            };
            on.ready = () => finish(null);
            on.missing = () => finish('NO_LIVE', 'The board runs an uploaded program.');
            on.lost = data => {
                if (this.pairing === 'refused') finish('NOT_PAIRED', 'This laptop is not paired with this board.');
                else {
                    finish('LOST', (data && typeof data.message === 'string' && data.message) ||
                        'The live connection did not start.');
                }
            };
            // HELLO gives up after ~7 s; past that something else is wrong (a board that never answers at all).
            on.timer = window.setTimeout(() => finish('TIMEOUT',
                'The board did not answer. Check that it is switched on and connected, then press Run again.'), 15000);
            rt.on(C.PERIPHERAL_REALTIME_CONNECT_SUCCESS, on.ready);
            rt.on('PERIPHERAL_LIVE_UNAVAILABLE', on.missing);
            rt.on(C.PERIPHERAL_REALTIME_CONNECTION_LOST_ERROR, on.lost);
            if (rt.isRealtimeMode()) this._startHeartbeat();
            else rt.setRealtimeMode(true); // starts the heartbeat (HELLO)
        });
    }

    // While the board runs live, text sent from the console is for the program's "serial read" blocks: the board's
    // own serial port carries the live commands.
    write (data) {
        if (this._runtime.isRealtimeMode() && this._isLive) {
            if (!this._runtime.liveSerialInput) this._runtime.liveSerialInput = [];
            const queue = this._runtime.liveSerialInput;
            Buffer.from(data).forEach(b => queue.push(b));
            return;
        }
        super.write(data);
    }

    _ping (generation) {
        if (generation !== this._generation || !this._client) return;
        // The board is busy with a long command and cannot answer pings: not a lost connection.
        if (this._client.hasSlowCommand()) {
            this._lastPong = Date.now();
            return;
        }
        this._client.send(OPCODES.PING, [], {timeout: PingTimeout}).then(() => {
            this._lastPong = Date.now();
        })
            .catch(() => {
                if (generation !== this._generation || !this._isLive) return;
                // A ping sent just before a long command cannot be answered while the board is busy.
                if (this._client && this._client.hasSlowCommand()) return;
                this._isLive = false;
                this._serialport.handleRealtimeDisconnectError(NoLiveFirmware);
            });
    }

    _stopHeartbeat () {
        this._generation++;
        if (this._pingTimer) {
            window.clearInterval(this._pingTimer);
            this._pingTimer = null;
        }
        if (this._client) {
            this._client.close();
            this._client = null;
        }
        this._isLive = false;
    }

    // Nothing to tear down besides the client (see _stopHeartbeat).
    _handleProgramModeUpdate () {
        if (this._runtime.isRealtimeMode()) {
            this._startHeartbeat();
        } else {
            this._stopHeartbeat();
        }
    }

    isReady () {
        return this._runtime.isRealtimeMode() && this._isLive && !!this._client;
    }

    /**
     * @param {number} opcode - the command.
     * @param {Array.<number>} payload - argument bytes.
     * @param {object} options - see CommandClient.send.
     * @return {Promise.<?Uint8Array>} reply payload, or null when the board is not ready or did not answer.
     */
    command (opcode, payload = [], options = {}) {
        if (!this.isReady()) return Promise.resolve(null);
        // A block the firmware has no code for: say so once instead of waiting for answers that never come.
        const feature = featureOf(opcode);
        if (feature && this._info && !(this._info.features & feature)) {
            if (!this._missing[feature]) {
                this._missing[feature] = true;
                const name = Object.keys(FEATURES).find(k => FEATURES[k] === feature);
                this._runtime.emit('LIVE_FEATURE_MISSING', name);
            }
            return Promise.resolve(null);
        }
        return this._client.send(opcode, payload, options).catch(() => null);
    }

    // Over Bluetooth: find the biggest write the board takes whole (a padded ping that must be answered), within what
    // the board says it can take (HELLO), so long commands do not need many 20 byte packets.
    async _probeChunk (generation) {
        const link = this._serialport && this._serialport.link;
        const client = this._client;
        const info = this._info;
        if (!link || !link.isBle || !link.setChunk || !client || !info) return;
        const sizes = [180, 100].filter(size => size <= info.maxWrite && size <= info.maxFrame);
        for (const size of sizes) {
            link.setChunk(size);
            try {
                // eslint-disable-next-line no-await-in-loop
                await client.send(OPCODES.PING, new Array(size - 4).fill(0), {timeout: 900});
                return;
            } catch (e) {
                if (generation !== this._generation || this._client !== client) return;
            }
        }
        link.setChunk(20);
    }

    _dispatchWatch (kind, pin, value) {
        this._watches.filter(w => w.kind === kind && w.pin === pin).forEach(w => w.handler(value));
    }

    _sendWatches () {
        this._watches.forEach(w => this._sendWatch(w, false));
    }

    _sendWatch (w, off) {
        if (w.kind === 'pin') {
            const debounce = w.debounce || 0;
            this.command(OPCODES.WATCH_PIN, [w.pin, off ? 0 : w.mode, debounce & 255, debounce >> 8], {reply: false});
        } else {
            const threshold = off ? 0 : w.threshold;
            this.command(OPCODES.WATCH_TOUCH, [w.pin, threshold & 255, threshold >> 8], {reply: false});
        }
    }

    /**
     * Call handler(level) whenever the pin changes the way the mode says (the board polls the pin and tells us).
     * @param {number} pin - pin number.
     * @param {number} mode - 1 any change, 2 rising, 3 falling.
     * @param {number} debounce - ms a change must hold before it counts.
     * @param {Function} handler - called with the new level.
     */
    watchPin (pin, mode, debounce, handler) {
        this.unwatchPin(pin);
        const w = {kind: 'pin', pin, mode, debounce, handler};
        this._watches.push(w);
        this._sendWatch(w, false);
    }

    unwatchPin (pin) {
        this._watches.filter(w => w.kind === 'pin' && w.pin === pin).forEach(w => this._sendWatch(w, true));
        this._watches = this._watches.filter(w => !(w.kind === 'pin' && w.pin === pin));
    }

    /**
     * Call handler(touched) when a touch pad crosses the threshold (ESP32, ESP32-S3).
     * @param {number} pin - touch pad pin.
     * @param {number} threshold - reading that counts as touched.
     * @param {Function} handler - called with 1 (touched) or 0 (released).
     */
    watchTouch (pin, threshold, handler) {
        this._watches = this._watches.filter(w => !(w.kind === 'touch' && w.pin === pin));
        const w = {kind: 'touch', pin, threshold, handler};
        this._watches.push(w);
        this._sendWatch(w, false);
    }

    clearWatches () {
        this._watches.forEach(w => this._sendWatch(w, true));
        this._watches = [];
    }

    /**
     * The "attach interrupt ... executes" block in live mode: every event runs the blocks inside it.
     * @param {string} pin - the pin menu value.
     * @param {string} mode - RISING, FALLING, CHANGE or LOW.
     * @param {object} util - the block utility of the running block.
     */
    attachInterruptLive (pin, mode, util) {
        const target = util.target;
        const runtime = util.runtime;
        const branch = target.blocks.getBranch(util.thread.peekStack(), 1);
        if (!branch) return;
        const modeNumber = {CHANGE: 1, RISING: 2, FALLING: 3, LOW: 3}[mode] || 1;
        this.watchPin(this.parsePin(pin), modeNumber, 5, () => {
            // One run at a time: an event during a run is dropped (like an interrupt that is already being served).
            if (!runtime.threads.some(t => t.topBlock === branch)) runtime._pushThread(branch, target);
        });
    }

    detachInterruptLive (pin) {
        this.unwatchPin(this.parsePin(pin));
    }

    _u32 (reply) {
        if (!reply || reply.length < 4) return null;
        return new DataView(reply.buffer, reply.byteOffset, 4).getUint32(0, true);
    }

    millis () {
        return this.command(OPCODES.MILLIS, []).then(r => this._u32(r));
    }

    micros () {
        return this.command(OPCODES.MICROS, []).then(r => this._u32(r));
    }

    shiftIn (dataPin, clockPin, msbFirst) {
        return this.command(OPCODES.SHIFT_IN, [this.parsePin(dataPin), this.parsePin(clockPin), msbFirst ? 1 : 0])
            .then(r => {
                if (r && r.length) return r[0];
                return null;
            });
    }

    shiftOut (dataPin, clockPin, msbFirst, value) {
        return this.command(OPCODES.SHIFT_OUT,
            [this.parsePin(dataPin), this.parsePin(clockPin), msbFirst ? 1 : 0, Number(value) & 255], {reply: false});
    }

    dacWrite (pin, value) {
        const v = Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
        return this.command(OPCODES.DAC_WRITE, [this.parsePin(pin), v], {reply: false});
    }

    touchRead (pin) {
        return this.command(OPCODES.TOUCH_READ, [this.parsePin(pin)]).then(r => {
            if (r && r.length >= 2) return r[0] | (r[1] << 8);
            return null;
        });
    }

    /**
     * @param {number} address - 7 bit I2C address.
     * @param {Array.<number>} bytes - what to send (at most 30).
     * @return {Promise.<?number>} Wire's status code (0 = ok), or null.
     */
    i2cWrite (address, bytes) {
        return this.command(OPCODES.I2C_WRITE, [address, bytes.length, ...bytes]).then(r => {
            if (r && r.length) return r[0];
            return null;
        });
    }

    /**
     * @param {number} address - 7 bit I2C address.
     * @param {number} length - bytes to read (at most 32).
     * @return {Promise.<?object>} {status, bytes}, or null.
     */
    i2cRead (address, length) {
        return this.command(OPCODES.I2C_READ, [address, length]).then(r => {
            if (r && r.length) return {status: r[0], bytes: Array.from(r.slice(1))};
            return null;
        });
    }

    i2cScan () {
        return this.command(OPCODES.I2C_SCAN, []).then(r => {
            if (r && r.length) return Array.from(r.slice(1, 1 + r[0]));
            return [];
        });
    }

    /**
     * @param {number} csPin - chip select pin.
     * @param {number} mode - SPI mode 0-3.
     * @param {number} hz - clock speed.
     * @param {Array.<number>} bytes - what to send (at most 60).
     * @return {Promise.<?Array.<number>>} the bytes read back.
     */
    spiTransfer (csPin, mode, hz, bytes) {
        return this.command(OPCODES.SPI_TRANSFER,
            [csPin, mode, hz & 255, (hz >> 8) & 255, (hz >> 16) & 255, (hz >>> 24) & 255, bytes.length, ...bytes])
            .then(r => {
                if (r) return Array.from(r);
                return null;
            });
    }

    pauseLink () {
        // The flasher takes the port: stop the protocol first, resume() restarts it.
        this._stopHeartbeat();
        return super.pauseLink();
    }

    setPinMode (pin, mode) {
        const m = {INPUT: Mode.Input, OUTPUT: Mode.Output, INPUT_PULLUP: Mode.InputPullup}[mode] || 0;
        return this.command(OPCODES.PIN_MODE, [this.parsePin(pin), m], {reply: false});
    }

    setDigitalOutput (pin, level) {
        return this.command(OPCODES.DIGITAL_WRITE, [this.parsePin(pin), this.parseLevel(level)], {reply: false});
    }

    setPwmOutput (pin, value) {
        const v = Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
        return this.command(OPCODES.ANALOG_WRITE, [this.parsePin(pin), v], {reply: false});
    }

    readDigitalPin (pin) {
        return this.command(OPCODES.DIGITAL_READ, [this.parsePin(pin)]).then(r => {
            if (r && r.length) return r[0];
            return null;
        });
    }

    readAnalogPin (pin) {
        return this.command(OPCODES.ANALOG_READ, [this.parsePin(pin)]).then(r => {
            if (r && r.length >= 2) return r[0] | (r[1] << 8);
            return null;
        });
    }

    setServoOutput (pin, value) {
        const v = Math.max(0, Math.min(180, Math.round(Number(value) || 0)));
        return this.command(OPCODES.SERVO_WRITE, [this.parsePin(pin), v], {reply: false});
    }
}

module.exports = LivePeripheral;
