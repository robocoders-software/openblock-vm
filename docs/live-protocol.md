# OpenBlock live protocol

Live mode runs blocks in the browser and sends one command per block action to a board that carries the
`openblock-live` firmware. The same frames travel over USB serial and Bluetooth LE.

Frame (both directions): `[len u8][opcode u16 BE][reqId u8][payload...]`, where `len` counts every byte after itself
(max 250). A reply echoes the opcode and reqId of its request; the board's own events use reqId 0 and an opcode with
the high bit set. Numbers are little-endian. The table of opcodes is `src/io/live/opcodes.js`; the firmware header is
generated from it (`node scripts/gen-live-opcodes.js`).

Handshake: `HELLO` (payload: protocol version) returns `proto u8, build u16, board u8, features u32, name`.
`HELLO` ends with two bytes after the name: the longest frame the board takes (`maxFrame`) and the largest Bluetooth write it accepts whole (`maxWrite`); older firmware omits them and the app assumes 60 and 20. A frame longer than the board's buffer is dropped whole.
Board ids: 1 ESP32, 2 Uno/Nano (AVR core profile), 4 Mega 2560, 5 Leonardo and Makey Makey, 6 Pico family, 7/8 Uno R4 Minima/WiFi, 9 ESP8266, 10 K210 (Maix Dock), 11 micro:bit (MicroPython program `openblock-live-microbit/main.py`). AVR boards run `openblock-live-avr` (USB serial, 57600 baud, no Bluetooth) and report only the PINS, SOUND, SERVO, HC_SR04, DHT, NEOPIXEL and LCD features.
`features` says which opcode groups the image contains. `PING` every second keeps the connection alive; the page
treats 2.2 s of silence as a lost connection.

Bluetooth: service `4f424c49-5645-4c49-5645-000000000001`; write to `...0002` (with or without response), notifications
on `...0003`. The board advertises as "OpenBlock Live".


## Links per board

| Board | USB | Bluetooth LE | Wi-Fi |
|---|---|---|---|
| ESP32, ESP32-S3 | yes | yes (Bluedroid / NimBLE) | yes |
| ESP8266 / NodeMCU | yes | no radio support | yes |
| Pico W, Pico 2 W | yes | yes (Nordic UART service) | yes |
| Uno R4 WiFi | yes | yes (ArduinoBLE) | no |
| Uno, Nano, Mega, Leonardo, Makey Makey, Pico, Pico 2, Uno R4 Minima, K210, micro:bit | yes | no radio on the board | no radio on the board |

Bluetooth uses the service `4f424c49-5645-4c49-5645-000000000001` (RX `...0002`, TX `...0003`), or the Nordic UART
service on the Pico W and Pico 2 W.

## Wi-Fi

`WIFI_SET` (ssid, password and a key of up to 16 characters; stored in flash; the board joins and answers with its IP) and `WIFI_STATUS` are sent over
USB or Bluetooth (the Connected screen has a "Join Wi-Fi" form). The board then runs a WebSocket server on port 81: every
binary message carries bytes of the same frame stream as USB. The browser needs the board's IP address (the "Wi-Fi
board" tile asks for it). Browsers only allow `ws://` from `http://` pages and from `localhost`, so the tile is hidden on
`https://` pages (deploy over http inside a classroom network, or use USB or Bluetooth). The board drops every WebSocket client whose first message is not its key (the Connected screen makes a random key when it joins the board to the Wi-Fi, keeps it in this browser and shows it, so another computer can be given it); a board without a key accepts nobody. The key travels unencrypted (ws://) and the Wi-Fi password sits in the board's flash: this keeps other people on the network from driving the board by accident, it is not a defence against someone who watches the network.

## Extension blocks per board

The extension commands live in `openblock-live-shared/LiveExt.h`, shared by `openblock-live` (ESP32, ESP32-S3) and
`openblock-live-avr` (everything else). Each board answers `HELLO` with the groups it carries (the `features` word).

| Board | Extension commands carried |
|---|---|
| ESP32, ESP32-S3 | everything (OLED, u8g2 with Chinese fonts, RFID with block read/write, sensors, displays, PS2, SD, nRF24, IR receiver, TTS, stepper, ...) |
| Mega 2560 | everything except the IR receiver (it needs the ESP32's RMT receiver) |
| ESP8266 | like the Mega, also without APDS9960 (its library needs `Wire.end()`) and PS2 (ESP32 library) |
| Uno, Nano | DS18B20, MAX6675, TM1637, shift and MAX7219 digits, Sharp IR, TCS3200, software serial, stepper (no ringtones) (2 KB RAM: init few extensions at once) |
| Leonardo, Makey Makey | MAX6675, TM1637, shift and MAX7219 digits, stepper (the USB stack leaves less flash) |
| Uno R4 Minima / WiFi | like the Mega, without SD card and PS2 (libraries not available / not compatible) |
| Pico, Pico W, Pico 2, Pico 2 W | like the Mega (SD card and PS2 included), without the IR receiver and text-to-speech |
| K210 (Maix Dock), micro:bit | base blocks only |

Blocks that stay Upload-only: insert source code, cooperative scheduler, comment blocks, the OpenAI and DeepSeek blocks
(they run in the browser, not on the board) and "print sector data" of the RFID extension (it prints to the serial
port). Long commands (a ringtone, speech, calibration) answer when they are done: the browser gives them a long timeout
and does not count the board's silence as a lost connection while one is running.

## Compatibility

`HELLO` returns the protocol version the firmware speaks. The app connects only when it equals `PROTOCOL_VERSION`
(`openblock-vm/src/io/live/opcodes.js`): otherwise it shows "The board runs another version of the live protocol" and
asks for a firmware update. Bump the version when an existing command changes meaning or layout; new commands do not
need a bump, because the `features` word tells the app what the firmware carries. A block whose command needs a feature
the firmware lacks is not sent: the app warns once ("A block needs a part this board's live firmware lacks"). The build
number (`FW_BUILD`, shown in the connect dialog) only says whether a newer image is bundled.

## System, bus and event commands

- `MILLIS`, `MICROS`: the board's clock. `SHIFT_IN`, `SHIFT_OUT`: shift registers. `DAC_WRITE` (ESP32 pins 25/26),
  `TOUCH_READ` (ESP32, ESP32-S3).
- `I2C_WRITE`, `I2C_READ`, `I2C_SCAN`, `SPI_TRANSFER`: raw bus access for anything without its own commands
  (`LivePeripheral.i2cWrite`, `i2cRead`, `i2cScan`, `spiTransfer`).
- Events: `WATCH_PIN` makes the board poll a pin and send `EVENT_PIN` (opcode `0xA001`, reqId 0: pin, level) for each
  change that matches the mode and holds for the debounce time; `WATCH_TOUCH` does the same for a touch pad
  (`EVENT_TOUCH`). `LivePeripheral.watchPin` / `watchTouch` register handlers, re-send the watches after a reconnect and
  drop them when the project stops. The "attach interrupt ... executes" blocks use this in live mode: each event runs the
  blocks inside, unless the previous run is still going.

## Link details

Bluetooth writes from the browser start at 20 bytes. After the handshake the app sends a padded ping of 180, then 100
bytes, and keeps the largest size the board answered (the browser cannot ask the negotiated MTU). Long strings of the
LCD, OLED, u8g2, SD, serial and speech blocks go out in several commands. The old Firmata firmware path is gone: every
board runs `openblock-live` or `openblock-live-avr`.
