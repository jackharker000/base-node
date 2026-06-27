# LoRa packet format (the wire contract, ESP32 ↔ boats)

This document is the **single source of truth** for the over-the-air LoRa format used
between the boat nodes and the committee-boat base node. Both `firmware/` (which parses
and produces these bytes) and `gateway/` (which re-checks them) are tested against the
**committed byte vectors** in [`vectors/`](vectors/). A change here that breaks either
side fails CI.

> ⚠️ **The uplink and beacon formats must match the `boat-node` repository EXACTLY.** A
> mismatch fails *silently* — packets simply CRC-fail or decode to garbage with no error.
> Both the **28-byte uplink (v1)** and the **beacon (v2)** below are mirrored from
> `boat-node`'s authoritative `PACKET_FORMAT.md`, and the committed vectors in
> [`vectors/`](vectors/) are **byte-identical to boat-node's own sample frames**
> (`test_packet.cpp` / `test_beacon.cpp`). See `CHANGES.md`.

## 1. Radio parameters

| Parameter        | Value                                             |
|------------------|---------------------------------------------------|
| Band / region    | AS923-NZ (~923.2–924.8 MHz)                        |
| Default frequency | **923.2 MHz**                                     |
| Spreading factor | **SF7**                                            |
| Bandwidth        | **125 kHz**                                        |
| Coding rate      | **4/5**                                            |
| Preamble length  | 8 symbols                                          |
| Sync word        | **`0x12`** (private network)                       |
| PHY CRC          | **on** (LoRa hardware CRC, in addition to the payload CRC below) |
| Hardware         | **SX1262 + TCXO** over SPI                         |

Time-on-air for a ~20-byte payload at SF7/BW125/CR4/5 is ≈ **57 ms**; a real 28-byte
uplink is ≈ **62 ms**. This airtime drives the TDMA slot length (see §4).

## 2. Conventions

- **Endianness:** all multi-byte integers are **little-endian**.
- **Signedness:** `i32`/`i16` are two's-complement signed; `u*` are unsigned.
- **CRC:** every packet ends with a 2-byte **CRC-16/CCITT-FALSE**, little-endian,
  computed over **all preceding bytes** of the packet.

### CRC-16/CCITT-FALSE

| Property    | Value     |
|-------------|-----------|
| Width       | 16 bits   |
| Polynomial  | `0x1021`  |
| Init        | `0xFFFF`  |
| Reflect in  | no        |
| Reflect out | no        |
| XOR out     | `0x0000`  |
| **Check**   | `crc16("123456789") == 0x29B1` |

Reference implementation (bit-serial, MSB-first):

```
crc = 0xFFFF
for each byte b:
    crc ^= (b << 8)
    repeat 8 times:
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1)
    crc &= 0xFFFF
return crc
```

The same routine is used for the serial protocol (see `SERIAL_PROTOCOL.md`) — there is
exactly **one** CRC in this system.

## 3. Uplink packet (boat → base ESP32) — 28 bytes

This is what the base ESP32 **receives** and decodes. `decode()` MUST reject any buffer
whose length ≠ 28 or whose CRC does not verify.

| Off | Field          | Type | Bytes | Notes                                            |
|----:|----------------|------|------:|--------------------------------------------------|
|   0 | `version`      | u8   |     1 | protocol version, currently `1`                  |
|   1 | `node_id`      | u16  |     2 | per-boat id                                      |
|   3 | `sequence`     | u16  |     2 | per-node counter, **wraps at 65535 → 0**         |
|   5 | `latitude_e7`  | i32  |     4 | degrees × 1e7, signed                            |
|   9 | `longitude_e7` | i32  |     4 | degrees × 1e7, signed                            |
|  13 | `speed_cms`    | u16  |     2 | speed over ground, cm/s                          |
|  15 | `course_cdeg`  | u16  |     2 | course over ground, centidegrees, 0..35999       |
|  17 | `battery_mv`   | u16  |     2 | battery, millivolts                              |
|  19 | `gps_time`     | u32  |     4 | UTC seconds (Unix epoch)                         |
|  23 | `subsec_ms`    | u16  |     2 | sub-second, 0..999 ms                            |
|  25 | `flags`        | u8   |     1 | bit0 fix-valid, bit1 low-batt, bit2 selftest-fault |
|  26 | `crc`          | u16  |     2 | CRC-16/CCITT-FALSE over bytes 0..25, little-endian |

### Flags

| Bit | Mask   | Meaning          |
|----:|--------|------------------|
| 0   | `0x01` | GPS fix valid    |
| 1   | `0x02` | low battery      |
| 2   | `0x04` | self-test fault  |

### Known-good vector

See [`vectors/uplink.json`](vectors/uplink.json). The canonical 28-byte packet (boat-node's
`samplePacket()`) is:

