// Live link over Bluetooth LE with the same shape as WebSerialLink (open/close/write/setBaudrate/isOpen), so the
// protocol client does not care which one it talks through. The board runs the live-mode firmware (openblock-live)
// service: we write to RX, it notifies on TX.
const NUS_SERVICE = '4f424c49-5645-4c49-5645-000000000001';
const NUS_RX = '4f424c49-5645-4c49-5645-000000000002';
const NUS_TX = '4f424c49-5645-4c49-5645-000000000003';
// The Pico W's Bluetooth library ships a ready-made Nordic UART service; its live firmware uses that one.
const NORDIC_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NORDIC_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const NORDIC_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
// The Bluetooth update service: in the ESP32 live firmware and every program uploaded to one (compile-server bleWrap).
const OTA_SERVICE = '6f5e0001-6f5e-4b8a-9c3d-0b10ec4ab1e0';
const WRITE_CHUNK = 20; // safe before the MTU is known; the protocol client probes for a bigger size (setChunk)

class BleSerialLink {
    /**
     * @param {BluetoothDevice} device - the board picked in the browser's Bluetooth chooser.
     * @param {Function} onData - called with a Uint8Array for every notification.
     * @param {?Function} onLost - called when the board drops the connection on its own.
     */
    constructor (device, onData, onLost = null) {
        this.device = device;
        this.onData = onData;
        this.onLost = onLost;
        this.isOpen = false;
        this.isBle = true;
        // true when the board runs an uploaded program: no live link, only the update service. Connected all the
        // same, so Run can put the live firmware back over Bluetooth.
        this.program = false;
        this._rx = null;
        this._tx = null;
        this._chunk = WRITE_CHUNK;
        this._handleNotify = this._handleNotify.bind(this);
        this._handleGone = this._handleGone.bind(this);
    }

    async open () {
        if (this.isOpen) return;
        try {
            await this._open();
        } catch (e) {
            try {
                this.device.gatt.disconnect();
            } catch (e2) { /* already gone */ }
            throw e;
        }
    }

    async _open () {
        const server = await this.device.gatt.connect();
        this.program = false;
        this._rx = null;
        let service;
        let rx = NUS_RX;
        let tx = NUS_TX;
        try {
            service = await server.getPrimaryService(NUS_SERVICE);
        } catch (e) {
            try {
                service = await server.getPrimaryService(NORDIC_SERVICE);
            } catch (e2) {
                await server.getPrimaryService(OTA_SERVICE); // neither: not one of our boards (throws)
                this.program = true;
                this.device.addEventListener('gattserverdisconnected', this._handleGone);
                this.isOpen = true;
                return;
            }
            rx = NORDIC_RX;
            tx = NORDIC_TX;
        }
        this._rx = await service.getCharacteristic(rx);
        this._tx = await service.getCharacteristic(tx);
        this._tx.addEventListener('characteristicvaluechanged', this._handleNotify);
        await this._tx.startNotifications();
        this.device.addEventListener('gattserverdisconnected', this._handleGone);
        this.isOpen = true;
    }

    _handleNotify (event) {
        const v = event.target.value;
        this.onData(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    }

    _handleGone () {
        if (!this.isOpen) return; // closed on purpose
        this.isOpen = false;
        if (this.onLost) this.onLost();
    }

    // Writes are queued: one GATT operation at a time.
    write (bytes) {
        this._writes = (this._writes || Promise.resolve()).then(async () => {
            if (!this.isOpen || !this._rx) return;
            for (let i = 0; i < bytes.length; i += this._chunk) {
                // eslint-disable-next-line no-await-in-loop
                await this._rx.writeValueWithoutResponse(bytes.slice(i, i + this._chunk));
            }
        })
            .catch(() => { /* link closed mid-write */ });
        return this._writes;
    }

    /**
     * Bytes per write. The browser cannot ask the negotiated MTU, so the protocol client tries bigger sizes.
     * @param {number} size - bytes per write (20 is always safe).
     */
    setChunk (size) {
        this._chunk = Math.max(WRITE_CHUNK, size);
    }

    close () {
        if (!this.isOpen) return Promise.resolve();
        this.isOpen = false;
        this.program = false; // what runs after a restart is only known at the next open
        try {
            if (this._tx) this._tx.removeEventListener('characteristicvaluechanged', this._handleNotify);
            this.device.removeEventListener('gattserverdisconnected', this._handleGone);
            this.device.gatt.disconnect();
        } catch (e) { /* already gone */ }
        return Promise.resolve();
    }

    setBaudrate () {
        return Promise.resolve(); // no baud rate over Bluetooth
    }

    resetEsp () {
        return Promise.resolve(); // the board is already running
    }
}

module.exports = {BleSerialLink, NUS_SERVICE, NORDIC_SERVICE, OTA_SERVICE};
