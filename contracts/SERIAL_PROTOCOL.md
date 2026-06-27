# Serial protocol (the wire contract, ESP32 ↔ Raspberry Pi over USB)

This document is the **single source of truth** for the binary framing on the USB cable
between the base ESP32 and the Raspberry Pi. We own this contract end-to-end (both sides
live in this repo), so it is defined cleanly here and both halves implement the
**identical bytes**, tested against the committed vectors in [`vectors/`](vectors/).

The USB link is reliable and short (not radio), so there is no airtime budget — frames
are rich, fixed-or-length-prefixed binary, with a CRC for resilience against partial
reads, line noise, and resyncs after a reconnect.

## 1. Frame structure

Every frame, in **both** directions:

```
+--------+--------+-----------------+-------------------+------------------+
| MAGIC  | TYPE   | LEN (u16 LE)    | PAYLOAD (LEN B)   | CRC16 (u16 LE)   |
| 0xA5   | 1 byte | 2 bytes         | LEN bytes         | 2 bytes          |
+--------+--------+-----------------+-------------------+------------------+
```

| Field   | Size | Notes                                                              |
|---------|-----:|--------------------------------------------------------------------|
| `MAGIC` | 1    | always `0xA5`. Frame-start sentinel used to resynchronize.         |
| `TYPE`  | 1    | frame type (see §3).                                               |
| `LEN`   | 2    | payload length in bytes, u16 little-endian (0..65535).             |
| `PAYLOAD` | LEN | type-specific, little-endian (see §4).                            |
| `CRC16` | 2    | **CRC-16/CCITT-FALSE** over `TYPE ‖ LEN ‖ PAYLOAD` (everything between MAGIC and the CRC), little-endian. |

- Total frame size = `LEN + 6` bytes.
- The CRC algorithm is identical to the LoRa CRC (`PACKET_FORMAT.md` §2): poly `0x1021`,
  init `0xFFFF`, no reflection, XOR-out `0x0000`. There is one CRC in this system.
- The CRC covers `TYPE`, both `LEN` bytes, and the payload. It does **not** cover
  `MAGIC` (which is only a resync sentinel).

## 2. De-framing rules (both sides MUST implement)

A receiver maintains a byte buffer and:

1. **Resync:** discard bytes until the first byte is `MAGIC` (`0xA5`).
2. **Header wait:** need ≥ 4 bytes (`MAGIC`, `TYPE`, `LEN` lo/hi) before reading `LEN`.
3. **Body wait:** need ≥ `LEN + 6` bytes total before parsing a frame.
4. **CRC check:** compute CRC over `TYPE ‖ LEN ‖ PAYLOAD`; if it mismatches, **drop the
   single leading `MAGIC` byte** and resync from step 1 (a false `0xA5` inside noise must
   not wedge the parser). Count the error.
5. On success, deliver `(TYPE, PAYLOAD)` and consume `LEN + 6` bytes.
6. A `LEN` larger than a sane bound (recommended cap **2048**) is treated as corruption:
   drop the leading `MAGIC` and resync. This prevents a garbage length from stalling on
   an impossible body.

This makes the parser tolerant of partial reads, arbitrary garbage between frames, and
mid-frame disconnects — required by the gateway (`gateway/` §5.1).

## 3. Frame types

Direction is fixed per type. ESP32→Pi types are `0x0x`; Pi→ESP32 (control) are `0x8x`.

