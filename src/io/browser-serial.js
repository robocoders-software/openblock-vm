const Buffer = require('buffer').Buffer;
require('./serial-fallback'); // decides navigator.serial (polyfill, or hidden in the desktop app) before any use
const Serialport = require('./serialport');
const WebSerialLink = require('./web-serial-link');
const {BleSerialLink, NUS_SERVICE, NORDIC_SERVICE, OTA_SERVICE} = require('./ble-serial-link');
const {WebSocketLink, canUseWifiLink, wifiKeys, rememberWifiKey} = require('./websocket-link');

// Id of the "pick any USB board" entry shown in the connection dialog.
const WEB_SERIAL_ID = '__webserial__';
const OTHER_ID = '__webserial_other__';
const BLE_ID = '__webble__';
const WIFI_ID = '__wifi__';
// Shown under the cable-free tiles: those links only exist once the live firmware is on the board.
const LIVE_NOTE = 'Needs live firmware: install it over USB first';
const WIFI_KEY = 'openblock.wifi.ip';
const GRANTED_PREFIX = 'granted:';
// Common USB serial chips, for a readable name next to the board.
const CHIPS = {'10C4:EA60': 'CP2102',
    '1A86:7523': 'CH340',
    '1A86:55D4': 'CH9102',
    '0403:6001': 'FT232',
    '303A:1001': 'ESP32 USB'};
const NOT_USB = 'That is a system port, not a USB board. Pick the port that appears when you plug your board in.';

/**
 * Browser replacement for the Link `Serialport` socket: same methods and runtime events, but the board is opened
 * directly with Web Serial, so the connection dialog, live mode and the serial monitor work without the
 * Link app. Uploads do not go through here (see web-uploader.js).
 */
class BrowserSerial {
    /**
     * @param {Runtime} runtime - the OpenBlock runtime.
     * @param {string} deviceId - the id of the device using this transport.
     * @param {object} peripheralOptions - {filters: {pnpid: [...]}} like the Link discover request.
     * @param {?Function} connectCallback - called once connected.
     * @param {?Function} resetCallback - called when the connection is lost.
     */
    constructor (runtime, deviceId, peripheralOptions, connectCallback = null, resetCallback = null) {
        this.isBrowser = true;
        this._runtime = runtime;
        this._deviceId = deviceId;
        this._connectCallback = connectCallback;
        this._resetCallback = resetCallback;
        // Boards whose live firmware also speaks Bluetooth LE get a second entry in the connection dialog.
        this._ble = !!(peripheralOptions && peripheralOptions.ble) && typeof navigator !== 'undefined' &&
            !!navigator.bluetooth;
        // ...and a Wi-Fi entry when the page may open ws:// connections.
        this._wifi = !!(peripheralOptions && peripheralOptions.wifi) && canUseWifiLink();
        this._pnpid = (peripheralOptions && peripheralOptions.filters && peripheralOptions.filters.pnpid) || ['*'];
        this._connected = false;
        this._onMessage = null;
        this._available = {};
        this._ports = [];
        this.link = null;
        this.port = null;
        this._onUnplug = this._onUnplug.bind(this);
        navigator.serial.addEventListener('disconnect', this._onUnplug);
        this._list();
    }

    // "USB\VID_2341&PID_0043" -> {vid, pid}; '*' matches everything.
    _matches (info) {
        return this._pnpid.some(p => {
            if (p === '*') return true;
            const m = /VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(p);
            return !!m && parseInt(m[1], 16) === info.usbVendorId && parseInt(m[2], 16) === info.usbProductId;
        });
    }

    // One {usbVendorId} filter per vendor in the board family's USB ids; none (any port) for "show all".
    _vendorFilters () {
        const ids = new Set();
        this._pnpid.forEach(p => {
            const m = /VID_([0-9A-F]{4})/i.exec(p);
            if (m) ids.add(parseInt(m[1], 16));
        });
        return Array.from(ids, usbVendorId => ({usbVendorId}));
    }

