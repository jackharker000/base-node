// Beacon packet (base ESP32 -> boats): version 2, LE + trailing CRC.
// Mirrored EXACTLY from boat-node (include/beacon.h, src/beacon.cpp) — it is the runtime
// authority for frame timing and slot assignment. See contracts/PACKET_FORMAT.md section 4.
//
//   off    field           type bytes
//   0      version         u8   1     = BEACON_VERSION (2)
//   1      frame_epoch_ms  u64  8     common UTC-ms reference for frames
//   9      slot_count      u8   1     slots per frame
//   10     flags           u8   1     bit0 = armed
//   11     assign_count    u8   1     number of assignment entries (0..64)
//   12     assignments     3*N        each: node_id u16 (LE) + slot u8
//   12+3N  crc             u16  2     CRC-16/CCITT-FALSE over bytes 0..12+3N-1
#pragma once
#include <cstdint>
#include <cstddef>

namespace srt {

constexpr uint8_t BEACON_VERSION = 2;
constexpr uint8_t BEACON_FLAG_ARMED = 0x01;
constexpr size_t  BEACON_MAX_SLOTS = 64;     // boat-node kBeaconMaxAssignments
constexpr size_t  BEACON_HEADER_SIZE = 12;   // version .. assign_count
constexpr size_t  BEACON_ENTRY_SIZE = 3;     // node_id u16 + slot u8
constexpr size_t  BEACON_CRC_SIZE = 2;
constexpr size_t  BEACON_MIN_SIZE = BEACON_HEADER_SIZE + BEACON_CRC_SIZE;  // 14

struct SlotAssignment {
  uint16_t nodeId;
  uint8_t  slot;
};

struct Beacon {
  uint8_t  version;
  uint64_t frameEpochMs;
  uint8_t  slotCount;
  uint8_t  flags;       // bit0 armed
  uint8_t  assignCount;
  SlotAssignment assignments[BEACON_MAX_SLOTS];
};

// On-wire size for a beacon carrying `assignCount` entries: 14 + 3*count.
inline size_t beaconEncodedSize(uint8_t assignCount) {
  return BEACON_HEADER_SIZE + BEACON_ENTRY_SIZE * assignCount + BEACON_CRC_SIZE;
}

// Encode (+CRC). Returns encoded length, or 0 on overflow / too many entries.
size_t encodeBeacon(const Beacon& in, uint8_t* out, size_t cap);

// Decode + verify. Returns true only if length == 14 + 3*assign_count, assign_count <= 64,
// and the CRC matches.
bool decodeBeacon(const uint8_t* buf, size_t len, Beacon& out);

inline bool beaconArmed(const Beacon& b) { return (b.flags & BEACON_FLAG_ARMED) != 0; }

// Find this node's assigned slot in the table; returns true and sets outSlot if present.
bool beaconSlotForNode(const Beacon& b, uint16_t nodeId, uint8_t& outSlot);

}  // namespace srt
