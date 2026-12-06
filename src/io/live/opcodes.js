/* eslint-disable max-len */
// Opcodes of the OpenBlock live protocol (see docs/live-protocol.md). The firmware (openblock-live) gets the same
// numbers from `node scripts/gen-live-opcodes.js`, so the two sides cannot drift apart.
// Numbers are grouped by area: 0x00xx system, 0x01xx pins, 0x03xx sound, 0x04xx servo, 0x05xx sensors, 0x06xx NeoPixel, 0x07xx LCD, 0x08xx OLED, 0x09xx IR receiver, 0x0Axx RFID, 0x0Bxx DS18B20, 0x0Cxx MAX6675, 0x0Dxx MPU6050, 0x0Exx PCA9685, 0x0Fxx 7-segment shift display, 0x10xx TM1637, 0x11xx MAX7219 digits, 0x12xx u8g2 display, 0x13xx 8x8 LED matrix, 0x14xx APDS9960, 0x15xx MAX30102, 0x16xx PS2 gamepad, 0x17xx Chinese TTS, 0x18xx SD card, 0x19xx nRF24L01, 0x1Axx buzzer ringtones, 0x1Bxx Sharp IR, 0x1Cxx TCS3200, 0x1Dxx software serial, 0x1Exx stepper, 0x1Fxx I2C and SPI passthrough, 0x20xx board events (pin watch, touch).
// Opcodes with the high bit set (0x8000) are events the board sends on its own.
const OPCODES = {
    HELLO: 0x0001, // reply: proto u8, build u16, board u8, features u32, name (len-prefixed)
    PING: 0x0002, // reply: empty
    RESET: 0x0003, // all pins back to inputs, servos detached
    MILLIS: 0x0006, // -> ms u32 since the board started
    MICROS: 0x0007, // -> us u32
    // Pairing (ESP32): a laptop plugged in by cable is trusted; over Bluetooth it proves it with HMAC-SHA256(key, nonce).
    AUTH_NONCE: 0x0008, // -> nonce u8 x16 (empty reply: firmware without pairing)
    AUTH: 0x0009, // hmac u8 x32 -> ok u8 (Bluetooth commands other than HELLO/PING/AUTH* wait for ok)
    KEY_ADD: 0x000A, // key u8 x16 -> stored u8 (refused unless it came over USB)
    WIFI_SET: 0x0004, // ssid len u8 + bytes, password len u8 + bytes -> joined u8, ip u8 x4 (stored in flash; waits up to 10 s)
    WIFI_STATUS: 0x0005, // -> joined u8, ip u8 x4 (the WebSocket server listens on port 81)

    PIN_MODE: 0x0101, // pin u8, mode u8 (0 input, 1 output, 2 input pull-up)
    DIGITAL_WRITE: 0x0102, // pin u8, level u8
    DIGITAL_READ: 0x0103, // pin u8 -> level u8
    ANALOG_READ: 0x0104, // pin u8 -> value u16 (12 bit on ESP32)
    ANALOG_WRITE: 0x0105, // pin u8, value u8 (PWM 0-255)
    PULSE_IN: 0x0106, // pin u8, level u8, timeout_us u32 -> duration_us u32
    SHIFT_IN: 0x0107, // data pin u8, clock pin u8, bit order u8 (0 LSB first, 1 MSB first) -> byte u8
    SHIFT_OUT: 0x0108, // data pin u8, clock pin u8, bit order u8, value u8
    DAC_WRITE: 0x0109, // pin u8, value u8 (ESP32 DAC pins 25 and 26)
    TOUCH_READ: 0x010A, // pin u8 -> value u16 (ESP32 and ESP32-S3 touch pads)

    TONE: 0x0301, // pin u8, freq u16, duration_ms u16 (0 = until NO_TONE)
    NO_TONE: 0x0302, // pin u8

    SERVO_WRITE: 0x0401, // pin u8, angle u8 (attaches on first use)
    SERVO_DETACH: 0x0402, // pin u8

    HC_SR04_READ: 0x0501, // trig u8, echo u8 -> cm u16 (0 = no echo)
    DHT_READ: 0x0502, // pin u8, model u8 (11, 21, 22), what u8 (0 temperature, 1 humidity) -> f32 (NaN on error)

    NEOPIXEL_INIT: 0x0601, // pin u8, count u16
    NEOPIXEL_SET: 0x0602, // index u16, r u8, g u8, b u8
    NEOPIXEL_FILL: 0x0603, // first u16, count u16, r u8, g u8, b u8
    NEOPIXEL_BRIGHTNESS: 0x0604, // value u8
    NEOPIXEL_CLEAR: 0x0605,
    NEOPIXEL_SHOW: 0x0606,

    LCD_INIT: 0x0701, // i2c address u8 (16x2)
    LCD_CURSOR: 0x0702, // column u8, row u8
    LCD_PRINT: 0x0703, // len u8, text bytes (latin1)
    LCD_CLEAR: 0x0704,
    LCD_BACKLIGHT: 0x0705, // on u8
    LCD_CURSOR_STYLE: 0x0706, // show u8, blink u8

    OLED_INIT: 0x0801, // i2c address u8, width u8, height u8
    OLED_SHAPE: 0x0802, // shape u8 (0 line, 1 rect, 2 fillRect, 3 circle, 4 fillCircle, 5 roundRect, 6 fillRoundRect, 7 triangle, 8 fillTriangle), colour u8 (0 black, 1 white, 2 inverse), then i16 coordinates
    OLED_TEXT: 0x0803, // size u8, colour u8, background u8
    OLED_CURSOR: 0x0804, // x i16, y i16
    OLED_PRINT: 0x0805, // newline u8, len u8, text bytes (latin1)
    OLED_CLEAR: 0x0806,
    OLED_REFRESH: 0x0807, // push the frame buffer to the screen
    OLED_SCROLL: 0x0808, // type u8 (0 right, 1 left, 2 diagonal right, 3 diagonal left, 255 stop), first page u8, last page u8

    IR_INIT: 0x0901, // pin u8 (NEC remotes)
    IR_DECODE: 0x0902, // -> got u8, command u8 (got 0 when no new code arrived)

    RFID_INIT: 0x0A01, // sda u8, rst u8 (SPI on the default pins)
    RFID_NEW_CARD: 0x0A02, // -> present u8
    RFID_READ_SERIAL: 0x0A03, // -> ok u8, uid u32 (first 4 bytes, big endian), type name (len-prefixed)
    RFID_HALT: 0x0A04,
    RFID_AUTH: 0x0A05, // block u8 -> ok u8 (authenticates with the stored key A)
    RFID_READ_BLOCK: 0x0A06, // block u8 -> ok u8, 16 bytes
    RFID_WRITE_BLOCK: 0x0A07, // block u8, 16 bytes -> ok u8
    RFID_SET_KEY: 0x0A08, // 6 key bytes
    RFID_WRITE_KEY: 0x0A09, // sector u8, 6 key bytes -> ok u8 (writes the sector trailer)

    DS18B20_INIT: 0x0B01, // pin u8, sensors u8
    DS18B20_REQUEST: 0x0B02, // measure all (takes about 750 ms)
    DS18B20_READ: 0x0B03, // index u8 -> celsius f32

    MAX6675_INIT: 0x0C01, // clk u8, cs u8, so u8
    MAX6675_READ: 0x0C02, // -> celsius f32

    MPU6050_INIT: 0x0D01, // accel range u8 (0-3), gyro range u8 (0-3), filter u8 (0-6)
    MPU6050_READ: 0x0D02, // -> ax ay az gx gy gz temperature, 7 x f32

    PCA9685_INIT: 0x0E01, // i2c address u8
    PCA9685_SERVO_MODE: 0x0E02, // 50 Hz
    PCA9685_FREQ: 0x0E03, // hertz u16
    PCA9685_CHANNEL: 0x0E04, // channel u8, pwm u16 (0-4095)
    PCA9685_ALL: 0x0E05, // pwm u16

    SHIFT_INIT: 0x0F01, // rclk u8, sclk u8, dio u8, digits u8
    SHIFT_NUMBER: 0x0F02, // number f32, decimals u8
    SHIFT_TEXT: 0x0F03, // len u8, text bytes
    SHIFT_SHOW: 0x0F04, // milliseconds u16 (the board refreshes the display for that long, at most 2000)

    TM1637_INIT: 0x1001, // clk u8, dio u8
    TM1637_BRIGHTNESS: 0x1002, // level u8 (0-7)
    TM1637_NUMBER: 0x1003, // value i16
    TM1637_TEXT: 0x1004, // len u8, text bytes
    TM1637_DIGIT: 0x1005, // position u8 (0-3), value u8
    TM1637_POINT: 0x1006, // on u8
    TM1637_CLEAR: 0x1007,

    DIGITS_INIT: 0x1101, // din u8, cs u8, clk u8 (8 digits)
    DIGITS_NUMBER: 0x1102, // number i32, first digit u8
    DIGITS_BRIGHTNESS: 0x1103, // level u8 (0-15)
    DIGITS_CLEAR: 0x1104,

    U8G2_INIT: 0x1201, // kind u8 (0 ST7920 128x64 software SPI: e, rw, rs; 1 SSD1306 128x64 software I2C: scl, sda; 2 SSD1306 128x32), pin1 u8, pin2 u8, pin3 u8
    U8G2_COLOR: 0x1202, // draw colour u8 (0 off, 1 on)
    U8G2_SHAPE: 0x1203, // shape u8 (0 pixel, 1 vline, 2 hline, 3 line, 4 frame, 5 box, 6 round frame, 7 round box, 8 circle, 9 disc, 10 ellipse, 11 filled ellipse, 12 triangle), part u8 (circle/ellipse quadrants), then i16 values
    U8G2_FONT: 0x1204, // font u8 (index into the font list), direction u8 (0-3)
    U8G2_STRING: 0x1205, // x i16, y i16, len u8, text bytes (UTF-8)
    U8G2_CURSOR: 0x1206, // x i16, y i16
    U8G2_PRINT: 0x1207, // len u8, text bytes
    U8G2_CLEAR: 0x1208,
    U8G2_REFRESH: 0x1209, // send the buffer to the screen
    U8G2_ROTATION: 0x120A, // 0-3

    MATRIX_INIT: 0x1301, // cs u8 (one 8x8 module)
    MATRIX_PIXEL: 0x1302, // x i16, y i16, on u8
    MATRIX_LINE: 0x1303, // x0 i16, y0 i16, x1 i16, y1 i16, on u8
    MATRIX_CHAR: 0x1304, // character u8, on u8
    MATRIX_FILL: 0x1305, // on u8
    MATRIX_REFRESH: 0x1306,
    MATRIX_BRIGHTNESS: 0x1307, // 0-15
    MATRIX_ROTATION: 0x1308, // 0-3

    APDS9960_INIT: 0x1401,
    APDS9960_GESTURE_AVAILABLE: 0x1402, // -> u8
    APDS9960_READ_GESTURE: 0x1403, // -> i8 (0 up, 1 down, 2 left, 3 right, -1 none)
    APDS9960_PROXIMITY_AVAILABLE: 0x1404, // -> u8
    APDS9960_READ_PROXIMITY: 0x1405, // -> u8 (0 near .. 255 far), 255 when unavailable

    MAX30102_INIT: 0x1501,
    MAX30102_READ: 0x1502, // -> ir u32, bpm f32

    PS2_INIT: 0x1601, // clk u8, dout u8, cs u8, din u8
    PS2_READ: 0x1602, // -> buttons u16 (bit set = pressed, PSB_* masks), rx u8, ry u8, lx u8, ly u8

    TTS_INIT: 0x1701, // tx u8, rx u8 (UART2, 9600 baud)
    TTS_SAY: 0x1702, // wait u8 (1 = until finished), len u8, GBK text bytes
    TTS_SOUND: 0x1703, // wait u8, number u8
    TTS_VOLUME: 0x1704, // value u8
    TTS_RATE: 0x1705, // value u8
    TTS_PROMPT: 0x1706, // value u8

    SD_INIT: 0x1801, // cs u8 -> ok u8
    SD_OPEN: 0x1802, // write u8 (0 read, 1 write), len u8, name bytes
    SD_CLOSE: 0x1803,
    SD_PRINT: 0x1804, // newline u8, len u8, text bytes
    SD_AVAILABLE: 0x1805, // -> bytes left u32
    SD_READ: 0x1806, // -> byte i16 (-1 at the end)
    SD_EXISTS: 0x1807, // len u8, name bytes -> u8
    SD_CREATE: 0x1808, // len u8, name bytes
    SD_DELETE: 0x1809, // len u8, name bytes

    NRF_INIT: 0x1901, // radio id u8, ce u8, csn u8
    NRF_SEND_NUMBER: 0x1902, // to u8, value f32
    NRF_SEND_STRING: 0x1903, // to u8, len u8, text bytes
    NRF_SEND_VALUE: 0x1904, // to u8, value f32, name len u8, name bytes
    NRF_HAS_DATA: 0x1905, // -> u8
    NRF_READ_DATA: 0x1906, // takes the waiting packet
    NRF_GET_NUMBER: 0x1907, // -> f32
    NRF_GET_STRING: 0x1908, // -> len u8, text bytes
    NRF_VALUE_AVAILABLE: 0x1909, // len u8, name bytes -> u8
    NRF_GET_VALUE: 0x190A, // len u8, name bytes -> f32

    BUZZER_INIT: 0x1A01, // pin u8
    BUZZER_RINGTONE: 0x1A02, // number u8 (0-18, the order of the ringtone menu); returns when the melody is over

    SHARPIR_INIT: 0x1B01, // index u8 (0-3), pin u8, model u32 (1080, 20150 or 100500)
    SHARPIR_READ: 0x1B02, // index u8 -> cm u16

    TCS3200_INIT: 0x1C01, // s2 u8, s3 u8, s0 u8, s1 u8, oe u8
    TCS3200_CAL_WHITE: 0x1C02,
    TCS3200_CAL_BLACK: 0x1C03,
    TCS3200_MEASURE: 0x1C04,
    TCS3200_GET: 0x1C05, // colour u8 (0 red, 1 green, 2 blue, 3 rgb) -> value u32

    SSERIAL_BEGIN: 0x1D01, // port u8 (0-1), rx u8, tx u8, baud u32
    SSERIAL_PRINT: 0x1D02, // port u8, newline u8, len u8, text bytes
    SSERIAL_AVAILABLE: 0x1D03, // port u8 -> bytes u16
    SSERIAL_READ: 0x1D04, // port u8 -> byte i16 (-1 when empty)

    STEPPER_INIT: 0x1E01, // mode u8 (0 four wires, 1 step/dir driver), pin1..pin4 u8, steps per revolution u16
    STEPPER_MOVE: 0x1E02, // steps i32 (negative = backwards), rpm u16; answers at once, the board moves on its own
    STEPPER_STOP: 0x1E03,
    STEPPER_LEFT: 0x1E04, // -> steps left i32

    I2C_WRITE: 0x1F01, // address u8, len u8, bytes -> status u8 (0 = ok, Wire's endTransmission codes)
    I2C_READ: 0x1F02, // address u8, len u8 -> status u8, bytes (status 0 = ok)
    I2C_SCAN: 0x1F03, // -> count u8, addresses (at most 24)
    SPI_TRANSFER: 0x1F04, // cs pin u8, mode u8 (0-3), clock hz u32, len u8, bytes -> the bytes read back

    WATCH_PIN: 0x2001, // pin u8, mode u8 (0 off, 1 any change, 2 rising, 3 falling), debounce ms u16; the board then sends EVENT_PIN
    WATCH_TOUCH: 0x2002, // pin u8, threshold u16 (0 = off); the board then sends EVENT_TOUCH

    // Events the board sends on its own (opcode with the high bit set, reqId 0):
    EVENT_PIN: 0xA001, // pin u8, level u8
    EVENT_TOUCH: 0xA002 // pin u8, touched u8 (1 = touched, 0 = released)
};

