const {webUpload, webUploadFirmware, canWebUpload, abortWebUpload} = require('../../io/web-uploader');

// The flasher may still be releasing the port; retry before telling the user the connection is gone.
const reopen = async (link, onLinkLost) => {
    // A board updated over Bluetooth restarts first: give it a few seconds to advertise again.
    for (let i = 0; i < (link.isBle ? 10 : 4); i++) {
        try {
            await link.open(); // eslint-disable-line no-await-in-loop
            return;
        } catch (e) {
            await new Promise(r => setTimeout(r, 500)); // eslint-disable-line no-await-in-loop
        }
    }
    if (onLinkLost) onLinkLost();
};

/**
 * Run a browser upload and report it to the GUI through runtime events. The live serial link (if any) releases
 * the port first and takes it back afterwards.
 * @param {Runtime} runtime - the OpenBlock runtime.
 * @param {?object} link - the live WebSerialLink, or null.
 * @param {?object} port - a SerialPort already chosen in the connection dialog, or null.
 * @param {Function} run - (callbacks, port) => Promise
 * @param {Function} isCurrent - whether the link is still the peripheral's link (not replaced meanwhile).
 * @param {?Function} onLinkLost - (quiet) called when the live link cannot be reopened after the upload; quiet for
 *     Bluetooth, where the board restarting is expected.
 */
const runWebUpload = async (runtime, link, port, run, isCurrent = () => true, onLinkLost = null) => {
    const rt = runtime.constructor;
    if (link) await link.close();
    // A board updated over Bluetooth restarts into its new program, which has no live link: tell the user, no alert.
    const lost = () => {
        if (link.isBle) {
            runtime.emit(rt.PERIPHERAL_UPLOAD_STDOUT, {message: 'The board restarted with the new program, so ' +
                'Bluetooth disconnected. Connect again when you want to use Run.\n'});
        }
        if (onLinkLost) onLinkLost(!!link.isBle);
    };
    const done = emit => () => {
        if (link && isCurrent()) reopen(link, lost);
        emit();
    };
    run({
        stdout: message => runtime.emit(rt.PERIPHERAL_UPLOAD_STDOUT, {message}),
        stage: (stage, status, detail) => runtime.emit(rt.PERIPHERAL_UPLOAD_STAGE, {stage, status, detail}),
        error: (message, recovery) => done(() => runtime.emit(rt.PERIPHERAL_UPLOAD_ERROR, {message, recovery}))(),
        success: result => done(() => runtime.emit(rt.PERIPHERAL_UPLOAD_SUCCESS, false, result))(),
        cancelled: done(() => runtime.emit(rt.PERIPHERAL_UPLOAD_SUCCESS, true)),
        abortable: enabled => runtime.emit(rt.PERIPHERAL_SET_UPLOAD_ABORT_ENABLED, enabled)
    }, port);
};

/**
 * The device option plus the ids of the loaded block extensions, so the compile service adds their Arduino libraries.
 * @param {Runtime} runtime - the OpenBlock runtime.
 * @param {object} opt - the device option.
 * @param {?Array.<string>} pnpid - USB ids of the board family, to limit the port picker.
 * @return {object} option for webUpload().
 */
const withLibraries = (runtime, opt, pnpid = null) =>
    Object.assign({}, opt, {libraries: runtime.getLoadedDeviceExtension(), pnpid});

module.exports = {withLibraries, runWebUpload, webUpload, webUploadFirmware, canWebUpload, abortWebUpload};
