// Contract parity tests: the gateway codecs must agree byte-for-byte with the committed
// vectors in contracts/vectors/ (via the generated vectors.generated.ts) — the SAME
// vectors firmware/test/test_main.cpp checks. A contract change that breaks this side
// fails CI here.
import { describe, it, expect } from 'vitest';

import { crc16Ccitt } from '../src/contract/crc16';
import { decodeUplink, encodeUplink } from '../src/contract/uplink';
import {
  decodeBeacon,
  encodeBeacon,
  beaconArmed,
  beaconSlotForNode,
  type Beacon,
} from '../src/contract/beacon';
import {
  FrameParser,
  SerialType,
  encodeFrame,
  decodeUplinkPayload,
  encodeUplinkPayload,
  encodeSetArmed,
  encodeSetEpoch,
  encodeSetTiming,
  encodeSetSlotMap,
} from '../src/contract/serial';
import { bytesEqual } from '../src/contract/bytes';
import {
  CV_CRC_CHECK,
  CV_UPLINK_BYTES,
  CV_UPLINK_FIELDS,
  CV_BEACON_BYTES,
  CV_BEACON_FIELDS,
  CV_SERIAL_UPLINK_BYTES,
  CV_SERIAL_UPLINK_FIELDS,
  CV_SERIAL_SET_ARMED_BYTES,
  CV_SERIAL_SET_EPOCH_BYTES,
  CV_SERIAL_SET_SLOTMAP_BYTES,
  CV_SERIAL_SET_TIMING_BYTES,
} from '../src/contract/vectors.generated';

describe('crc16/ccitt-false', () => {
  it('matches the canonical check value', () => {
    const ascii = new TextEncoder().encode('123456789');
    expect(crc16Ccitt(ascii)).toBe(0x29b1);
    expect(crc16Ccitt(ascii)).toBe(CV_CRC_CHECK);
  });
});

describe('uplink vector parity', () => {
  it('decodes the committed bytes to the committed fields', () => {
    const u = decodeUplink(CV_UPLINK_BYTES);
    expect(u).not.toBeNull();
    expect(u).toEqual(CV_UPLINK_FIELDS);
  });

  it('re-encodes the committed fields to the committed bytes', () => {
    const out = encodeUplink({ ...CV_UPLINK_FIELDS });
    expect(bytesEqual(out, CV_UPLINK_BYTES)).toBe(true);
  });

  it('rejects a corrupted CRC', () => {
    const bad = CV_UPLINK_BYTES.slice();
    bad[10] ^= 0x01;
    expect(decodeUplink(bad)).toBeNull();
  });

  it('rejects a wrong length', () => {
    expect(decodeUplink(CV_UPLINK_BYTES.slice(0, 27))).toBeNull();
    const longer = new Uint8Array(29);
    longer.set(CV_UPLINK_BYTES);
    expect(decodeUplink(longer)).toBeNull();
  });
});

describe('beacon vector parity', () => {
  it('decodes the committed bytes (a boat decoder would accept it)', () => {
    const b = decodeBeacon(CV_BEACON_BYTES);
    expect(b).not.toBeNull();
    expect(b!.version).toBe(2);
    expect(b!.slot_count).toBe(CV_BEACON_FIELDS.slot_count);
    expect(b!.frame_epoch_ms).toBe(CV_BEACON_FIELDS.frame_epoch_ms);
    expect(beaconArmed(b!)).toBe(true);
    expect(b!.slot_map).toEqual(CV_BEACON_FIELDS.slot_map);
    // authoritative table: a listed node gets its slot; an absent node gets none
    expect(beaconSlotForNode(b!, 12)).toBe(5);
    expect(beaconSlotForNode(b!, 1234)).toBeNull();
  });

  it('re-encodes the committed fields to the committed bytes', () => {
    const b: Beacon = { ...CV_BEACON_FIELDS, slot_map: [...CV_BEACON_FIELDS.slot_map] };
    expect(bytesEqual(encodeBeacon(b), CV_BEACON_BYTES)).toBe(true);
  });

  it('rejects a corrupted CRC', () => {
    const bad = CV_BEACON_BYTES.slice();
    bad[8] ^= 0x80;
    expect(decodeBeacon(bad)).toBeNull();
  });
});

describe('serial UPLINK frame parity', () => {
  it('parses the committed frame to the committed fields', () => {
    const parser = new FrameParser();
    const frames = parser.push(CV_SERIAL_UPLINK_BYTES);
    expect(frames).toHaveLength(1);
    expect(frames[0].type).toBe(SerialType.UPLINK);
    const decoded = decodeUplinkPayload(frames[0].payload);
    expect(decoded).toEqual(CV_SERIAL_UPLINK_FIELDS);
    expect(parser.crcErrors).toBe(0);
  });

  it('re-encodes the committed fields to the committed frame', () => {
    const f = CV_SERIAL_UPLINK_FIELDS;
    const payload = encodeUplinkPayload(f, {
      rssi_dbm: f.rssi_dbm,
      snr_cdb: f.snr_cdb,
      rx_time_ms: f.rx_time_ms,
    });
    const frame = encodeFrame(SerialType.UPLINK, payload);
    expect(bytesEqual(frame, CV_SERIAL_UPLINK_BYTES)).toBe(true);
  });
});

describe('serial control frame parity (Pi -> ESP32)', () => {
  it('SET_ARMED matches the committed frame', () => {
    expect(bytesEqual(encodeSetArmed(true), CV_SERIAL_SET_ARMED_BYTES)).toBe(true);
  });
  it('SET_EPOCH matches the committed frame', () => {
    expect(bytesEqual(encodeSetEpoch(1751000000000), CV_SERIAL_SET_EPOCH_BYTES)).toBe(true);
  });
  it('SET_TIMING matches the committed frame', () => {
    expect(bytesEqual(encodeSetTiming(50, 57, 20), CV_SERIAL_SET_TIMING_BYTES)).toBe(true);
  });
  it('SET_SLOTMAP matches the committed frame (entry layout = beacon v2 table)', () => {
    const entries = [
      { node_id: 7, slot: 0 },
      { node_id: 12, slot: 5 },
      { node_id: 99, slot: 49 },
    ];
    expect(bytesEqual(encodeSetSlotMap(entries), CV_SERIAL_SET_SLOTMAP_BYTES)).toBe(true);
  });
});
