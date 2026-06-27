// USB serial protocol codec (ESP32 <-> Pi). Matches contracts/SERIAL_PROTOCOL.md and
// firmware/lib/protocol/src/serial.*.
//
// The gateway SENDS control frames (0x8x) and RECEIVES telemetry frames (0x0x). The
// FrameParser is the robust de-framer required by the Pi: it tolerates partial reads,
// arbitrary garbage between frames, and resyncs on the MAGIC sentinel.
import { ByteReader, ByteWriter } from './bytes';
import { crc16Ccitt } from './crc16';
import type { SlotAssignment } from './beacon';
import type { Uplink } from './uplink';

export const SERIAL_MAGIC = 0xa5;
export const SERIAL_OVERHEAD = 6; // magic + type + len(2) + crc(2)
export const SERIAL_MAX_PAYLOAD = 2048;

export enum SerialType {
  UPLINK = 0x01,
  HEALTH = 0x02,
  LOG = 0x03,
  ACK = 0x05,
  NODE_STATS = 0x06,
  SET_ARMED = 0x81,
  SET_EPOCH = 0x82,
  SET_SLOTMAP = 0x83,
  SET_TIMING = 0x84,
  PING = 0x85,
}

export const SERIAL_UPLINK_PAYLOAD_SIZE = 38;
export const SERIAL_HEALTH_PAYLOAD_SIZE = 40;

export interface SerialFrame {
  type: number;
  payload: Uint8Array;
}

export interface UplinkMeta {
  rssi_dbm: number;
  snr_cdb: number;
  rx_time_ms: number;
}

export interface DecodedUplinkFrame extends Uplink {
  rssi_dbm: number;
  snr_cdb: number;
  rx_time_ms: number;
}

export interface Health {
  fw_version: number;
  uptime_s: number;
  packets_rx_total: number;
  crc_errors_total: number;
  pps_chz: number;
  gps_fix: number;
  pps_locked: number;
  sats: number;
  slot_count: number;
  armed: number;
  frame_epoch_ms: number;
  last_beacon_ms: number;
}

// --- Generic framing --------------------------------------------------------

export function encodeFrame(type: number, payload: Uint8Array): Uint8Array {
  if (payload.length > SERIAL_MAX_PAYLOAD) throw new Error('serial payload too large');
  const out = new Uint8Array(payload.length + SERIAL_OVERHEAD);
  out[0] = SERIAL_MAGIC;
  out[1] = type & 0xff;
  out[2] = payload.length & 0xff;
  out[3] = (payload.length >>> 8) & 0xff;
  out.set(payload, 4);
  const crc = crc16Ccitt(out, 1, 4 + payload.length); // TYPE..PAYLOAD
  out[4 + payload.length] = crc & 0xff;
  out[5 + payload.length] = (crc >>> 8) & 0xff;
  return out;
}

// --- Control-frame encoders (Pi -> ESP32) ----------------------------------

export function encodeSetArmed(armed: boolean): Uint8Array {
  return encodeFrame(SerialType.SET_ARMED, Uint8Array.of(armed ? 1 : 0));
}

export function encodeSetEpoch(frameEpochMs: number | bigint): Uint8Array {
  return encodeFrame(SerialType.SET_EPOCH, new ByteWriter().u64(frameEpochMs).bytes());
}

export function encodeSetTiming(slotCount: number, toaMs: number, guardMs: number): Uint8Array {
  return encodeFrame(
    SerialType.SET_TIMING,
    new ByteWriter().u8(slotCount).u16(toaMs).u16(guardMs).bytes(),
  );
}

export function encodeSetSlotMap(entries: SlotAssignment[]): Uint8Array {
  const w = new ByteWriter().u8(entries.length);
  for (const e of entries) w.u16(e.node_id).u8(e.slot);
  return encodeFrame(SerialType.SET_SLOTMAP, w.bytes());
}

export function encodePing(): Uint8Array {
  return encodeFrame(SerialType.PING, new Uint8Array(0));
}

// --- Telemetry decoders (ESP32 -> Pi) --------------------------------------

