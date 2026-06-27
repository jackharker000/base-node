// Build-time defaults for the base ESP32. Runtime values (epoch, armed, slot map,
// timing) are delivered by the Pi over serial; these are only the cold-start defaults.
#pragma once
#include <cstdint>

#ifndef SRT_FW_VERSION_MAJOR
#define SRT_FW_VERSION_MAJOR 0
#endif
#ifndef SRT_FW_VERSION_MINOR
#define SRT_FW_VERSION_MINOR 1
#endif
#ifndef SRT_FW_VERSION_PATCH
#define SRT_FW_VERSION_PATCH 0
#endif

namespace srt {
namespace cfg {

// LoRa PHY (must match contracts/PACKET_FORMAT.md section 1 and the boat-node fleet).
constexpr float   LORA_FREQ_MHZ   = 923.2f;   // AS923-NZ default
constexpr float   LORA_BW_KHZ     = 125.0f;
constexpr uint8_t LORA_SF         = 7;
constexpr uint8_t LORA_CR         = 5;        // 4/5
constexpr uint8_t LORA_SYNC_WORD  = 0x12;
constexpr uint8_t LORA_PREAMBLE   = 8;
constexpr float   LORA_TCXO_V     = 1.8f;     // SX1262 TCXO reference voltage

// TDMA defaults (slot length is DERIVED from these, never hardcoded).
constexpr uint16_t DEFAULT_TOA_MS    = 57;
constexpr uint16_t DEFAULT_GUARD_MS  = 20;
constexpr uint8_t  DEFAULT_SLOT_COUNT = 50;

// Serial link to the Pi.
constexpr uint32_t SERIAL_BAUD = 115200;

// Health frame cadence.
constexpr uint32_t HEALTH_INTERVAL_MS = 2000;

constexpr uint32_t FW_VERSION =
    (static_cast<uint32_t>(SRT_FW_VERSION_MAJOR) << 16) |
    (static_cast<uint32_t>(SRT_FW_VERSION_MINOR) << 8) |
    static_cast<uint32_t>(SRT_FW_VERSION_PATCH);

}  // namespace cfg
}  // namespace srt
