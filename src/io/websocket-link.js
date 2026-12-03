// Live link over Wi-Fi with the same shape as WebSerialLink / BleSerialLink: a WebSocket to the board's server on port
// 81. Browsers only allow ws:// from http pages and localhost (not from https pages), see docs/live-protocol.md.
const WIFI_PORT = 81;

class WebSocketLink {
    /**
     * @param {string} host - the board's IP address (or host name).
     * @param {string} key - the board's key (set when the board joined the Wi-Fi); sent first, or the board hangs up.
     * @param {Function} onData - called with a Uint8Array for every message.
     * @param {?Function} onLost - called when the board drops the connection on its own.
     */
    constructor (host, key, onData, onLost = null) {
        this.host = host;
        this.key = key;
        this.onData = onData;
        this.onLost = onLost;
        this.isOpen = false;
        this.isWifi = true;
        this._ws = null;
    }

    open () {
        if (this.isOpen) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://${this.host}:${WIFI_PORT}`);
            ws.binaryType = 'arraybuffer';
            const timer = window.setTimeout(() => {
                ws.close();
                reject(new Error(`No answer from ${this.host}. Is the board on your Wi-Fi?`));
            }, 5000);
            ws.onopen = () => {
                window.clearTimeout(timer);
                ws.send(Uint8Array.from(String(this.key), c => c.charCodeAt(0) & 255));
                this._ws = ws;
                this.isOpen = true;
                resolve();
            };
            ws.onerror = () => {
                window.clearTimeout(timer);
                reject(new Error(`Could not reach ${this.host}. Check the address and the Wi-Fi.`));
            };
            ws.onmessage = event => this.onData(new Uint8Array(event.data));
            ws.onclose = () => {
                if (!this.isOpen) return; // closed on purpose or never opened
                this.isOpen = false;
                if (this.onLost) this.onLost();
            };
        });
    }

    write (bytes) {
        if (this.isOpen) this._ws.send(Uint8Array.from(bytes));
        return Promise.resolve();
    }

    close () {
        if (!this.isOpen) return Promise.resolve();
        this.isOpen = false;
        try {
            this._ws.close();
        } catch (e) { /* already gone */ }
        return Promise.resolve();
    }

    setBaudrate () {
        return Promise.resolve();
    }

    resetEsp () {
        return Promise.resolve();
    }
}

const KEYS = 'openblock.wifi.keys';

/**
 * @return {object} the board keys this browser knows, by IP address.
 */
const wifiKeys = () => {
    try {
        return JSON.parse(localStorage.getItem(KEYS)) || {};
    } catch (e) {
        return {};
    }
};

/**
 * Remember the key of a board (the Connected screen sets it when it joins the board to the Wi-Fi).
 * @param {string} host - the board's IP address.
 * @param {string} key - its key.
 */
const rememberWifiKey = (host, key) => {
    try {
        localStorage.setItem(KEYS, JSON.stringify(Object.assign(wifiKeys(), {[host]: key})));
    } catch (e) { /* storage unavailable: the key has to be typed in next time */ }
};

// A page the browser lets open ws:// connections: plain http, or localhost.
const canUseWifiLink = () => typeof location !== 'undefined' &&
    (location.protocol !== 'https:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname));

module.exports = {WebSocketLink, canUseWifiLink, wifiKeys, rememberWifiKey};
