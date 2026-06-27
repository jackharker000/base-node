// CRC-16/CCITT-FALSE — identical to the firmware (contracts/PACKET_FORMAT.md section 2).
// poly 0x1021, init 0xFFFF, no reflection, xorout 0x0000. check("123456789") == 0x29B1.

export function crc16CcittUpdate(
  crc: number,
  data: Uint8Array,
  start = 0,
  end: number = data.length,
): number {
  for (let i = start; i < end; i++) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc & 0xffff;
}

export function crc16Ccitt(data: Uint8Array, start = 0, end: number = data.length): number {
  return crc16CcittUpdate(0xffff, data, start, end);
}
