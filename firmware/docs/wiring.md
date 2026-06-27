# Base ESP32 wiring

The base node is **one enclosure** containing the ESP32 and the Raspberry Pi, joined by a
short **USB cable** (the ESP32's USB-UART is the serial link in `contracts/SERIAL_PROTOCOL.md`).
This document covers the ESP32 ↔ SX1262 ↔ GPS wiring inside that box.

```
                 +-------------------+
   SX1262  <--SPI-->     ESP32        <--USB serial-->  Raspberry Pi  --> cloud
   (+TCXO)            (LoRa base)      (one enclosure)   (gateway)
   GPS    <--UART+PPS->     |
                       status LED
```

## SX1262 (LoRa radio, SPI + control lines)

Default pin map in `src/main.cpp` (adjust `PIN_LORA_*` to your board):

| SX1262 | ESP32 GPIO | Notes                              |
|--------|-----------:|------------------------------------|
| NSS/CS | 5          | SPI chip-select                    |
| DIO1   | 26         | IRQ (RX-done / TX-done)            |
| RESET  | 27         | reset                              |
| BUSY   | 25         | busy line (required by SX126x)    |
| SCK    | 18         | VSPI SCK                           |
| MISO   | 19         | VSPI MISO                          |
| MOSI   | 23         | VSPI MOSI                          |
| DIO2   | —          | used internally as RF switch (`setDio2AsRfSwitch(true)`) |
| VCC    | 3V3        | the SX1262 is a 3.3 V part         |
| GND    | GND        |                                    |

- The module **must** have a **TCXO** (SX1262 + TCXO over SPI). `LORA_TCXO_V` in
  `include/config.h` sets the TCXO reference (default 1.8 V) — match your module.
- Radio PHY (set in `config.h`, must match `contracts/PACKET_FORMAT.md` and the fleet):
  **923.2 MHz, SF7, BW 125 kHz, CR 4/5, preamble 8, sync word 0x12, PHY CRC on.**

## GPS (UART + PPS)

| GPS  | ESP32 GPIO | Notes                                 |
|------|-----------:|---------------------------------------|
| TX   | 16 (RX2)   | NMEA out → ESP32                       |
| RX   | 17 (TX2)   | optional config in                    |
| PPS  | 4          | pulse-per-second, rising-edge IRQ      |
| VCC  | 3V3        |                                        |
| GND  | GND        |                                        |

- NMEA is parsed with TinyGPSPlus at 9600 baud (default for most modules).
- **PPS is the shared clock.** The rising edge marks the start of the next UTC second;
  the firmware disciplines its millisecond clock to it (`disciplineClock()` in
  `main.cpp`) and derives `frame_epoch_ms` from GPS UTC. Without PPS lock the base does
  not transmit beacons (it has no trustworthy clock).

## Status LED

| LED       | ESP32 GPIO | Meaning                          |
|-----------|-----------:|----------------------------------|
| onboard   | 2          | solid = PPS/clock locked; off = no lock |

## USB serial to the Pi

The ESP32's USB-UART (CP2102/CH340/native USB depending on board) carries the binary
serial protocol to the Pi at **115200 baud** (`SERIAL_BAUD` in `config.h`). On the Pi
this enumerates as `/dev/ttyUSB0` or `/dev/ttyACM0` — see `gateway/docs/pi-setup.md`.

## Power

Both boards run from the committee boat's 5 V/USB supply inside the shared enclosure.
Give the SX1262 a clean 3.3 V rail; LoRa TX current spikes can brown out an undersized
regulator and corrupt GPS/serial.

## Status

This pin map and the radio/GPS bring-up code are **hardware-unverified** (no board in CI).
See `CHANGES.md`. The protocol/timing logic the firmware depends on is fully covered by
the native Unity tests.