    // Offer the picker plus the boards this site was already allowed to use (no popup needed for those).
    async _list () {
        const rt = this._runtime.constructor;
        // One entry: the USB boards of this family. With "Show all connectable devices" ticked: any USB serial
        // device instead (clones, unusual adapters).
        const all = this._pnpid.indexOf('*') !== -1;
        this._available = all ?
            {[OTHER_ID]: {name: 'Any USB device', peripheralId: OTHER_ID, rssi: -0}} :
            {[WEB_SERIAL_ID]: {name: 'USB board', peripheralId: WEB_SERIAL_ID, rssi: -0}};
        if (this._ble) {
            this._available[BLE_ID] = {
                name: 'Bluetooth board', note: LIVE_NOTE, peripheralId: BLE_ID, rssi: -0
            };
        }
        if (this._wifi) {
            this._available[WIFI_ID] = {
                name: 'Wi-Fi board', note: LIVE_NOTE, peripheralId: WIFI_ID, rssi: -0
            };
        }
        this._runtime.emit(rt.PERIPHERAL_LIST_UPDATE, this._available);
        try {
            this._ports = await navigator.serial.getPorts();
        } catch (e) {
            return;
        }
        // A board this site was already allowed to use is listed instead of the picker: one entry per board.
        const granted = {};
        this._ports.forEach((port, i) => {
            const info = port.getInfo();
            if (!info.usbVendorId || !this._matches(info)) return;
            const hex = n => n.toString(16).padStart(4, '0')
                .toUpperCase();
            const id = `${hex(info.usbVendorId)}:${hex(info.usbProductId)}`;
            granted[`${GRANTED_PREFIX}${i}`] = {
                name: `USB board (${CHIPS[id] || id})`,
                peripheralId: `${GRANTED_PREFIX}${i}`,
                rssi: -0
            };
        });
        const ble = this._available[BLE_ID];
        const wifi = this._available[WIFI_ID];
        if (Object.keys(granted).length && this._available[WEB_SERIAL_ID]) this._available = granted;
        else Object.assign(this._available, granted);
        if (ble) this._available[BLE_ID] = ble;
        if (wifi) this._available[WIFI_ID] = wifi;
        this._runtime.emit(rt.PERIPHERAL_LIST_UPDATE, Object.assign({}, this._available));
    }

    /**
     * Connect to the picked entry. For the picker entry this must run inside the user's click.
     * @param {string} id - peripheral id from the list.
     * @param {object} config - {config: {baudRate, dataBits, stopBits}}
     */
    connectPeripheral (id, config) {
        const options = (config && config.config) || {};
        const rt = this._runtime.constructor;
        if (id === BLE_ID) {
            this._connectBle();
            return;
        }
        if (id === WIFI_ID) {
            this._connectWifi();
            return;
        }
        let getPort;
        if (id === WEB_SERIAL_ID || id === OTHER_ID) {
            // The picker lists system ports too; limit it to the USB vendors of this board family.
            const filters = id === WEB_SERIAL_ID ? this._vendorFilters() : [];
            getPort = navigator.serial.requestPort(filters.length ? {filters} : {});
        } else {
            getPort = Promise.resolve(this._ports[Number(String(id).slice(GRANTED_PREFIX.length))]);
        }
        getPort.then(port => {
            if (!port) throw new Error('Port not found');
            if (!port.getInfo().usbVendorId) throw new Error(NOT_USB);
            this.port = port;
            this.link = new WebSerialLink(port, options.baudRate, data => {
                if (this._onMessage) this._onMessage(Buffer.from(data).toString('base64'));
            }, options);
            return this.link.open();
        })
            .then(() => {
                this._connected = true;
                this._runtime.emit(rt.PERIPHERAL_CONNECTED);
                if (this._connectCallback) this._connectCallback();
            })
            .catch(e => {
                this.port = null;
                this.link = null;
                this._runtime.emit(rt.PERIPHERAL_REQUEST_ERROR, {
                    message: e.message === NOT_USB ? NOT_USB : 'No port selected',
                    deviceId: this._deviceId
                });
            });
    }

    // Pick the board in the browser's Bluetooth chooser (must run inside the user's click) and open the live link.
    _connectBle () {
        const rt = this._runtime.constructor;
        // Match the board by its service or by its name: the 128-bit service id and the name sit in different
        // advertising packets, and some scanners only report one of them.
        navigator.bluetooth.requestDevice({
            filters: [{services: [NUS_SERVICE]}, {namePrefix: 'RoboCoders'}],
            // + the update service of the ESP32 live firmware, so "Install live firmware" can reuse this board.
            optionalServices: [NUS_SERVICE, NORDIC_SERVICE, OTA_SERVICE]
        })
            .then(device => {
                this.port = null;
                this.link = new BleSerialLink(device, data => {
                    if (this._onMessage) this._onMessage(Buffer.from(data).toString('base64'));
                }, () => this.handleDisconnectError());
                return this.link.open();
            })
            .then(() => {
                this._connected = true;
                this._runtime.emit(rt.PERIPHERAL_CONNECTED);
                if (this._connectCallback) this._connectCallback();
            })
            .catch(e => {
                this.link = null;
                this._runtime.emit(rt.PERIPHERAL_REQUEST_ERROR, {
                    message: /cancel|No device selected|chosen/i.test(String(e.message)) ?
                        'No board was chosen. Power the board on (it must run the live-mode firmware), then try ' +
                        'again.' :
                        `Could not connect over Bluetooth: ${e.message}`,
                    deviceId: this._deviceId
                });
            });
    }