```
013412cdab803323e7f80a3c6814025046930fc0235e68ee02030ee0
```

which decodes to: `version=1, node_id=4660 (0x1234), sequence=43981 (0xABCD),
latitude_e7=-417123456, longitude_e7=1748765432, speed_cms=532, course_cdeg=18000,
battery_mv=3987, gps_time=1751000000, subsec_ms=750, flags=0x03`, with `crc=0xE00E`.

Both halves MUST: decode this buffer to those fields; re-encode those fields to these
exact bytes; reject the same buffer with any single byte flipped; and reject a 27- or
29-byte buffer.

## 4. Beacon packet (base ESP32 → boats) — **version 2**

> ✅ **Mirrored from `boat-node`.** This is boat-node's authoritative beacon v2 layout
> (`include/beacon.h`, `src/beacon.cpp`), the **runtime authority** for frame timing and
> slot assignment. The base firmware MUST produce exactly these bytes — a mismatch is a
> silent failure (the fleet never syncs). The committed
> [`vectors/beacon.json`](vectors/beacon.json) is byte-identical to boat-node's
> `test_beacon.cpp` `sampleBeacon()`.

The beacon is broadcast periodically (default every ~2 s). It re-anchors every node's
frame epoch to a common race reference, arms/disarms transmission, and assigns each node
its TDMA slot via an authoritative `node_id → slot` table.

| Off    | Field            | Type | Bytes | Notes                                            |
|-------:|------------------|------|------:|--------------------------------------------------|
|   0    | `version`        | u8   |     1 | beacon version, currently **`2`**                |
|   1    | `frame_epoch_ms` | u64  |     8 | common UTC-ms reference for frame alignment      |
|   9    | `slot_count`     | u8   |     1 | slots per frame                                  |
|  10    | `flags`          | u8   |     1 | bit0 **armed**                                   |
|  11    | `assign_count`   | u8   |     1 | number of slot-assignment entries (N, 0..64)     |
|  12    | `assignments[N]` | —    |  3·N  | each entry: `node_id` u16 (LE), `slot` u8        |
| 12+3N  | `crc`            | u16  |     2 | CRC-16/CCITT-FALSE over bytes `0 .. 12+3N-1`, LE |

Total length = `14 + 3·N` bytes (14 for an empty table, 206 for a full 64-entry table).

### Flags

| Bit | Mask   | Meaning                                       |
|----:|--------|-----------------------------------------------|
| 0   | `0x01` | armed — assigned nodes may transmit           |

### Slot assignment is authoritative (the table is the single source of slot truth)

- A node finds its own `node_id` in the table and adopts the paired `slot` as its TDMA
  slot index at runtime.
- A node **absent** from the table has **no assigned slot** and **must not transmit** —
  it never guesses a slot. This is how the organiser prevents slot collisions.
- The table is capped at **64 entries** (`kBeaconMaxAssignments`). `decodeBeacon()`
  rejects a beacon whose length ≠ `14 + 3·assign_count`, whose `assign_count` > 64, or
  whose CRC mismatches.

### Slot timing is derived, never hardcoded — but **not** carried in the beacon

The beacon carries `frame_epoch_ms` and `slot_count`, **not** `toa_ms`/`guard_ms`. Each
node derives its slot length from its **own** configured time-on-air and guard:

```
slot_duration_ms = toa_ms + 2 * guard_ms
frame_duration_ms = slot_count * slot_duration_ms
slot_start_ms(slot) = frame_epoch_ms + slot * slot_duration_ms
```

With `toa_ms = 57`, `guard_ms = 20`: `slot_duration_ms = 97`, and a 50-slot frame is
`4850 ms`. In production set `toa_ms` to the measured airtime and slot/frame recompute.
On the base, `toa_ms`/`guard_ms` are set locally over serial (`SET_TIMING`, see
`SERIAL_PROTOCOL.md`) — they configure the base's own clock, they are not broadcast.

### Known-good vector

See [`vectors/beacon.json`](vectors/beacon.json). The canonical beacon (boat-node's
`sampleBeacon()`, a 3-entry table) is:

```
0200a6bbaf970100003201030700000c0005630031318b
```

which decodes to: `version=2, frame_epoch_ms=1751000000000, slot_count=50,
flags=0x01 (armed), assignments=[{7→0},{12→5},{99→49}]`, with `crc=0x8B31`.

The firmware encodes this; a boat decoder MUST accept it (round-trip), and a single
flipped byte MUST be rejected.

## 5. Capacity note

A full 64-entry assignment table is `14 + 3·64 = 206` bytes (~330 ms airtime at
SF7/BW125); a 50-boat fleet is ~164 bytes (~270 ms). The base sends the beacon
infrequently (default ~2 s), so this downlink airtime is acceptable, and the whole table
is sent in one beacon.