// Bits of the `features` word in the HELLO reply: which opcode groups this firmware image includes.
const FEATURES = {
    PINS: 1 << 0,
    SOUND: 1 << 1,
    SERVO: 1 << 2,
    HC_SR04: 1 << 3,
    DHT: 1 << 4,
    NEOPIXEL: 1 << 5,
    LCD: 1 << 6,
    OLED: 1 << 7,
    RFID: 1 << 8,
    IR: 1 << 9,
    WIFI: 1 << 23,
    DS18B20: 1 << 10,
    MAX6675: 1 << 11,
    MPU6050: 1 << 12,
    PCA9685: 1 << 13,
    SEGMENTS: 1 << 14,
    U8G2: 1 << 15,
    MATRIX: 1 << 16,
    APDS9960: 1 << 17,
    MAX30102: 1 << 18,
    PS2: 1 << 19,
    TTS: 1 << 20,
    SD: 1 << 21,
    NRF: 1 << 22,
    BUZZER: 1 << 24,
    SHARPIR: 1 << 25,
    TCS3200: 1 << 26,
    SSERIAL: 1 << 27,
    STEPPER: 1 << 28,
    BUS: 1 << 29,
    EVENTS: 1 << 30
};

// The opcode a feature's blocks need, so the UI can say "this firmware cannot run that block".
const FEATURE_OF_OPCODE = {
    [OPCODES.TONE]: FEATURES.SOUND,
    [OPCODES.NO_TONE]: FEATURES.SOUND,
    [OPCODES.SERVO_WRITE]: FEATURES.SERVO,
    [OPCODES.SERVO_DETACH]: FEATURES.SERVO,
    [OPCODES.HC_SR04_READ]: FEATURES.HC_SR04,
    [OPCODES.DHT_READ]: FEATURES.DHT,
    [OPCODES.NEOPIXEL_INIT]: FEATURES.NEOPIXEL,
    [OPCODES.LCD_INIT]: FEATURES.LCD,
    [OPCODES.OLED_INIT]: FEATURES.OLED,
    [OPCODES.RFID_INIT]: FEATURES.RFID,
    [OPCODES.IR_INIT]: FEATURES.IR,
    [OPCODES.DS18B20_INIT]: FEATURES.DS18B20,
    [OPCODES.MAX6675_INIT]: FEATURES.MAX6675,
    [OPCODES.MPU6050_INIT]: FEATURES.MPU6050,
    [OPCODES.PCA9685_INIT]: FEATURES.PCA9685,
    [OPCODES.SHIFT_INIT]: FEATURES.SEGMENTS,
    [OPCODES.TM1637_INIT]: FEATURES.SEGMENTS,
    [OPCODES.DIGITS_INIT]: FEATURES.SEGMENTS,
    [OPCODES.U8G2_INIT]: FEATURES.U8G2,
    [OPCODES.MATRIX_INIT]: FEATURES.MATRIX,
    [OPCODES.APDS9960_INIT]: FEATURES.APDS9960,
    [OPCODES.MAX30102_INIT]: FEATURES.MAX30102,
    [OPCODES.PS2_INIT]: FEATURES.PS2,
    [OPCODES.TTS_INIT]: FEATURES.TTS,
    [OPCODES.SD_INIT]: FEATURES.SD,
    [OPCODES.NRF_INIT]: FEATURES.NRF,
    [OPCODES.WIFI_SET]: FEATURES.WIFI,
    [OPCODES.BUZZER_INIT]: FEATURES.BUZZER,
    [OPCODES.SHARPIR_INIT]: FEATURES.SHARPIR,
    [OPCODES.TCS3200_INIT]: FEATURES.TCS3200,
    [OPCODES.SSERIAL_BEGIN]: FEATURES.SSERIAL,
    [OPCODES.STEPPER_INIT]: FEATURES.STEPPER,
    [OPCODES.I2C_WRITE]: FEATURES.BUS,
    [OPCODES.WATCH_PIN]: FEATURES.EVENTS
};

