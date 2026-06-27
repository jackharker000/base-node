// Beacon packet (base ESP32 -> boats): base-node v1, little-endian, trailing CRC.
// Matches contracts/PACKET_FORMAT.md section 4.
//
// !! base-node v1 — MUST be reconciled with boat-node's authoritative layout before
//    live interop. See contracts/PACKET_FORMAT.md and CHANGES.md.
#pragma once
#include <cstdint>
#include <cstddef>

namespace srt {

constexpr uint8_t BEACON_VERSION = 1;
constexpr uint8_t BEACON_FLAG_ARMED = 0x01;
constexpr size_t  BEACON_MAX_SLOTS = 64;        // covers a 50-boat fleet with headroom
constexpr size_t  BEACON_HEADER_SIZE = 18;      // bytes before the slot map
constexpr size_t  BEACON_ENTRY_SIZE = 3;        // node_id u16 + slot u8
constexpr size_t  BEACON_CRC_SIZE = 2;

struct SlotAssignment {
  uint16_t nodeId;
  uint8_t  slot;
};

struct Beacon {
  uint8_t  version;
  uint8_t  flags;
  uint8_t  slotCount;
  uint16_t toaMs;
  uint16_t guardMs;
  uint64_t frameEpochMs;
  uint16_t seq;
  uint8_t  slotMapCount;
  SlotAssignment slotMap[BEACON_MAX_SLOTS];
};

// Total encoded size for a beacon carrying `slotMapCount` entries: 20 + 3*count.
inline size_t beaconEncodedSize(uint8_t slotMapCount) {
  return BEACON_HEADER_SIZE + BEACON_ENTRY_SIZE * slotMapCount + BEACON_CRC_SIZE;
}

// Encode beacon (+CRC) into out. Returns encoded length, or 0 on overflow / too many slots.
size_t encodeBeacon(const Beacon& in, uint8_t* out, size_t cap);

// Decode + verify. Returns true only if the length is consistent and the CRC matches.
bool decodeBeacon(const uint8_t* buf, size_t len, Beacon& out);

inline bool beaconArmed(const Beacon& b) { return (b.flags & BEACON_FLAG_ARMED) != 0; }

}  // namespace srt