    // Ask for the board's IP address (the Connected screen shows it once the board joined the Wi-Fi), open the link.
    _connectWifi () {
        const rt = this._runtime.constructor;
        let saved = '';
        try {
            saved = localStorage.getItem(WIFI_KEY) || '';
        } catch (e) { /* storage unavailable */ }
        // eslint-disable-next-line no-alert
        const host = (window.prompt('IP address of the board on your Wi-Fi, e.g. 192.168.1.23', saved) || '').trim();
        if (!host) {
            this._runtime.emit(rt.PERIPHERAL_REQUEST_ERROR, {message: 'No address entered.',
                deviceId: this._deviceId});
            return;
        }
        // The board only listens to clients that know its key (shown when it joined the Wi-Fi).
        let key = wifiKeys()[host] || '';
        if (!key) {
            // eslint-disable-next-line no-alert
            const ask = `Key of the board at ${host} (shown on the Connected screen when it joined the Wi-Fi)`;
            key = (window.prompt(ask, '') || '').trim(); // eslint-disable-line no-alert
        }
        this.port = null;
        this.link = new WebSocketLink(host, key, data => {
            if (this._onMessage) this._onMessage(Buffer.from(data).toString('base64'));
        }, () => this.handleDisconnectError());
        this.link.open()
            .then(() => {
                rememberWifiKey(host, key);
                try {
                    localStorage.setItem(WIFI_KEY, host);
                } catch (e) { /* storage unavailable */ }
                this._connected = true;
                this._runtime.emit(rt.PERIPHERAL_CONNECTED);
                if (this._connectCallback) this._connectCallback();
            })
            .catch(e => {
                this.link = null;
                this._runtime.emit(rt.PERIPHERAL_REQUEST_ERROR, {message: e.message, deviceId: this._deviceId});
            });
    }

    disconnect () {
        navigator.serial.removeEventListener('disconnect', this._onUnplug);
        if (this.link) this.link.close();
        this.link = null;
        this.port = null;
        if (this._connected) this._connected = false;
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_DISCONNECTED);
    }

    isConnected () {
        return this._connected;
    }

    resetEsp () {
        return this.link ? this.link.resetEsp() : Promise.resolve();
    }

    setBaudrate (baudRate) {
        if (baudRate && this.link) return this.link.setBaudrate(baudRate);
        return Promise.resolve();
    }

    read (onMessage = null) {
        if (onMessage) this._onMessage = onMessage;
        return Promise.resolve();
    }

    /**
     * @param {string} message - data to send, base64 when encoding is 'base64'.
     * @param {?string} encoding - 'base64' or null for plain text.
     * @return {Promise} resolves when written.
     */
    write (message, encoding = null) {
        if (!this.link) return Promise.resolve();
        return this.link.write(encoding === 'base64' ? Buffer.from(message, 'base64') : Buffer.from(message));
    }

    // Browser uploads never go through this transport (web-uploader.js does them); these only exist so callers that
    // expect the Link API fail loudly instead of silently.
    upload () {
        return Promise.reject(new Error('Browser upload is handled by web-uploader'));
    }

    uploadFirmware () {
        return this.upload();
    }

    abortUpload () {
        return Promise.resolve();
    }

    _onUnplug (event) {
        if (this.port && event.target === this.port) this.handleDisconnectError();
    }

    // quiet: the board went away on purpose (it restarted after a Bluetooth upload), so no "lost connection" alert.
    handleDisconnectError (quiet = false) {
        if (!this._connected) return;
        this.disconnect();
        if (this._resetCallback) this._resetCallback();
        if (quiet === true) return;
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_CONNECTION_LOST_ERROR, {
            message: 'Scratch lost connection to',
            deviceId: this._deviceId
        });
    }

    handleRealtimeDisconnectError (e) {
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_REALTIME_CONNECTION_LOST_ERROR, {
            message: e,
            deviceId: this._deviceId
        });
    }

    handleRealtimeConnectSucess () {
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_REALTIME_CONNECT_SUCCESS, {deviceId: this._deviceId});
    }
}

/**
 * The transport for a peripheral: the browser's own serial port when Web Serial exists, the Link app otherwise.
 * @param {Runtime} runtime - the OpenBlock runtime.
 * @param {string} deviceId - device id.
 * @param {object} options - discovery options.
 * @param {?Function} onConnect - connect callback.
 * @param {?Function} onReset - connection lost callback.
 * @return {BrowserSerial|Serialport} the transport.
 */
const createSerial = (runtime, deviceId, options, onConnect, onReset) => {
    const Transport = (typeof navigator !== 'undefined' && navigator.serial) ? BrowserSerial : Serialport;
    return new Transport(runtime, deviceId, options, onConnect, onReset);
};

module.exports = {BrowserSerial, createSerial, WEB_SERIAL_ID};