// Opcode groups (high byte) whose commands all need the same feature as the group's init command. Groups that mix
// features (0x00 system, 0x01 pins, 0x05 sensors) are matched by exact opcode only.
const GROUP_FEATURE = {};
Object.keys(FEATURE_OF_OPCODE).forEach(op => {
    const group = Number(op) >> 8;
    if (group > 0x05) GROUP_FEATURE[group] = FEATURE_OF_OPCODE[op];
});
GROUP_FEATURE[0x03] = FEATURES.SOUND;
GROUP_FEATURE[0x04] = FEATURES.SERVO;

/**
 * @param {number} opcode - a command.
 * @return {number} the feature bit the firmware must carry for this command, or 0 when every firmware has it.
 */
const featureOf = opcode => FEATURE_OF_OPCODE[opcode] || GROUP_FEATURE[opcode >> 8] || 0;

// Extension blocks by the part of their type before the first "_": the feature the firmware needs to run them.
// UPLOAD_ONLY marks blocks that have no live version at all (they generate code, or print to the board's serial port).
const UPLOAD_ONLY = -1;
const BLOCK_PREFIX_FEATURE = {
    apds9960: FEATURES.APDS9960,
    chineseTTS: FEATURES.TTS,
    dht: FEATURES.DHT,
    ds18b20: FEATURES.DS18B20,
    eightDigitDisplay: FEATURES.SEGMENTS,
    eitghtTimesEightMatirxDisplay: FEATURES.MATRIX,
    fourDigitClockDisplay: FEATURES.SEGMENTS,
    irRemoteReceiver: FEATURES.IR,
    l298n: FEATURES.PINS,
    lcd: FEATURES.LCD,
    max30102: FEATURES.MAX30102,
    max6675: FEATURES.MAX6675,
    mfrc522: FEATURES.RFID,
    mpu6050: FEATURES.MPU6050,
    nrf24l01: FEATURES.NRF,
    oled: FEATURES.OLED,
    passiveBuzzer: FEATURES.SOUND,
    pca9685: FEATURES.PCA9685,
    ps2: FEATURES.PS2,
    rgbLedStrip: FEATURES.NEOPIXEL,
    sdCard: FEATURES.SD,
    sharpIR: FEATURES.SHARPIR,
    shiftDigitDisplay: FEATURES.SEGMENTS,
    softwareSerial: FEATURES.SSERIAL,
    stepper: FEATURES.STEPPER,
    tcs3200: FEATURES.TCS3200,
    u8g2: FEATURES.U8G2,
    ultrasonic: FEATURES.HC_SR04,
    cooperativeScheduler: UPLOAD_ONLY,
    insertSourceCode: UPLOAD_ONLY,
    moreComments: UPLOAD_ONLY
};
// Single blocks that need more than their extension's usual feature, or have no live version.
const BLOCK_FEATURE = {
    passiveBuzzer_playRingtone: FEATURES.BUZZER,
    mfrc522_printSectorData: UPLOAD_ONLY
};

/**
 * @param {string} blockType - the type of an extension block, like "oled_drawLine".
 * @return {number} the feature bit the firmware needs for it, UPLOAD_ONLY (-1) for a block that has no live version,
 *     or 0 for blocks that are not extension blocks (or need nothing special).
 */
const featureOfBlock = blockType => {
    if (Object.prototype.hasOwnProperty.call(BLOCK_FEATURE, blockType)) return BLOCK_FEATURE[blockType];
    return BLOCK_PREFIX_FEATURE[String(blockType).split('_')[0]] || 0;
};

const PROTOCOL_VERSION = 1;

module.exports = {OPCODES, FEATURES, FEATURE_OF_OPCODE, PROTOCOL_VERSION, featureOf, featureOfBlock, UPLOAD_ONLY};
