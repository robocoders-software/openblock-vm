const Buffer = require('buffer').Buffer;

const {createSerial} = require('../../io/browser-serial');
const Base64Util = require('../../util/base64-util');

const {withLibraries, runWebUpload, webUpload, webUploadFirmware, canWebUpload, abortWebUpload} = require('./web-run');

const Level = {
    High: 'HIGH',
    Low: 'LOW'
};

/**
 * Manage communication with a Arduino peripheral over a OpenBlock Link client socket.
 */
class ArduinoPeripheral{

    /**
     * Construct a Arduino communication object.
     * @param {Runtime} runtime - the OpenBlock runtime
     * @param {string} deviceId - the id of the peripheral
     * @param {string} originalDeviceId - the original id of the peripheral, like xxx_arduinoUno
     * @param {object} pnpidList - the pnp id of the peripheral
     * @param {object} serialConfig - the serial config of the peripheral
     * @param {object} diveceOpt - the device optione of the peripheral
     */
    constructor (runtime, deviceId, originalDeviceId, pnpidList, serialConfig, diveceOpt) {
        /**
         * The OpenBlock runtime used to trigger the green flag button.
         * @type {Runtime}
         * @private
         */
        this._runtime = runtime;

        this.pnpidList = pnpidList;
        this.serialConfig = serialConfig;
        this.diveceOpt = diveceOpt;

        /**
         * The serialport connection socket for reading/writing peripheral data.
         * @type {SERIALPORT}
         * @private
         */
        this._serialport = null;
        this._runtime.registerPeripheralExtension(deviceId, this);
        this._runtime.setRealtimeBaudrate(this.serialConfig.baudRate);

        /**
         * The id of the peripheral this peripheral belongs to.
         */
        this._deviceId = deviceId;

        this._originalDeviceId = originalDeviceId;

        /**
        * Pending data list. If busy is set when send, the data will push into this array to
        * waitting to be sended.
        */
        this._pendingData = [];

        this.reset = this.reset.bind(this);
        this._onConnect = this._onConnect.bind(this);
        this._onMessage = this._onMessage.bind(this);

        this._startHeartbeat = this._startHeartbeat.bind(this);
        this._handleProgramModeUpdate = this._handleProgramModeUpdate.bind(this);
    }

    /**
     * Called by the runtime when user wants to upload code to a peripheral.
     * @param {string} code - the code want to upload.
     */
    upload (code) {
        // The program replaces the live firmware: from now on the board runs it, and its serial output is the console.
        this._runtime.setRealtimeMode(false);
        if (this._useWebUpload()) {
            // No Link app: compile on a service and flash from the browser (the live link releases the port first).
            this._webRun((cb, port) => webUpload(code, this._uploadOpt(), cb, port));
            return;
        }
        const base64Str = Buffer.from(code).toString('base64');
        this._serialport.upload(base64Str, this.diveceOpt, 'base64');
    }

    /**
     * @return {object} the device option for a browser upload: extension libraries and the board's USB ids.
     */
    _uploadOpt () {
        return withLibraries(this._runtime, this.diveceOpt, this.pnpidList);
    }

    /**
     * Run a browser upload: the live link (if connected) releases the port first and takes it back afterwards.
     * @param {Function} run - (callbacks, port) => Promise
     * @return {Promise} resolves once the upload has been started.
     */
    _webRun (run) {
        const transport = this._serialport && this._serialport.isBrowser ? this._serialport : null;
        const link = transport && transport.isConnected() ? transport.link : null;
        // A Bluetooth live link has no SerialPort; it hands over its BluetoothDevice so a wireless update can reuse it.
        const port = link ? (transport.port || link.device || null) : null;
        return runWebUpload(this._runtime, link, port, run, () => this._serialport === transport,
            quiet => transport && transport.handleDisconnectError(quiet));
    }

    /**
     * Called by the runtime when user wants to upload realtime firmware to a peripheral.
     */
    uploadFirmware () {
        this._stopHeartbeat();
        if (this._useWebUpload()) {
            this._webRun((cb, port) => webUploadFirmware(this._uploadOpt(), cb, port));
            return;
        }
        this._serialport.uploadFirmware(this.diveceOpt);
    }

    /**
     * Called by the runtime when user wants to abort the uploading process.
     */
    abortUpload () {
        if (this._useWebUpload()) {
            abortWebUpload();
            return;
        }
        this._serialport.abortUpload();
    }

    /**
     * Let the firmware flasher dialog use the port: stop the live link and release the port. `resume` gives it
     * back and starts a fresh handshake (the dialog may have changed the firmware).
     * @return {Promise.<{port: ?object, resume: Function}>} the port in use and a function that gives it back.
     */
    async pauseLink () {
        const transport = this._serialport;
        if (!(transport && transport.isBrowser && transport.isConnected() && transport.link)) {
            return {port: null, resume () {}};
        }
        this._stopHeartbeat();
        const link = transport.link;
        await link.close();
        return {
            port: transport.port,
            resume: async () => {
                for (let i = 0; i < 6; i++) {
                    try {
                        await link.open(); // eslint-disable-line no-await-in-loop
                        this._startHeartbeat();
                        return;
                    } catch (e) {
                        await new Promise(r => setTimeout(r, 500)); // eslint-disable-line no-await-in-loop
                    }
                }
                transport.handleDisconnectError();
            }
        };
    }