| Type   | Dir       | Name          | Purpose                                             |
|--------|-----------|---------------|-----------------------------------------------------|
| `0x01` | ESP32→Pi  | `UPLINK`      | one decoded boat packet + radio metadata            |
| `0x02` | ESP32→Pi  | `HEALTH`      | periodic ESP32 health/status (fixed core)           |
| `0x03` | ESP32→Pi  | `LOG`         | UTF-8 debug log line (optional)                     |
| `0x05` | ESP32→Pi  | `ACK`         | acknowledgement of a control frame                  |
| `0x06` | ESP32→Pi  | `NODE_STATS`  | per-node last-heard table (variable length)         |
| `0x81` | Pi→ESP32  | `SET_ARMED`   | set the armed flag                                  |
| `0x82` | Pi→ESP32  | `SET_EPOCH`   | set the frame epoch (ms UTC)                        |
| `0x83` | Pi→ESP32  | `SET_SLOTMAP` | set slot assignments (node_id → slot)               |
| `0x84` | Pi→ESP32  | `SET_TIMING`  | set slot_count, toa_ms, guard_ms                    |
| `0x85` | Pi→ESP32  | `PING`        | request a HEALTH frame (empty payload)              |

## 4. Payload layouts (little-endian)

### `0x01 UPLINK` (ESP32 → Pi) — 38-byte payload

The decoded uplink fields (identical order to `PACKET_FORMAT.md` §3, minus the LoRa CRC)
plus radio metadata the base measured on reception.

| Off | Field          | Type | Bytes | Notes                                   |
|----:|----------------|------|------:|-----------------------------------------|
|   0 | `version`      | u8   |     1 | from the uplink                         |
|   1 | `node_id`      | u16  |     2 |                                         |
|   3 | `sequence`     | u16  |     2 |                                         |
|   5 | `latitude_e7`  | i32  |     4 |                                         |
|   9 | `longitude_e7` | i32  |     4 |                                         |
|  13 | `speed_cms`    | u16  |     2 |                                         |
|  15 | `course_cdeg`  | u16  |     2 |                                         |
|  17 | `battery_mv`   | u16  |     2 |                                         |
|  19 | `gps_time`     | u32  |     4 |                                         |
|  23 | `subsec_ms`    | u16  |     2 |                                         |
|  25 | `flags`        | u8   |     1 |                                         |
|  26 | `rssi_dbm`     | i16  |     2 | received signal strength, dBm (signed)  |
|  28 | `snr_cdb`      | i16  |     2 | signal-to-noise ratio, **centi-dB** (dB × 100, signed) |
|  30 | `rx_time_ms`   | u64  |     8 | base reception time, UTC ms (GPS-disciplined if available, else monotonic) |

`snr` is carried as centi-dB so RadioLib's fractional dB (e.g. `9.25`) survives as the
integer `925`. The Pi divides by 100.

Known-good vector: [`vectors/serial_uplink.json`](vectors/serial_uplink.json) —
```
a5012600013412cdab803323e7f80a3c6814025046930fc0235e68ee0203a5ff9d03eea8bbaf97010000c23d
```
carrying the same boat fields as the uplink vector plus `rssi_dbm=-91`, `snr_cdb=925`
(9.25 dB), `rx_time_ms=1751000000750`.

### `0x02 HEALTH` (ESP32 → Pi) — 40-byte payload

| Off | Field             | Type | Bytes | Notes                                |
|----:|-------------------|------|------:|--------------------------------------|
|   0 | `fw_version`      | u32  |     4 | packed `(major<<16)|(minor<<8)|patch` |
|   4 | `uptime_s`        | u32  |     4 | seconds since boot                   |
|   8 | `packets_rx_total`| u32  |     4 | good uplinks since boot              |
|  12 | `crc_errors_total`| u32  |     4 | LoRa CRC failures since boot         |
|  16 | `pps_cHz`         | u16  |     2 | packets/sec × 100                    |
|  18 | `gps_fix`         | u8   |     1 | 0/1                                  |
|  19 | `pps_locked`      | u8   |     1 | 0/1 — PPS discipline locked          |
|  20 | `sats`            | u8   |     1 | satellites in use                    |
|  21 | `slot_count`      | u8   |     1 | current beacon slot count            |
|  22 | `armed`           | u8   |     1 | current armed flag                   |
|  23 | `_reserved`       | u8   |     1 | 0                                    |
|  24 | `frame_epoch_ms`  | u64  |     8 | current beacon epoch                 |
|  32 | `last_beacon_ms`  | u64  |     8 | UTC ms of last beacon TX             |

