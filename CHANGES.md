# CHANGES — honest status

This is a frank account of what is **tested**, what is **compile-only / typechecked**, and
what **needs hardware or a live cloud** to verify. Nothing below is claimed to work on
real radios or a real Cloudflare backend unless it says so.

## Beacon reconciliation (the headline)

The `boat-node` firmware **was provided**, so the LoRa formats are **mirrored from it, not
guessed**:

- **Uplink (v1):** byte-identical to boat-node. The committed vector
  (`contracts/vectors/uplink.json`) is boat-node's own `test_packet.cpp` `samplePacket()`
  — `013412cdab803323e7f80a3c6814025046930fc0235e68ee02030ee0` (crc `0xE00E`).
- **Beacon (v2):** reconciled to boat-node's authoritative `include/beacon.h` /
  `src/beacon.cpp`. Layout `14 + 3·N` bytes: `version(=2)`, `frame_epoch_ms u64`,
  `slot_count`, `flags`, `assign_count`, `assignments[node_id u16, slot u8]`, `crc`. The
  committed vector (`contracts/vectors/beacon.json`) is byte-identical to boat-node's
  `test_beacon.cpp` `sampleBeacon()` —
  `0200a6bbaf970100003201030700000c0005630031318b` (crc `0x8B31`). Both halves
  encode/decode to exactly these bytes.

> An earlier draft of this repo implemented a *different* "base-node v1" beacon as a
> placeholder (version 1; carried `toa_ms`/`guard_ms`/`seq`). That guess has been
> **removed and replaced** by the real v2. Note the v2 beacon does **not** carry
> `toa_ms`/`guard_ms`/`seq`: each node derives slot length from its own `toa_ms`/`guard_ms`
> (`slot = toa + 2·guard`); on the base these are set locally over serial (`SET_TIMING`),
> not broadcast.

The serial protocol (`contracts/SERIAL_PROTOCOL.md`) is **owned by this repo** (boat-node
has no Pi link), defined cleanly here, and implemented identically by both halves.

## ✅ Tested (automated, green in CI)

**Firmware native unit tests** — `cd firmware && pio test -e native` → **22/22 pass**:
- CRC-16/CCITT-FALSE check value `0x29B1`, and CRC over the committed uplink body.
- Uplink decode of the committed bytes → expected fields; re-encode → exact bytes;
  rejects a flipped bit and a wrong length.
- Beacon **v2** encode → byte-identical to boat-node's sample; decode round-trip;
  `slotForNode` lookup (present → slot, absent → none); corruption + wrong-length
  rejection; empty-table round-trip (14 bytes).
- Serial framing encode; the byte-wise de-framer (incl. resync after garbage/oversize
  length and CRC-error counting); control-frame parsing (armed/epoch/timing/slotmap);
  SET_SLOTMAP entry layout folds into the beacon assignment table.
- Slot-timing derivation (`97 ms` slot, `4850 ms` frame), slot index, frame-epoch
  progression.

**Gateway tests** — `cd gateway && npm test` (Vitest) → **42/42 pass** across 7 files:
- `contract.test.ts` — parity against the **same generated vectors** the firmware uses:
  CRC, uplink decode/encode/reject, beacon v2 decode/encode + `slotForNode`, serial UPLINK
  frame parse/encode, and the four control frames (SET_ARMED/EPOCH/TIMING/SLOTMAP).
- `sequence.test.ts` — extended-sequence de-wrap: forward advance, idempotent retransmit,
  wrap `65535→0` (no collision), restart re-seed from the DB.
- `ingest.test.ts` — schema applied to SQLite; idempotent upsert on `(node_id, seq)`;
  seq-wrap stored as distinct rows; monotonic across a simulated restart; node last-heard.
- `forwarder.test.ts` — store-and-forward proven **lossless and duplicate-free**: survives
  a long outage (no drops, no dead-letters), dedupes resends after lost acks, never marks
  synced before the cloud acks, resumes after a restart, dead-letters poison records, and
  **isolates a single poison record** even when the cloud can't identify it.
- `serialReader.test.ts` — partial-chunk reassembly, leading-garbage tolerance,
  back-to-back frames, and **reconnect** without splicing across the gap (mock port).
