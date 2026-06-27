#include "uplink.h"

#include "bytes.h"
#include "crc16.h"

namespace srt {

bool decodeUplink(const uint8_t* buf, size_t len, Uplink& out) {
  if (len != UPLINK_SIZE) return false;
  // CRC covers bytes 0..25; bytes 26..27 are the little-endian CRC.
  const uint16_t want = crc16Ccitt(buf, 26);
  const uint16_t got = getU16(buf + 26);
  if (want != got) return false;

  out.version     = buf[0];
  out.nodeId      = getU16(buf + 1);
  out.sequence    = getU16(buf + 3);
  out.latitudeE7  = getI32(buf + 5);
  out.longitudeE7 = getI32(buf + 9);
  out.speedCms    = getU16(buf + 13);
  out.courseCdeg  = getU16(buf + 15);
  out.batteryMv   = getU16(buf + 17);
  out.gpsTime     = getU32(buf + 19);
  out.subsecMs    = getU16(buf + 23);
  out.flags       = buf[25];
  return true;
}

size_t encodeUplink(const Uplink& in, uint8_t* out, size_t cap) {
  if (cap < UPLINK_SIZE) return 0;
  out[0] = in.version;
  putU16(out + 1, in.nodeId);
  putU16(out + 3, in.sequence);
  putI32(out + 5, in.latitudeE7);
  putI32(out + 9, in.longitudeE7);
  putU16(out + 13, in.speedCms);
  putU16(out + 15, in.courseCdeg);
  putU16(out + 17, in.batteryMv);
  putU32(out + 19, in.gpsTime);
  putU16(out + 23, in.subsecMs);
  out[25] = in.flags;
  const uint16_t crc = crc16Ccitt(out, 26);
  putU16(out + 26, crc);
  return UPLINK_SIZE;
}

}  // namespace srt
