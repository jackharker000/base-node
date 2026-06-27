// Uplink packet codec (boat -> base): 28 bytes LE + trailing CRC.
// Matches contracts/PACKET_FORMAT.md section 3 and firmware/lib/protocol/src/uplink.*.
import { ByteReader, ByteWriter } from './bytes';
import { crc16Ccitt } from './crc16';

export const UPLINK_SIZE = 28;
export const UPLINK_VERSION = 1;

export const UPLINK_FLAG_FIX_VALID = 0x01;
export const UPLINK_FLAG_LOW_BATT = 0x02;
export const UPLINK_FLAG_SELFTEST_FAULT = 0x04;

export interface Uplink {
  version: number;
  node_id: number;
  sequence: number;
  latitude_e7: number;
  longitude_e7: number;
  speed_cms: number;
  course_cdeg: number;
  battery_mv: number;
  gps_time: number;
  subsec_ms: number;
  flags: number;
}

/** Decode + verify. Returns null if length != 28 or the CRC is wrong. */
export function decodeUplink(buf: Uint8Array): Uplink | null {
  if (buf.length !== UPLINK_SIZE) return null;
  const want = crc16Ccitt(buf, 0, 26);
  const got = buf[26] | (buf[27] << 8);
  if (want !== got) return null;

  const r = new ByteReader(buf);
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
  };
}

/** Encode 28 bytes (fields + CRC). */
export function encodeUplink(u: Uplink): Uint8Array {
  const w = new ByteWriter();
  w.u8(u.version)
    .u16(u.node_id)
    .u16(u.sequence)
    .i32(u.latitude_e7)
    .i32(u.longitude_e7)
    .u16(u.speed_cms)
    .u16(u.course_cdeg)
    .u16(u.battery_mv)
    .u32(u.gps_time)
    .u16(u.subsec_ms)
    .u8(u.flags);
  const body = w.bytes(); // 26 bytes
  const crc = crc16Ccitt(body, 0, 26);
  const out = new Uint8Array(UPLINK_SIZE);
  out.set(body);
  out[26] = crc & 0xff;
  out[27] = (crc >>> 8) & 0xff;
  return out;
}

export function uplinkFixValid(u: Uplink): boolean {
  return (u.flags & UPLINK_FLAG_FIX_VALID) !== 0;
}
