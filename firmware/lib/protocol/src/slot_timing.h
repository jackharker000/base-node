// TDMA slot timing — pure arithmetic, derived from time-on-air, never hardcoded.
// slot_duration = toa + 2*guard ; frame = slot_count * slot_duration.
// Matches contracts/PACKET_FORMAT.md section 4.
#pragma once
#include <cstdint>

namespace srt {

struct SlotTiming {
  uint16_t toaMs;
  uint16_t guardMs;
  uint8_t  slotCount;
};

inline uint32_t slotDurationMs(uint16_t toaMs, uint16_t guardMs) {
  return static_cast<uint32_t>(toaMs) + 2u * static_cast<uint32_t>(guardMs);
}

inline uint32_t slotDurationMs(const SlotTiming& t) { return slotDurationMs(t.toaMs, t.guardMs); }

inline uint32_t frameDurationMs(const SlotTiming& t) {
  return static_cast<uint32_t>(t.slotCount) * slotDurationMs(t);
}

inline uint64_t slotStartMs(uint64_t frameEpochMs, const SlotTiming& t, uint8_t slot) {
  return frameEpochMs + static_cast<uint64_t>(slot) * slotDurationMs(t);
}

// The epoch of the frame currently containing nowMs, given a fixed anchor epoch and
// frame cadence. Frames repeat every frameDuration starting from the anchor.
uint64_t currentFrameEpochMs(uint64_t anchorEpochMs, const SlotTiming& t, uint64_t nowMs);

// The epoch of the next frame to start at/after nowMs (i.e. the next beacon's frame).
uint64_t nextFrameEpochMs(uint64_t anchorEpochMs, const SlotTiming& t, uint64_t nowMs);

// Which slot index (0..slotCount-1) nowMs falls in, relative to frameEpochMs.
// Returns -1 if before the frame or past the last slot.
int currentSlotIndex(uint64_t frameEpochMs, const SlotTiming& t, uint64_t nowMs);

}  // namespace srt