### `0x06 NODE_STATS` (ESP32 → Pi) — variable

| Off | Field    | Type | Bytes | Notes                              |
|----:|----------|------|------:|------------------------------------|
|   0 | `count`  | u8   |     1 | number of node entries (N)         |
|   1 | entries  | —    | 16·N  | repeated, see below                |

Each entry (16 bytes):

| Off | Field          | Type | Bytes |
|----:|----------------|------|------:|
|   0 | `node_id`      | u16  |     2 |
|   2 | `last_rssi_dbm`| i16  |     2 |
|   4 | `packets`      | u32  |     4 |
|   8 | `last_heard_ms`| u64  |     8 |

### `0x03 LOG` (ESP32 → Pi) — variable

Payload is a UTF-8 string of `LEN` bytes (no NUL terminator).

### `0x05 ACK` (ESP32 → Pi) — 2-byte payload

| Off | Field      | Type | Bytes | Notes                                |
|----:|------------|------|------:|--------------------------------------|
|   0 | `ref_type` | u8   |     1 | the control TYPE being acknowledged  |
|   1 | `code`     | u8   |     1 | 0 = applied, non-zero = rejected     |

### `0x81 SET_ARMED` (Pi → ESP32) — 1-byte payload

| Off | Field   | Type | Bytes | Notes        |
|----:|---------|------|------:|--------------|
|   0 | `armed` | u8   |     1 | 0 or 1       |

Vector: [`vectors/serial_set_armed.json`](vectors/serial_set_armed.json) → `a5810100015d08`.

### `0x82 SET_EPOCH` (Pi → ESP32) — 8-byte payload

| Off | Field            | Type | Bytes | Notes              |
|----:|------------------|------|------:|--------------------|
|   0 | `frame_epoch_ms` | u64  |     8 | UTC ms             |

Vector: `a582080000a6bbaf970100006604` (epoch = 1751000000000).

### `0x83 SET_SLOTMAP` (Pi → ESP32) — variable

| Off | Field   | Type | Bytes | Notes                              |
|----:|---------|------|------:|------------------------------------|
|   0 | `count` | u8   |     1 | number of entries (N)              |
|   1 | entries | —    |  3·N  | each: `node_id` u16, `slot` u8     |

Vector: [`vectors/serial_set_slotmap.json`](vectors/serial_set_slotmap.json) →
`a5830a00030700000c0005630031c01c` (`[{7→0},{12→5},{99→49}]`). The entry layout matches
the beacon v2 assignment table in `PACKET_FORMAT.md` so the ESP32 can fold a `SET_SLOTMAP`
straight into its beacon.

### `0x84 SET_TIMING` (Pi → ESP32) — 5-byte payload

| Off | Field        | Type | Bytes | Notes                         |
|----:|--------------|------|------:|-------------------------------|
|   0 | `slot_count` | u8   |     1 |                               |
|   1 | `toa_ms`     | u16  |     2 | measured time-on-air          |
|   3 | `guard_ms`   | u16  |     2 | guard interval                |

Vector: `a5840500323900140031e2` (`slot_count=50, toa_ms=57, guard_ms=20`). The ESP32
derives `slot_duration_ms = toa_ms + 2*guard_ms` and `frame_duration_ms` from these.

### `0x85 PING` (Pi → ESP32) — empty payload

Requests a `HEALTH` frame. Frame is `a5 85 00 00 <crc16>`.

## 5. Control flow

- The Pi pulls race/slot config from the cloud, caches it, and pushes `SET_ARMED`,
  `SET_EPOCH`, `SET_SLOTMAP`, `SET_TIMING` so the ESP32's beacon stays correct **even
  while offline** (the cache survives a cell dropout).
- The ESP32 replies to each control frame with an `ACK` and folds the new values into
  the next beacon.
- The Pi may send `PING` to solicit an immediate `HEALTH`.
