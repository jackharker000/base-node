#include "serial.h"

#include "bytes.h"
#include "crc16.h"

namespace srt {

size_t encodeFrame(uint8_t type, const uint8_t* payload, size_t len, uint8_t* out, size_t cap) {
  if (len > SERIAL_MAX_PAYLOAD) return 0;
  const size_t total = len + SERIAL_OVERHEAD;
  if (cap < total) return 0;

  out[0] = SERIAL_MAGIC;
  out[1] = type;
  putU16(out + 2, static_cast<uint16_t>(len));
  for (size_t i = 0; i < len; ++i) out[4 + i] = payload[i];

  // CRC covers TYPE, LEN(2), PAYLOAD — i.e. everything between MAGIC and the CRC.
  const uint16_t crc = crc16Ccitt(out + 1, len + 3);
  putU16(out + 4 + len, crc);
  return total;
}

size_t encodeUplinkFrame(const Uplink& u, const UplinkMeta& m, uint8_t* out, size_t cap) {
  uint8_t p[SERIAL_UPLINK_PAYLOAD_SIZE];
  p[0] = u.version;
  putU16(p + 1, u.nodeId);
  putU16(p + 3, u.sequence);
  putI32(p + 5, u.latitudeE7);
  putI32(p + 9, u.longitudeE7);
  putU16(p + 13, u.speedCms);
  putU16(p + 15, u.courseCdeg);
  putU16(p + 17, u.batteryMv);
  putU32(p + 19, u.gpsTime);
  putU16(p + 23, u.subsecMs);
  p[25] = u.flags;
  putI16(p + 26, m.rssiDbm);
  putI16(p + 28, m.snrCdb);
  putU64(p + 30, m.rxTimeMs);
  return encodeFrame(ST_UPLINK, p, sizeof(p), out, cap);
}

bool parseUplinkPayload(const uint8_t* payload, size_t len, Uplink& u, UplinkMeta& m) {
  if (len != SERIAL_UPLINK_PAYLOAD_SIZE) return false;
  u.version     = payload[0];
  u.nodeId      = getU16(payload + 1);
  u.sequence    = getU16(payload + 3);
  u.latitudeE7  = getI32(payload + 5);
  u.longitudeE7 = getI32(payload + 9);
  u.speedCms    = getU16(payload + 13);
  u.courseCdeg  = getU16(payload + 15);
  u.batteryMv   = getU16(payload + 17);
  u.gpsTime     = getU32(payload + 19);
  u.subsecMs    = getU16(payload + 23);
  u.flags       = payload[25];
  m.rssiDbm     = getI16(payload + 26);
  m.snrCdb      = getI16(payload + 28);
  m.rxTimeMs    = getU64(payload + 30);
  return true;
}

size_t encodeHealthFrame(const Health& h, uint8_t* out, size_t cap) {
  uint8_t p[SERIAL_HEALTH_PAYLOAD_SIZE];
  putU32(p + 0, h.fwVersion);
  putU32(p + 4, h.uptimeS);
  putU32(p + 8, h.packetsRxTotal);
  putU32(p + 12, h.crcErrorsTotal);
  putU16(p + 16, h.ppsCHz);
  p[18] = h.gpsFix;
  p[19] = h.ppsLocked;
  p[20] = h.sats;
  p[21] = h.slotCount;
  p[22] = h.armed;
  p[23] = 0;  // reserved
  putU64(p + 24, h.frameEpochMs);
  putU64(p + 32, h.lastBeaconMs);
  return encodeFrame(ST_HEALTH, p, sizeof(p), out, cap);
}

size_t encodeAckFrame(uint8_t refType, uint8_t code, uint8_t* out, size_t cap) {
  const uint8_t p[2] = {refType, code};
  return encodeFrame(ST_ACK, p, sizeof(p), out, cap);
}

bool parseSetArmed(const uint8_t* payload, size_t len, uint8_t& armed) {
  if (len != 1) return false;
  armed = payload[0] ? 1 : 0;
  return true;
}

bool parseSetEpoch(const uint8_t* payload, size_t len, uint64_t& epochMs) {
  if (len != 8) return false;
  epochMs = getU64(payload);
  return true;
}

bool parseSetTiming(const uint8_t* payload, size_t len, TimingCfg& cfg) {
  if (len != 5) return false;
  cfg.slotCount = payload[0];
  cfg.toaMs = getU16(payload + 1);
  cfg.guardMs = getU16(payload + 3);
  return true;
}

bool parseSetSlotMap(const uint8_t* payload, size_t len, SlotAssignment* out, size_t cap,
                     uint8_t& count) {
  if (len < 1) return false;
  const uint8_t n = payload[0];
  if (len != static_cast<size_t>(1) + static_cast<size_t>(n) * 3) return false;
  if (n > cap) return false;
  size_t off = 1;
  for (uint8_t i = 0; i < n; ++i) {
    out[i].nodeId = getU16(payload + off);
    out[i].slot = payload[off + 2];
    off += 3;
  }
  count = n;
  return true;
}

// --- FrameParser ------------------------------------------------------------

void FrameParser::reset() {
  st_ = WAIT_MAGIC;
  idx_ = 0;
  len_ = 0;
}

bool FrameParser::pushByte(uint8_t b) {
  switch (st_) {
    case WAIT_MAGIC:
      if (b == SERIAL_MAGIC) st_ = IN_TYPE;
      return false;

    case IN_TYPE:
      type_ = b;
      st_ = IN_LEN_LO;
      return false;

    case IN_LEN_LO:
      declaredLen_ = b;
      st_ = IN_LEN_HI;
      return false;

    case IN_LEN_HI:
      declaredLen_ |= static_cast<uint16_t>(b) << 8;
      if (declaredLen_ > SERIAL_MAX_PAYLOAD) {
        // Impossible length -> treat as corruption; resync.
        ++crcErrors_;
        st_ = (b == SERIAL_MAGIC) ? IN_TYPE : WAIT_MAGIC;
        return false;
      }
      idx_ = 0;
      st_ = (declaredLen_ == 0) ? IN_CRC_LO : IN_PAYLOAD;
      return false;

    case IN_PAYLOAD:
      payload_[idx_++] = b;
      if (idx_ >= declaredLen_) st_ = IN_CRC_LO;
      return false;

    case IN_CRC_LO:
      crcRx_ = b;
      st_ = IN_CRC_HI;
      return false;

    case IN_CRC_HI: {
      crcRx_ |= static_cast<uint16_t>(b) << 8;
      st_ = WAIT_MAGIC;
      const uint8_t hdr[3] = {type_, static_cast<uint8_t>(declaredLen_ & 0xFF),
                              static_cast<uint8_t>((declaredLen_ >> 8) & 0xFF)};
      uint16_t c = crc16CcittUpdate(0xFFFF, hdr, 3);
      c = crc16CcittUpdate(c, payload_, declaredLen_);
      if (c == crcRx_) {
        len_ = declaredLen_;
        return true;
      }
      ++crcErrors_;
      return false;
    }
  }
  return false;
}

}  // namespace srt
