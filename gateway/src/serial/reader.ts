// Reads framed telemetry from the ESP32 over serial. Tolerates partial reads and garbage
// (the FrameParser handles those) and survives device disconnects by reconnecting via the
// injected port factory. No hardware needed for tests — a mock BytePort is enough.
import { FrameParser, type SerialFrame } from '../contract/serial';
import type { BytePort } from './port';
import type { ControlSender } from '../downlink/downlink';
import type { Logger } from '../log';

export interface SerialReaderOptions {
  reconnectMs: number;
}

export type FrameHandler = (frame: SerialFrame) => void;

// Doubles as the downlink ControlSender: it owns the current port, so control frames go
// out the same connection telemetry comes in on.
export class SerialReader implements ControlSender {
  private parser = new FrameParser();
  private port: BytePort | undefined;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly openPort: () => BytePort,
    private readonly onFrame: FrameHandler,
    private readonly log: Logger,
    private readonly opts: SerialReaderOptions = { reconnectMs: 1000 },
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.port?.close();
    this.port = undefined;
  }

  /** Send a control frame to the ESP32 over the current connection. */
  send(frame: Uint8Array): void {
    if (this.port) {
      this.port.write(frame);
    } else {
      // Dropped while disconnected; the downlink loop re-applies cached config on the next
      // poll once the link is back, so the ESP32 still converges.
      this.log.warn('serial not connected; control frame dropped');
    }
  }

  get connected(): boolean {
    return this.port !== undefined;
  }

  /** Frame CRC errors seen on the link (observability). */
  get crcErrors(): number {
    return this.parser.crcErrors;
  }

  private connect(): void {
    if (this.stopped) return;
    this.parser.reset(); // a fresh connection must not splice onto a half-read frame
    let port: BytePort;
    try {
      port = this.openPort();
    } catch (e) {
      this.log.warn('serial open failed', { err: String(e) });
      this.scheduleReconnect();
      return;
    }
    this.port = port;

    port.on('data', (chunk) => {
      for (const frame of this.parser.push(chunk)) {
        try {
          this.onFrame(frame);
        } catch (e) {
          this.log.error('frame handler threw', { err: String(e), type: frame.type });
        }
      }
    });
    port.on('error', (err) => {
      this.log.warn('serial error; will reconnect', { err: String(err) });
      this.scheduleReconnect();
    });
    port.on('close', () => {
      this.log.warn('serial closed; will reconnect');
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.port?.close();
    this.port = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.opts.reconnectMs);
  }
}
