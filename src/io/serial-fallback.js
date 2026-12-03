// Browsers with WebUSB but no Web Serial (Chrome on Android) get Google's web-serial-polyfill installed as
// navigator.serial, so every serial call site works unchanged. It drives only USB CDC-ACM boards (Arduino
// Uno R3/Leonardo/R4, Nano Every, ESP32-S3 native USB, Pico); CP210x and CH340 adapters need desktop Chrome.
const staticUrl = require('./static-url');

if (typeof navigator !== 'undefined' && !navigator.serial && navigator.usb) {
    // eslint-disable-next-line no-new-func
    const load = new Function('u', 'return import(u)');
    load(staticUrl('web-serial-polyfill/serial.js'))
        .then(({serial}) => Object.defineProperty(navigator, 'serial', {value: serial, configurable: true}))
        .catch(() => { /* stay unsupported */ });
}
