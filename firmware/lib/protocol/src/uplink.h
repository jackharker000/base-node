// Uplink packet (boat -> base ESP32): 28 bytes, little-endian, trailing CRC-16/CCITT-FALSE.
// Matches contracts/PACKET_FORMAT.md section 3 EXACTLY (must equal boat-node).
#pragma once
#include <cstdint>
#include <cstddef>

namespace srt {

constexpr size_t  UPLINK_SIZE = 28;
constexpr uint8_t UPLINK_VERSION = 1;

// flags bits
constexpr uint8_t UPLINK_FLAG_FIX_VALID = 0x01;
constexpr uint8_t UPLINK_FLAG_LOW_BATT = 0x02;
constexpr uint8_t UPLINK_FLAG_SELFTEST_FAULT = 0x04;

struct Uplink {
  uint8_t  version;
  uint16_t nodeId;
  uint16_t sequence;
  int32_t  latitudeE7;
  int32_t  longitudeE7;
  uint16_t speedCms;
  uint16_t courseCdeg;
  uint16_t batteryMv;
  uint32_t gpsTime;
  uint16_t subsecMs;
  uint8_t  flags;
};

// Decode + verify. Returns true only if len == 28 and the trailing CRC matches.
bool decodeUplink(const uint8_t* buf, size_t len, Uplink& out);

// Encode 28 bytes (fields + CRC) into out. Returns 28, or 0 if cap < 28.
size_t encodeUplink(const Uplink& in, uint8_t* out, size_t cap);

inline bool uplinkFixValid(const Uplink& u) { return (u.flags & UPLINK_FLAG_FIX_VALID) != 0; }

}  // namespace srt
