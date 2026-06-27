// Little-endian byte readers/writers shared by all wire codecs.
// u64 values in this system (ms timestamps, epochs) are well within Number.MAX_SAFE_INTEGER,
// so the *n() accessors return a number; raw BigInt is available when needed.

export class ByteWriter {
  private readonly out: number[] = [];

  u8(v: number): this {
    this.out.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    this.out.push(v & 0xff, (v >>> 8) & 0xff);
    return this;
  }
  i16(v: number): this {
    return this.u16(v & 0xffff);
  }
  u32(v: number): this {
    this.out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  i32(v: number): this {
    return this.u32(v >>> 0);
  }
  u64(v: number | bigint): this {
    let x = BigInt(v) & 0xffffffffffffffffn;
    for (let i = 0; i < 8; i++) {
      this.out.push(Number(x & 0xffn));
      x >>= 8n;
    }
    return this;
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.out);
  }
  get length(): number {
    return this.out.length;
  }
}

export class ByteReader {
  private off: number;
  private readonly dv: DataView;

  constructor(private readonly data: Uint8Array, off = 0) {
    this.off = off;
    this.dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  u8(): number {
    const v = this.dv.getUint8(this.off);
    this.off += 1;
    return v;
  }
  u16(): number {
    const v = this.dv.getUint16(this.off, true);
    this.off += 2;
    return v;
  }
  i16(): number {
    const v = this.dv.getInt16(this.off, true);
    this.off += 2;
    return v;
  }
  u32(): number {
    const v = this.dv.getUint32(this.off, true);
    this.off += 4;
    return v;
  }
  i32(): number {
    const v = this.dv.getInt32(this.off, true);
    this.off += 4;
    return v;
  }
  u64(): bigint {
    const v = this.dv.getBigUint64(this.off, true);
    this.off += 8;
    return v;
  }
  u64n(): number {
    return Number(this.u64());
  }
  get offset(): number {
    return this.off;
  }
  get remaining(): number {
    return this.data.byteLength - this.off;
  }
}

export function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