export function decodeUplinkPayload(payload: Uint8Array): DecodedUplinkFrame | null {
  if (payload.length !== SERIAL_UPLINK_PAYLOAD_SIZE) return null;
  const r = new ByteReader(payload);
  return {
    version: r.u8(),
    node_id: r.u16(),
    sequence: r.u16(),
    latitude_e7: r.i32(),
    longitude_e7: r.i32(),
    speed_cms: r.u16(),
    course_cdeg: r.u16(),
    battery_mv: r.u16(),
    gps_time: r.u32(),
    subsec_ms: r.u16(),
    flags: r.u8(),
    rssi_dbm: r.i16(),
    snr_cdb: r.i16(),
    rx_time_ms: r.u64n(),
  };
}

export function encodeUplinkPayload(u: Uplink, m: UplinkMeta): Uint8Array {
  return new ByteWriter()
    .u8(u.version)
    .u16(u.node_id)
    .u16(u.sequence)
    .i32(u.latitude_e7)
    .i32(u.longitude_e7)
    .u16(u.speed_cms)
    .u16(u.course_cdeg)
    .u16(u.battery_mv)
    .u32(u.gps_time)
    .u16(u.subsec_ms)
    .u8(u.flags)
    .i16(m.rssi_dbm)
    .i16(m.snr_cdb)
    .u64(m.rx_time_ms)
    .bytes();
}

export function decodeHealthPayload(payload: Uint8Array): Health | null {
  if (payload.length !== SERIAL_HEALTH_PAYLOAD_SIZE) return null;
  const r = new ByteReader(payload);
  const h: Health = {
    fw_version: r.u32(),
    uptime_s: r.u32(),
    packets_rx_total: r.u32(),
    crc_errors_total: r.u32(),
    pps_chz: r.u16(),
    gps_fix: r.u8(),
    pps_locked: r.u8(),
    sats: r.u8(),
    slot_count: r.u8(),
    armed: r.u8(),
    frame_epoch_ms: 0,
    last_beacon_ms: 0,
  };
  r.u8(); // reserved
  h.frame_epoch_ms = r.u64n();
  h.last_beacon_ms = r.u64n();
  return h;
}

// --- Robust incremental de-framer ------------------------------------------

export class FrameParser {
  private buf = new Uint8Array(0);
  private crcErrorsCount = 0;

  get crcErrors(): number {
    return this.crcErrorsCount;
  }

  reset(): void {
    this.buf = new Uint8Array(0);
  }

  /** Append a received chunk and return every complete, CRC-valid frame now available. */
  push(chunk: Uint8Array): SerialFrame[] {
    if (this.buf.length === 0) {
      this.buf = chunk.slice();
    } else {
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
    }

    const frames: SerialFrame[] = [];
    let cursor = 0;

    for (;;) {
      // 1. resync to MAGIC
      while (cursor < this.buf.length && this.buf[cursor] !== SERIAL_MAGIC) cursor++;
      if (this.buf.length - cursor < 4) break; // need magic + type + len

      const len = this.buf[cursor + 2] | (this.buf[cursor + 3] << 8);
      if (len > SERIAL_MAX_PAYLOAD) {
        this.crcErrorsCount++; // impossible length -> false magic; skip it
        cursor++;
        continue;
      }

      const total = len + SERIAL_OVERHEAD;
      if (this.buf.length - cursor < total) break; // need more bytes

      const crcCalc = crc16Ccitt(this.buf, cursor + 1, cursor + 4 + len);
      const crcRx = this.buf[cursor + 4 + len] | (this.buf[cursor + 5 + len] << 8);
      if (crcCalc === crcRx) {
        frames.push({
          type: this.buf[cursor + 1],
          payload: this.buf.slice(cursor + 4, cursor + 4 + len),
        });
        cursor += total;
      } else {
        this.crcErrorsCount++; // bad CRC -> drop the leading magic and resync
        cursor++;
      }
    }

    // keep only the unconsumed tail
    this.buf = cursor >= this.buf.length ? new Uint8Array(0) : this.buf.slice(cursor);
    return frames;
  }
}
