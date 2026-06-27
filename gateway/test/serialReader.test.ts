// Serial reader robustness: partial reads, garbage between frames, and reconnect after a
// device disconnect — all with a mock BytePort (no hardware).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { SerialReader } from '../src/serial/reader';
import type { BytePort } from '../src/serial/port';
import { SerialType, decodeUplinkPayload, type SerialFrame } from '../src/contract/serial';
import { CV_SERIAL_UPLINK_BYTES, CV_SERIAL_UPLINK_FIELDS } from '../src/contract/vectors.generated';
import { createLogger } from '../src/log';

const log = createLogger('test', 'error');

class FakePort extends EventEmitter implements BytePort {
  written: Uint8Array[] = [];
  closed = false;
  write(data: Uint8Array): void {
    this.written.push(data);
  }
  close(): void {
    this.closed = true;
  }
  feed(bytes: Uint8Array): void {
    this.emit('data', bytes);
  }
}

describe('SerialReader', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reassembles a frame delivered in arbitrary partial chunks', () => {
    const port = new FakePort();
    const frames: SerialFrame[] = [];
    const reader = new SerialReader(() => port, (f) => frames.push(f), log);
    reader.start();

    // Deliver the 44-byte frame one byte at a time.
    for (const b of CV_SERIAL_UPLINK_BYTES) port.feed(Uint8Array.of(b));

    expect(frames).toHaveLength(1);
    expect(frames[0].type).toBe(SerialType.UPLINK);
    expect(decodeUplinkPayload(frames[0].payload)).toEqual(CV_SERIAL_UPLINK_FIELDS);
  });

  it('ignores leading garbage and still finds the frame', () => {
    const port = new FakePort();
    const frames: SerialFrame[] = [];
    const reader = new SerialReader(() => port, (f) => frames.push(f), log);
    reader.start();

    port.feed(Uint8Array.of(0x00, 0xff, 0x13, 0x37)); // junk, no magic
    port.feed(CV_SERIAL_UPLINK_BYTES); // real frame

    expect(frames).toHaveLength(1);
    expect(frames[0].type).toBe(SerialType.UPLINK);
  });

  it('parses two back-to-back frames in one chunk', () => {
    const port = new FakePort();
    const frames: SerialFrame[] = [];
    const reader = new SerialReader(() => port, (f) => frames.push(f), log);
    reader.start();

    const two = new Uint8Array(CV_SERIAL_UPLINK_BYTES.length * 2);
    two.set(CV_SERIAL_UPLINK_BYTES, 0);
    two.set(CV_SERIAL_UPLINK_BYTES, CV_SERIAL_UPLINK_BYTES.length);
    port.feed(two);

    expect(frames).toHaveLength(2);
  });

  it('reconnects after the device disconnects, and does not splice across the gap', () => {
    const ports: FakePort[] = [];
    const frames: SerialFrame[] = [];
    const reader = new SerialReader(
      () => {
        const p = new FakePort();
        ports.push(p);
        return p;
      },
      (f) => frames.push(f),
      log,
      { reconnectMs: 1000 },
    );
    reader.start();

    // First port delivers HALF a frame, then drops.
    const half = CV_SERIAL_UPLINK_BYTES.slice(0, 20);
    ports[0].feed(half);
    ports[0].emit('close');
    expect(frames).toHaveLength(0);

    // After the reconnect delay, a new port is opened.
    vi.advanceTimersByTime(1000);
    expect(ports).toHaveLength(2);

    // The new connection delivers a WHOLE frame; the stale half must not corrupt it.
    ports[1].feed(CV_SERIAL_UPLINK_BYTES);
    expect(frames).toHaveLength(1);
    expect(frames[0].type).toBe(SerialType.UPLINK);

    reader.stop();
  });
});
