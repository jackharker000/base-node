// USB serial protocol (ESP32 <-> Pi): length-prefixed binary frames.
// Frame: [MAGIC 0xA5][TYPE u8][LEN u16 LE][PAYLOAD][CRC16 u16 LE over TYPE..PAYLOAD].
// Matches contracts/SERIAL_PROTOCOL.md.
#pragma once
#include <cstdint>
#include <cstddef>

#include "beacon.h"   // SlotAssignment
#include "uplink.h"   // Uplink

namespace srt {

constexpr uint8_t SERIAL_MAGIC = 0xA5;
constexpr size_t  SERIAL_OVERHEAD = 6;          // magic + type + len(2) + crc(2)
constexpr size_t  SERIAL_MAX_PAYLOAD = 2048;    // sanity cap; larger LEN is treated as corruption

// Frame types (see contracts/SERIAL_PROTOCOL.md section 3).
enum SerialType : uint8_t {
  ST_UPLINK      = 0x01,
  ST_HEALTH      = 0x02,
  ST_LOG         = 0x03,
  ST_ACK         = 0x05,
  ST_NODE_STATS  = 0x06,
  ST_SET_ARMED   = 0x81,
  ST_SET_EPOCH   = 0x82,
  ST_SET_SLOTMAP = 0x83,
  ST_SET_TIMING  = 0x84,
  ST_PING        = 0x85,
};

constexpr size_t SERIAL_UPLINK_PAYLOAD_SIZE = 38;
constexpr size_t SERIAL_HEALTH_PAYLOAD_SIZE = 40;

// Radio metadata the base attaches to a received uplink.
struct UplinkMeta {
  int16_t  rssiDbm;
  int16_t  snrCdb;     // SNR in centi-dB (dB * 100)
  uint64_t rxTimeMs;
};

struct Health {
  uint32_t fwVersion;
  uint32_t uptimeS;
  uint32_t packetsRxTotal;
  uint32_t crcErrorsTotal;
  uint16_t ppsCHz;     // packets/sec * 100
  uint8_t  gpsFix;
  uint8_t  ppsLocked;
  uint8_t  sats;
  uint8_t  slotCount;
  uint8_t  armed;
  uint64_t frameEpochMs;
  uint64_t lastBeaconMs;
};

struct TimingCfg {
  uint8_t  slotCount;
  uint16_t toaMs;
  uint16_t guardMs;
};

// --- Generic framing --------------------------------------------------------

// Wrap (type,payload) into a full frame in out. Returns total frame length, or 0 if
// cap is too small or len exceeds SERIAL_MAX_PAYLOAD.
size_t encodeFrame(uint8_t type, const uint8_t* payload, size_t len, uint8_t* out, size_t cap);

// --- Typed encoders (ESP32 -> Pi) ------------------------------------------

size_t encodeUplinkFrame(const Uplink& u, const UplinkMeta& m, uint8_t* out, size_t cap);
size_t encodeHealthFrame(const Health& h, uint8_t* out, size_t cap);
size_t encodeAckFrame(uint8_t refType, uint8_t code, uint8_t* out, size_t cap);

// --- Typed payload parsers (Pi -> ESP32 control) ---------------------------
// These take the PAYLOAD (not the whole frame) as delivered by FrameParser.

bool parseSetArmed(const uint8_t* payload, size_t len, uint8_t& armed);
bool parseSetEpoch(const uint8_t* payload, size_t len, uint64_t& epochMs);
bool parseSetTiming(const uint8_t* payload, size_t len, TimingCfg& cfg);
// Fills out[0..count-1]; cap is the capacity of out. Returns false on malformed payload
// or if the entry count exceeds cap.
bool parseSetSlotMap(const uint8_t* payload, size_t len, SlotAssignment* out, size_t cap,
                     uint8_t& count);

// Also parse an UPLINK frame payload back into fields+meta (used by the gateway side and
// by parity tests).
bool parseUplinkPayload(const uint8_t* payload, size_t len, Uplink& u, UplinkMeta& m);

// --- Incremental de-framer (byte-wise state machine) ------------------------
//
// Feed received bytes one at a time. pushByte() returns true exactly when a complete,
// CRC-valid frame is available; read it via type()/payload()/length(). Tolerates
// partial reads, arbitrary garbage between frames, and resyncs on the MAGIC sentinel.
class FrameParser {
 public:
  bool pushByte(uint8_t b);

  uint8_t        type() const { return type_; }
  const uint8_t* payload() const { return payload_; }
  size_t         length() const { return len_; }
  uint32_t       crcErrors() const { return crcErrors_; }

  void reset();

 private:
  enum State { WAIT_MAGIC, IN_TYPE, IN_LEN_LO, IN_LEN_HI, IN_PAYLOAD, IN_CRC_LO, IN_CRC_HI };
  State    st_ = WAIT_MAGIC;
  uint8_t  type_ = 0;
  uint16_t declaredLen_ = 0;
  size_t   idx_ = 0;
  uint8_t  payload_[SERIAL_MAX_PAYLOAD];
  size_t   len_ = 0;
  uint16_t crcRx_ = 0;
  uint32_t crcErrors_ = 0;
};

}  // namespace srt
