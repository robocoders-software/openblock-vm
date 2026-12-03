// Live serial connection over Web Serial (what Link's serialport session did): read/write/baudrate.
class WebSerialLink {
    /**
     * @param {SerialPort} port - port chosen by the user.
     * @param {number} baudRate - initial baud rate.
     * @param {Function} onData - called with a Uint8Array for every chunk received.
     * @param {?object} options - optional {dataBits, stopBits} from the board's serial config.
     */
    constructor (port, baudRate, onData, options = null) {
        this.port = port;
        this.baudRate = baudRate;
        this.onData = onData;
        this.options = options || {};
        this.reader = null;
        this.isOpen = false;
    }

    async open () {
        if (this.isOpen) return;
        const open = {baudRate: this.baudRate};
        if (this.options.dataBits) open.dataBits = this.options.dataBits;
        if (this.options.stopBits) open.stopBits = this.options.stopBits;
        await this.port.open(open);
        this.isOpen = true;
        this._readLoop();
    }

    async _readLoop () {
        try {
            while (this.isOpen && this.port.readable) {
                this.reader = this.port.readable.getReader();
                try {
                    for (;;) {
                        const {value, done} = await this.reader.read(); // eslint-disable-line no-await-in-loop
                        if (done) break;
                        if (value && value.length) this.onData(value);
                    }
                } finally {
                    this.reader.releaseLock();
                    this.reader = null;
                }
            }
        } catch (e) { /* port unplugged or closed */ }
    }

    // Writes are queued: a port allows one writer at a time and commands can follow each other quickly.
    write (bytes) {
        this._writes = (this._writes || Promise.resolve()).then(async () => {
            if (!this.isOpen || !this.port.writable) return;
            const writer = this.port.writable.getWriter();
            try {
                await writer.write(bytes);
            } finally {
                writer.releaseLock();
            }
        })
            .catch(() => { /* port closed or unplugged mid-write */ });
        return this._writes;
    }

    // Reset an ESP board (EN on RTS, GPIO0 high on DTR) so it boots into the live firmware.
    async resetEsp () {
        if (!this.isOpen) return;
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        try {
            await this.port.setSignals({dataTerminalReady: false, requestToSend: true});
            await sleep(120);
            await this.port.setSignals({dataTerminalReady: false, requestToSend: false});
        } catch (e) { /* adapter without control lines */ }
    }

    // Close the port so another tool (the flasher) can use it.
    async close () {
        if (!this.isOpen) return;
        this.isOpen = false;
        try {
            if (this.reader) await this.reader.cancel();
            await this.port.close();
        } catch (e) { /* already closed */ }
    }

    async setBaudrate (baudRate) {
        if (baudRate === this.baudRate) return;
        this.baudRate = baudRate;
        if (this.isOpen) {
            await this.close();
            await this.open();
        }
    }
}

module.exports = WebSerialLink;