- `downlink.test.ts` — pulling config emits SET_TIMING/EPOCH/SLOTMAP/ARMED; unchanged
  version is a no-op; **offline re-applies cached config** so the beacon stays correct.
- `health.test.ts` — snapshot (ingest, queue depth, per-node last-heard, degraded when
  serial is down) and the sliding-window ingest rate.

**Contract parity guard** — `node tools/gen-vectors.mjs --check` regenerates the C header
and TS module from `contracts/vectors/` and fails CI on any drift. Both halves consume
these generated vectors, so a contract change that breaks either side fails CI.

**Firmware `esp32dev` image** — `cd firmware && pio run -e esp32dev` **links successfully**
in this environment: RAM 7.7% (25,168 B), Flash 23.4% (306,757 B), valid `firmware.bin`.
This verifies the RadioLib/TinyGPSPlus glue **compiles and links** — but it has **not** run
on a board (see below).

**Gateway typecheck & build** — `npm run typecheck` (strict `tsc`) is clean; `npm run build`
emits `dist/`.

## 🟡 Compile-only / typechecked (built, not behaviorally tested)

- **Firmware Arduino glue** (`firmware/src/main.cpp`): SX1262 RX/TX via RadioLib, GPS NMEA
  via TinyGPSPlus, the PPS interrupt + clock discipline, UART I/O, the beacon scheduler,
  health frames, and the status LED. It compiles and links into the `esp32dev` image, but
  its runtime behavior is **unverified** (no board in the loop).
- **Gateway `FileBytePort`** (`src/serial/port.ts`): the real Linux serial port (sets baud
  via `stty`, streams the char device). Typechecked; tests use a mock `BytePort`, so this
  exact path has not run against a device.
- **`HttpCloudClient`** (`src/forward/cloudClient.ts`): `fetch` + bearer key + HMAC-signed
  body, with the retryable/permanent status classification. Exercised only through mocks.
- **`LocalApi`** (`src/api/localApi.ts`): the optional HTTP+WS fallback. HTTP/route logic
  is simple and typechecked; the WebSocket broadcast path has no automated test.
- **systemd unit** (`gateway/systemd/base-gateway.service`): provided; not installed here.

## 🔴 Needs hardware

- SX1262 + TCXO bring-up; real LoRa RX of boat uplinks and TX of the beacon at
  923.2 MHz / SF7 / BW125 / sync `0x12`; on-air interop with the boat-node fleet.
- GPS UTC + **PPS** discipline; deriving `frame_epoch_ms` from GPS; real slot timing.
- A real `/dev/ttyUSB0`/`/dev/ttyACM0` ESP32↔Pi link, including unplug/replug reconnects.
- Measured time-on-air for the real 28-byte frame (set `toa_ms` accordingly; slot/frame
  recompute automatically).

## 🔴 Needs live cloud

- A real Cloudflare Worker/D1 with the `POST /api/v1/fixes` (idempotent on `(node_id,seq)`)
  and `GET /api/v1/config?since=` endpoints, plus server-side API-key auth and HMAC
  verification.
- End-to-end store-and-forward and downlink against the real API over a real cellular link
  (the lossless/dup-free/resume properties are proven here only against a mock cloud).

## Design notes worth knowing

- **Authoritative local DB:** the Pi's SQLite (WAL) is the source of truth; the cloud is a
  mirror. Writes never block on the network. A dropped cell signal only *delays* the cloud.
- **Idempotent + wrap-safe sequence:** the DB stores an **extended** monotonic sequence
  (the 16-bit on-air `sequence` de-wrapped, `seq % 65536` recovers the wire value). This
  makes `UNIQUE(node_id, seq)` both idempotent (a retransmit maps to the same value) and
  wrap-safe (`65535→65536`, no collision) — which a raw 16-bit key cannot be. It follows
  boat-node's "cyclic sequence, wrap-aware arithmetic" guidance.
- **Schema is shared:** the gateway applies `contracts/schema.sql` verbatim (it also runs
  as-is on Cloudflare D1, which is SQLite); two documented dialect tweaks make it Postgres-
  portable.
- **No secrets committed:** cloud URL, API key, serial device, and intervals are all env-
  driven (`gateway/.env.example`); the API key is rotatable and used to HMAC-sign requests.
