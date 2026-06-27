// Beacon codec (base -> boats): version 2, LE + trailing CRC.
// Mirrored EXACTLY from boat-node (include/beacon.h) — the runtime authority for frame
// timing and slot assignment. Matches contracts/PACKET_FORMAT.md section 4 and
// firmware/lib/protocol/src/beacon.*.
//
//   off    field           type bytes
//   0      version         u8   1     = 2
//   1      frame_epoch_ms  u64  8
//   9      slot_count      u8   1
//   10     flags           u8   1     bit0 armed
//   11     assign_count    u8   1     0..64
//   12     assignments     3*N        node_id u16 (LE) + slot u8
//   12+3N  crc             u16  2
import { ByteReader, ByteWriter } from './bytes';
import { crc16Ccitt } from './crc16';

export const BEACON_VERSION = 2;
export const BEACON_FLAG_ARMED = 0x01;
export const BEACON_MAX_SLOTS = 64;
export const BEACON_HEADER_SIZE = 12;
export const BEACON_ENTRY_SIZE = 3;
export const BEACON_CRC_SIZE = 2;
export const BEACON_MIN_SIZE = BEACON_HEADER_SIZE + BEACON_CRC_SIZE; // 14

export interface SlotAssignment {
  node_id: number;
  slot: number;
}

export interface Beacon {
  version: number;
  frame_epoch_ms: number;
  slot_count: number;
  flags: number;
  slot_map: SlotAssignment[]; // the authoritative assignment table
}

export function beaconEncodedSize(assignCount: number): number {
  return BEACON_HEADER_SIZE + BEACON_ENTRY_SIZE * assignCount + BEACON_CRC_SIZE;
}

export function encodeBeacon(b: Beacon): Uint8Array {
  if (b.slot_map.length > BEACON_MAX_SLOTS) throw new Error('beacon assignment table too large');
  const w = new ByteWriter();
  w.u8(b.version).u64(b.frame_epoch_ms).u8(b.slot_count).u8(b.flags).u8(b.slot_map.length);
  for (const e of b.slot_map) w.u16(e.node_id).u8(e.slot);
  const body = w.bytes();
  const crc = crc16Ccitt(body);
  const out = new Uint8Array(body.length + 2);
  out.set(body);
  out[body.length] = crc & 0xff;
  out[body.length + 1] = (crc >>> 8) & 0xff;
  return out;
}

export function decodeBeacon(buf: Uint8Array): Beacon | null {
  if (buf.length < BEACON_MIN_SIZE) return null;
  const assignCount = buf[11];
  if (assignCount > BEACON_MAX_SLOTS) return null;
  const expected = beaconEncodedSize(assignCount);
  if (buf.length !== expected) return null;

  const crcOff = expected - BEACON_CRC_SIZE;
  const want = crc16Ccitt(buf, 0, crcOff);
  const got = buf[crcOff] | (buf[crcOff + 1] << 8);
  if (want !== got) return null;

  const r = new ByteReader(buf);
  const beacon: Beacon = {
    version: r.u8(),
    frame_epoch_ms: r.u64n(),
    slot_count: r.u8(),
    flags: r.u8(),
    slot_map: [],
  };
  const count = r.u8();
  for (let i = 0; i < count; i++) beacon.slot_map.push({ node_id: r.u16(), slot: r.u8() });
  return beacon;
}

export function beaconArmed(b: Beacon): boolean {
  return (b.flags & BEACON_FLAG_ARMED) !== 0;
}

/** A node finds its assigned slot in the table; null if absent (-> it must stay silent). */
export function beaconSlotForNode(b: Beacon, nodeId: number): number | null {
  for (const e of b.slot_map) if (e.node_id === nodeId) return e.slot;
  return null;
}
