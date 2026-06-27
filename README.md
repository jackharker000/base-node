# base-node — Sail Race Tracker committee-boat base node

The **base node** is the committee-boat half of the Sail Race Tracker: a system that
live-tracks up to ~50 racing boats during a regatta over LoRa and replays races
afterwards — **without** Meshtastic or LoRaWAN.

It is **one physical box containing two processors cabled together over USB**:

```
        LoRa (AS923-NZ, SF7/BW125)                 USB serial                 Cellular / hotspot
boats  ───────────────────────────►  ESP32  ◄──────────────────────►  Raspberry Pi  ───────────────►  Cloudflare
 ≤49      uplinks (28-byte packets)  (radio)     binary frames        (gateway)        store & forward    (mirror)
        ◄───────────────────────────  beacon  (TDMA sync, slot map)
```

- The **ESP32** (`firmware/`) is the LoRa base radio. It receives the boats' GPS
  uplinks, decodes + CRC-checks them, and pushes them to the Pi over USB serial. It
  also transmits a **TDMA timing beacon** every frame that keeps the whole fleet
  synchronized to GPS UTC.
- The **Raspberry Pi** (`gateway/`) is the internet gateway. It stores every fix in a
  local **SQLite** database (the authoritative source of truth), forwards batches to
  the cloud with store-and-forward (lossless and duplicate-free across cellular
  dropouts), and pulls race/slot configuration back down to feed the ESP32's beacon.

There is **no shore station** — the base travels with the fleet on the committee boat.
The Pi's local database is authoritative; the cloud is a mirror. A dropped cell signal
must only *delay* the cloud, never lose or duplicate race data.

## Why one repository

The two processors run different languages on different chips, but they share two
contracts that must never silently diverge:

1. the **LoRa packet/beacon format** (ESP32 ↔ boats), and
2. the **USB serial protocol** (ESP32 ↔ Pi).

Both contracts live in [`contracts/`](contracts/) as the single source of truth, and
**both halves are driven by them and tested against the same committed byte vectors**.
Keeping `firmware/` and `gateway/` in one repo means a change to a contract is committed,
reviewed, and CI-tested **together** with both sides that depend on it — they cannot
drift across separate repos or separate PRs. One CI workflow builds and tests **both**
halves on every push.

## Layout

```
contracts/   THE SHARED SOURCE OF TRUTH — both halves depend on this
  PACKET_FORMAT.md     LoRa wire format: 28-byte uplink + beacon, CRC-16/CCITT-FALSE
  SERIAL_PROTOCOL.md   ESP32 <-> Pi USB serial framing, both directions
  schema.sql           DB schema shared by Pi (SQLite) and cloud (Postgres/D1)
  vectors/             known-good byte vectors both halves test against (parity)
firmware/    ESP32 half — C++17 / PlatformIO (esp32dev + native test env)
gateway/     Raspberry Pi half — TypeScript / Node LTS (Vitest)
tools/       contract codegen: vectors -> C header + TS module, with CI drift check
```

## The two contracts in one minute

- **Uplink (boat → ESP32):** fixed **28 bytes, little-endian**, trailing
  **CRC-16/CCITT-FALSE** (poly `0x1021`, init `0xFFFF`). See
  [`contracts/PACKET_FORMAT.md`](contracts/PACKET_FORMAT.md).
- **Beacon (ESP32 → boats):** TDMA frame timing + slot-assignment map. Implemented here
  as a clearly-versioned **v1** that **must be reconciled with the `boat-node` repo's
  authoritative layout** before live interop — see `CHANGES.md` and the warning in
  `PACKET_FORMAT.md`.
- **Serial (ESP32 ↔ Pi):** length-prefixed binary frames
  `[A5][type][len u16][payload][crc16]`. We own this contract; see
  [`contracts/SERIAL_PROTOCOL.md`](contracts/SERIAL_PROTOCOL.md).

Slot timing is **derived, never hardcoded**:
`slot_duration = toa_ms + 2*guard_ms`, default `guard_ms = 20`, so with `toa_ms = 57`
a slot ≈ 97 ms and a 50-slot frame ≈ 4850 ms. Set `toa_ms` to the measured airtime in
production and slot/frame recompute.

## Build & test

### Firmware (ESP32)

Requires [PlatformIO](https://platformio.org/) (`pip install platformio`).

```bash
cd firmware
pio test -e native      # host unit tests (CRC, uplink decode, beacon, serial, slot timing)
pio run  -e esp32dev    # cross-compile the ESP32 image (RadioLib + TinyGPSPlus)
```

Pure timing/protocol logic lives in `firmware/lib/protocol/` and is unit-tested off
hardware in the `native` environment. Radio/GPS/UART glue is under `#ifdef ARDUINO` and
only compiles for `esp32dev`. `lib_deps` are scoped to `esp32dev` so the native tests
have no Arduino dependencies.

### Gateway (Raspberry Pi)

Requires Node.js LTS (tested on Node 22).

```bash
cd gateway
npm install
npm run typecheck       # strict tsc, no emit
npm test                # Vitest: ingest, idempotent upsert + seq-wrap, store-and-forward, downlink
npm run build           # tsc -> dist/
npm start               # run the gateway (configure via env, see gateway/docs/pi-setup.md)
```

The serial port and the cloud HTTP client are injected interfaces, so ingest, idempotent
upsert, seq-wrap, and the full store-and-forward queue (enqueue/batch/ack/retry/
dead-letter/resume) are all testable with no hardware and no network.

### Contract parity

```bash
node tools/gen-vectors.mjs --check   # fail if generated vectors drift from contracts/
```

CI runs both test suites plus the parity drift check on every push/PR; it fails if
either half, or the parity check, fails.

## Documentation

- [`firmware/docs/wiring.md`](firmware/docs/wiring.md) — ESP32 ↔ SX1262 ↔ GPS pinout, USB to the Pi.
- [`gateway/docs/pi-setup.md`](gateway/docs/pi-setup.md) — OS image, serial perms, autostart, cellular / Cloudflare Tunnel.
- [`CHANGES.md`](CHANGES.md) — honest status: what is tested, compile-only, or needs hardware / live cloud.

## License

MIT — see [`LICENSE`](LICENSE).
