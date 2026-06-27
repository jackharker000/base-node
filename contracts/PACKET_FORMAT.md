# LoRa packet format (the wire contract, ESP32 ↔ boats)

This document is the **single source of truth** for the over-the-air LoRa format used
between the boat nodes and the committee-boat base node. Both `firmware/` (which parses
and produces these bytes) and `gateway/` (which re-checks them) are tested against the
**committed byte vectors** in [`vectors/`](vectors/). A change here that breaks either
side fails CI.

> ⚠️ **The uplink format must match the `boat-node` repository EXACTLY.** A mismatch
> fails *silently* — packets simply CRC-fail or decode to garbage with no error. The
> 28-byte uplink below is fully specified and fixed. The **beacon is a base-node v1**
> (see the warning in §3) and must be reconciled with `boat-node`'s authoritative
> layout before live interop.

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

See [`vectors/uplink.json`](vectors/uplink.json). The canonical 28-byte packet is:

```
012a00e803e02209ea68c32a6803023930930f00f15365fa0001be88
```

which decodes to: `version=1, node_id=42, sequence=1000, latitude_e7=-368500000,
longitude_e7=1747633000, speed_cms=515, course_cdeg=12345, battery_mv=3987,
gps_time=1700000000, subsec_ms=250, flags=0x01`, with `crc=0x88BE`.

Both halves MUST: decode this buffer to those fields; re-encode those fields to these
exact bytes; reject the same buffer with any single byte flipped; and reject a 27- or
29-byte buffer.

## 4. Beacon packet (base ESP32 → boats) — base-node **v1**

> 🚧 **base-node v1 — MUST be reconciled with `boat-node`.** The authoritative beacon
> layout is defined by the `boat-node` repository. That repository was **not visible**
> when this contract was written, so the layout below is a clearly-versioned v1
> implementing the fields the system design requires. **Do not assume live fleet
> interop until this is byte-compared against `boat-node`'s `PACKET_FORMAT.md` and any
> differences reconciled.** This is tracked in `CHANGES.md`. A wrong beacon means the
> fleet never syncs, so it is flagged loudly rather than silently guessed.

The beacon is broadcast **every frame**. It carries the common frame start time, the
slot count, the armed flag, the timing parameters needed to *derive* slot length, and
the **slot-assignment map** so boats learn their slot over the air.

| Off | Field            | Type | Bytes | Notes                                                |
|----:|------------------|------|------:|------------------------------------------------------|
|   0 | `version`        | u8   |     1 | beacon version, currently `1`                        |
|   1 | `flags`          | u8   |     1 | bit0 **armed** (boats may transmit)                  |
|   2 | `slot_count`     | u8   |     1 | number of slots in the frame                         |
|   3 | `toa_ms`         | u16  |     2 | time-on-air used to derive slot length               |
|   5 | `guard_ms`       | u16  |     2 | guard interval each side of a slot                   |
|   7 | `frame_epoch_ms` | u64  |     8 | UTC milliseconds of this frame's start               |
|  15 | `seq`            | u16  |     2 | beacon/frame counter, wraps at 65535                 |
|  17 | `slot_map_count` | u8   |     1 | number of slot-assignment entries that follow (N)    |
|  18 | `slot_map[N]`    | —    |  3·N  | each entry: `node_id` u16, `slot` u8                 |
| 18+3N | `crc`          | u16  |     2 | CRC-16/CCITT-FALSE over all preceding bytes, LE      |

Total length = `20 + 3·N` bytes.

### Flags

| Bit | Mask   | Meaning                        |
|----:|--------|--------------------------------|
| 0   | `0x01` | armed — boats may transmit     |

### Disambiguation from uplinks

A boat distinguishes a beacon from another boat's uplink by **length + CRC**: an uplink
is always exactly 28 bytes, a beacon is `20 + 3·N` and CRC-checks against this layout.
(When reconciling with `boat-node`, confirm its discriminator — it may instead use a
dedicated type byte. Mirror whatever `boat-node` does.)

### Slot timing is derived, never hardcoded

```
slot_duration_ms = toa_ms + 2 * guard_ms
frame_duration_ms = slot_count * slot_duration_ms
slot_start_ms(slot) = frame_epoch_ms + slot * slot_duration_ms
```

With `toa_ms = 57`, `guard_ms = 20`: `slot_duration_ms = 97`, and a 50-slot frame is
`4850 ms`. In production set `toa_ms` to the measured airtime and slot/frame recompute.
Carrying `toa_ms`/`guard_ms` in the beacon lets every boat derive identical slot timing
without a hardcoded constant.

### Known-good vector

See [`vectors/beacon.json`](vectors/beacon.json). The canonical beacon (with a 3-entry
slot map) is:

```
010132390014000068e5cf8b0100000700032a00000700016300021a74
```

which decodes to: `version=1, flags=0x01 (armed), slot_count=50, toa_ms=57,
guard_ms=20, frame_epoch_ms=1700000000000, seq=7, slot_map=[{42→0},{7→1},{99→2}]`, with
`crc=0x741A`.

The firmware encodes this; a boat decoder MUST accept it (round-trip), and a single
flipped byte MUST be rejected.

## 5. Capacity note

A 50-entry slot map is `20 + 3·50 = 170` bytes, within the LoRa max payload (≈255 B at
SF7) but with meaningfully more airtime than a 28-byte uplink. v1 sends the full map in
one beacon for simplicity; production may page the map across frames. This is noted in
`CHANGES.md`.
