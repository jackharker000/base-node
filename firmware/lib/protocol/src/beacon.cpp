#include "beacon.h"

#include "bytes.h"
#include "crc16.h"

namespace srt {

size_t encodeBeacon(const Beacon& in, uint8_t* out, size_t cap) {
  if (in.slotMapCount > BEACON_MAX_SLOTS) return 0;
  const size_t total = beaconEncodedSize(in.slotMapCount);
  if (cap < total) return 0;

  out[0] = in.version;
  out[1] = in.flags;
  out[2] = in.slotCount;
  putU16(out + 3, in.toaMs);
  putU16(out + 5, in.guardMs);
  putU64(out + 7, in.frameEpochMs);
  putU16(out + 15, in.seq);
  out[17] = in.slotMapCount;

  size_t off = BEACON_HEADER_SIZE;
  for (uint8_t i = 0; i < in.slotMapCount; ++i) {
    putU16(out + off, in.slotMap[i].nodeId);
    out[off + 2] = in.slotMap[i].slot;
    off += BEACON_ENTRY_SIZE;
  }

  const uint16_t crc = crc16Ccitt(out, off);
  putU16(out + off, crc);
  return total;
}

bool decodeBeacon(const uint8_t* buf, size_t len, Beacon& out) {
  if (len < BEACON_HEADER_SIZE + BEACON_CRC_SIZE) return false;

  const uint8_t slotMapCount = buf[17];
  if (slotMapCount > BEACON_MAX_SLOTS) return false;

  const size_t expected = beaconEncodedSize(slotMapCount);
  if (len != expected) return false;

  const size_t crcOff = expected - BEACON_CRC_SIZE;
  const uint16_t want = crc16Ccitt(buf, crcOff);
  const uint16_t got = getU16(buf + crcOff);
  if (want != got) return false;

  out.version      = buf[0];
  out.flags        = buf[1];
  out.slotCount    = buf[2];
  out.toaMs        = getU16(buf + 3);
  out.guardMs      = getU16(buf + 5);
  out.frameEpochMs = getU64(buf + 7);
  out.seq          = getU16(buf + 15);
  out.slotMapCount = slotMapCount;

  size_t off = BEACON_HEADER_SIZE;
  for (uint8_t i = 0; i < slotMapCount; ++i) {
    out.slotMap[i].nodeId = getU16(buf + off);
    out.slotMap[i].slot = buf[off + 2];
    off += BEACON_ENTRY_SIZE;
  }
  return true;
}

}  // namespace srt
