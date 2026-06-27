// Byte-level serial port abstraction. The reader and tests depend only on BytePort, so
// the real device and a mock are interchangeable (no hardware needed for tests).
import { createReadStream, createWriteStream, type ReadStream, type WriteStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Logger } from '../log';

export interface BytePort {
  on(event: 'data', cb: (chunk: Uint8Array) => void): void;
  on(event: 'close', cb: () => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  write(data: Uint8Array): void;
  close(): void;
}

// Real Linux/Pi serial port: set the line discipline + baud with `stty`, then stream the
// character device. This keeps the gateway free of any native serial dependency. The ESP32
// USB-UART enumerates as /dev/ttyUSB0 or /dev/ttyACM0 (see docs/pi-setup.md).
export class FileBytePort extends EventEmitter implements BytePort {
  private rs: ReadStream | undefined;
  private ws: WriteStream | undefined;

  constructor(
    private readonly device: string,
    private readonly baud: number,
    private readonly log: Logger,
  ) {
    super();
  }

  open(): void {
    execFile(
      'stty',
      ['-F', this.device, String(this.baud), 'raw', '-echo', '-echoe', '-echok', 'min', '1', 'time', '0'],
      (err) => {
        if (err) this.log.warn('stty failed (continuing)', { err: String(err) });
        this.rs = createReadStream(this.device);
        this.ws = createWriteStream(this.device);
        this.rs.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
          this.emit('data', new Uint8Array(buf));
        });
        this.rs.on('error', (e) => this.emit('error', e));
        this.rs.on('close', () => this.emit('close'));
        this.ws.on('error', (e) => this.emit('error', e));
      },
    );
  }

  write(data: Uint8Array): void {
    this.ws?.write(Buffer.from(data));
  }

  close(): void {
    this.rs?.close();
    this.ws?.close();
  }
}
