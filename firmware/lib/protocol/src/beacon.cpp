#include "beacon.h"

#include "bytes.h"
#include "crc16.h"

namespace srt {

size_t encodeBeacon(const Beacon& in, uint8_t* out, size_t cap) {
  if (in.assignCount > BEACON_MAX_SLOTS) return 0;
  const size_t total = beaconEncodedSize(in.assignCount);
  if (cap < total) return 0;

  out[0] = in.version;
  putU64(out + 1, in.frameEpochMs);
  out[9] = in.slotCount;
  out[10] = in.flags;
  out[11] = in.assignCount;

  size_t off = BEACON_HEADER_SIZE;
  for (uint8_t i = 0; i < in.assignCount; ++i) {
    putU16(out + off, in.assignments[i].nodeId);
    out[off + 2] = in.assignments[i].slot;
    off += BEACON_ENTRY_SIZE;
  }

  const uint16_t crc = crc16Ccitt(out, off);
  putU16(out + off, crc);
  return total;
}

bool decodeBeacon(const uint8_t* buf, size_t len, Beacon& out) {
  if (len < BEACON_MIN_SIZE) return false;

  const uint8_t assignCount = buf[11];
  if (assignCount > BEACON_MAX_SLOTS) return false;

  const size_t expected = beaconEncodedSize(assignCount);
  if (len != expected) return false;

  const size_t crcOff = expected - BEACON_CRC_SIZE;
  const uint16_t want = crc16Ccitt(buf, crcOff);
  const uint16_t got = getU16(buf + crcOff);
  if (want != got) return false;

  out.version      = buf[0];
  out.frameEpochMs = getU64(buf + 1);
  out.slotCount    = buf[9];
  out.flags        = buf[10];
  out.assignCount  = assignCount;

  size_t off = BEACON_HEADER_SIZE;
  for (uint8_t i = 0; i < assignCount; ++i) {
    out.assignments[i].nodeId = getU16(buf + off);
    out.assignments[i].slot = buf[off + 2];
    off += BEACON_ENTRY_SIZE;
  }
  return true;
}

bool beaconSlotForNode(const Beacon& b, uint16_t nodeId, uint8_t& outSlot) {
  for (uint8_t i = 0; i < b.assignCount && i < BEACON_MAX_SLOTS; ++i) {
    if (b.assignments[i].nodeId == nodeId) {
      outSlot = b.assignments[i].slot;
      return true;
    }
  }
  return false;
}

}  // namespace srt
