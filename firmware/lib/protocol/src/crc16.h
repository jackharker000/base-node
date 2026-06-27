// CRC-16/CCITT-FALSE — the single CRC used across the whole system.
// poly 0x1021, init 0xFFFF, no reflection, xorout 0x0000. check("123456789") == 0x29B1.
// Matches contracts/PACKET_FORMAT.md section 2.
#pragma once
#include <cstdint>
#include <cstddef>

namespace srt {

// Incremental update so framing code can CRC a header then a payload without a temp buffer.
uint16_t crc16CcittUpdate(uint16_t crc, const uint8_t* data, size_t len);

inline uint16_t crc16Ccitt(const uint8_t* data, size_t len) {
  return crc16CcittUpdate(0xFFFF, data, len);
}

}  // namespace srt