    /**
     * @return {boolean} whether upload goes through the browser (no Link app connected).
     */
    _useWebUpload () {
        return canWebUpload(this.diveceOpt) &&
            !(this._serialport && !this._serialport.isBrowser && this._serialport.isConnected());
    }

    /**
     * @return {boolean} whether this peripheral can be uploaded to without the Link app.
     */
    canWebUpload () {
        return this._useWebUpload();
    }

    /**
     * Called by the runtime when user wants to scan for a peripheral.
     * @param {Array.<string>} pnpidList - the array of pnp id list
     * @param {bool} listAll - wether list all connectable device
     */
    scan (pnpidList, listAll) {
        if (this._serialport) {
            this._serialport.disconnect();
        }
        // Chrome/Edge: the board is opened directly with Web Serial. Other browsers: the Link app.
        this._serialport = createSerial(this._runtime, this._originalDeviceId, {
            filters: {
                pnpid: listAll ? ['*'] : (pnpidList ? pnpidList : this.pnpidList)
            },
            ble: !!this.diveceOpt.liveBle,
            wifi: !!this.diveceOpt.liveWifi
        }, this._onConnect, this.reset);
    }

    /**
     * Called by the runtime when user wants to connect to a certain peripheral.
     * @param {number} id - the id of the peripheral to connect to.
     * @param {?number} baudrate - the baudrate.
     */
    connect (id, baudrate = null) {
        const config = Object.assign({}, this.serialConfig);
        if (baudrate) {
            config.baudRate = baudrate;
        }
        if (this._serialport) {
            this._serialport.connectPeripheral(id, {config: config});
        }
    }

    /**
     * Disconnect from the peripheral.
     */
    disconnect () {
        if (this._serialport) {
            this._serialport.disconnect();
        }

        this.reset();
    }

    /**
     * Reset all the state and timeout/interval ids.
     */
    reset () {
        this._stopHeartbeat();
        this._runtime.removeListener(this._runtime.constructor.PROGRAM_MODE_UPDATE, this._handleProgramModeUpdate);
        this._runtime.removeListener(this._runtime.constructor.PERIPHERAL_UPLOAD_SUCCESS, this._startHeartbeat);
    }

    /**
     * Return true if connected to the peripheral.
     * @return {boolean} - whether the peripheral is connected.
     */
    isConnected () {
        let connected = false;
        if (this._serialport) {
            connected = this._serialport.isConnected();
        }
        return connected;
    }

    /**
     * Set baudrate of the peripheral serialport.
     * @param {number} baudrate - the baudrate.
     */
    setBaudrate (baudrate) {
        this._serialport.setBaudrate(baudrate);
    }

    /**
     * Write data to the peripheral serialport.
     * @param {string} data - the data to write.
     */
    write (data) {
        if (!this.isConnected()) return;

        const base64Str = Buffer.from(data).toString('base64');
        this._serialport.write(base64Str, 'base64');
    }

    /**
     * Send a message to the peripheral Serialport socket.
     * @param {Uint8Array} message - the message to write
     */
    send (message) {
        if (!this.isConnected()) return;

        const data = Base64Util.uint8ArrayToBase64(message);
        this._serialport.write(data, 'base64');
    }

    /**
     * Start the live-mode link to the board (LivePeripheral does).
     * @private
     */
    _startHeartbeat () {}

    /**
     * Stop the live-mode link (LivePeripheral does).
     * @private
     */
    _stopHeartbeat () {}

    /**
     * Start or stop the live link when the program mode changes (LivePeripheral does).
     */
    _handleProgramModeUpdate () {}

    /**
     * Starts reading data from peripheral after serialport has connected to it.
     * @private
     */
    _onConnect () {
        this._serialport.read(this._onMessage);

        this._startHeartbeat();

        this._runtime.on(this._runtime.constructor.PROGRAM_MODE_UPDATE, this._handleProgramModeUpdate);
        this._runtime.on(this._runtime.constructor.PERIPHERAL_UPLOAD_SUCCESS, this._startHeartbeat);
    }

    /**
     * Process the data from the incoming serialport characteristic (the board's console output in upload mode).
     * @param {object} base64 - the incoming serialport data.
     * @private
     */
    _onMessage (base64) {
        const consoleData = Buffer.from(base64, 'base64');
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_RECIVE_DATA, consoleData);
    }

    /**
     * @return {boolean} whether the board answers live commands (LivePeripheral does).
     */
    isReady () {
        return false;
    }

    /**
     * @param {PIN} pin - the pin string to parse.
     * @return {number} - the pin number.
     */
    parsePin (pin) {
        if (pin.charAt(0) === 'A') {
            return parseInt(pin.slice(1), 10) + this.numDigitalPins;
        }
        return parseInt(pin, 10);
    }

    /**
     * @param {LEVEL} level - the level string to parse.
     * @return {number} - the level in number.
     */
    parseLevel (level) {
        if (level === Level.High) {
            return 1;
        }
        return 0;
    }
}

module.exports = ArduinoPeripheral;
