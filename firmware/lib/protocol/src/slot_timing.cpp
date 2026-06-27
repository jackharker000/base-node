#include "slot_timing.h"

namespace srt {

uint64_t currentFrameEpochMs(uint64_t anchorEpochMs, const SlotTiming& t, uint64_t nowMs) {
  const uint32_t fd = frameDurationMs(t);
  if (fd == 0 || nowMs <= anchorEpochMs) return anchorEpochMs;
  const uint64_t elapsed = nowMs - anchorEpochMs;
  const uint64_t frames = elapsed / fd;
  return anchorEpochMs + frames * fd;
}

uint64_t nextFrameEpochMs(uint64_t anchorEpochMs, const SlotTiming& t, uint64_t nowMs) {
  const uint32_t fd = frameDurationMs(t);
  if (fd == 0) return anchorEpochMs;
  return currentFrameEpochMs(anchorEpochMs, t, nowMs) + fd;
}

int currentSlotIndex(uint64_t frameEpochMs, const SlotTiming& t, uint64_t nowMs) {
  const uint32_t sd = slotDurationMs(t);
  if (sd == 0 || nowMs < frameEpochMs) return -1;
  const uint64_t off = nowMs - frameEpochMs;
  const uint64_t idx = off / sd;
  if (idx >= t.slotCount) return -1;
  return static_cast<int>(idx);
}

}  // namespace srt
