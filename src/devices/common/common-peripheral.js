const Buffer = require('buffer').Buffer;

const Base64Util = require('../../util/base64-util');
const {createSerial} = require('../../io/browser-serial');
const {withLibraries, runWebUpload, webUpload, webUploadFirmware, canWebUpload, abortWebUpload} = require('./web-run');

/**
 * Manage communication with a common peripheral over a OpenBlock Link client socket.
 */
class CommonPeripheral{

    /**
     * Construct a common communication object.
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
    }

    /**
     * Called by the runtime when user wants to upload code to a peripheral.
     * @param {string} code - the code want to upload.
     */
    upload (code) {
        // The program replaces the live firmware: from now on the board runs it, and its serial output is the console.
        this._runtime.setRealtimeMode(false);
        if (this._useWebUpload()) {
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
     * Run a browser upload: the live serial link must release the port first and takes it back afterwards.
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
     * Close the live serial link so the firmware flasher can use the port, and hand back a way to reopen it.
     * @return {Promise.<{port: ?object, resume: Function}>} the port in use and a function that gives it back.
     */
    async pauseLink () {
        const transport = this._serialport;
        if (!(transport && transport.isBrowser && transport.isConnected() && transport.link)) {
            return {port: null, resume () {}};
        }
        const link = transport.link;
        await link.close();
        return {
            port: transport.port,
            // The flasher may still be closing the port: retry before declaring the connection lost.
            resume: async () => {
                for (let i = 0; i < 6; i++) {
                    try {
                        await link.open(); // eslint-disable-line no-await-in-loop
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
     * Called by the runtime when user wants to upload realtime firmware to a peripheral.
     */
    uploadFirmware () {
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
            }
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
     * Starts reading data from peripheral after serialport has connected to it.
     * @private
     */
    _onConnect () {
        this._serialport.read(this._onMessage);
    }

    /**
     * Process the sensor data from the incoming serialport characteristic.
     * @param {object} base64 - the incoming serialport data.
     * @private
     */
    _onMessage (base64) {
        const consoleData = Buffer.from(base64, 'base64');
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_RECIVE_DATA, consoleData);
    }
}

module.exports = CommonPeripheral;
