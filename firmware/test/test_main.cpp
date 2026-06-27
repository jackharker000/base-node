// Native (host) unit tests for the base-node firmware protocol/timing logic.
// Driven by the SHARED contract vectors in firmware/test/contract_vectors.h, which is
// generated from contracts/vectors/ — the same vectors the gateway tests use. A contract
// change that breaks this side fails CI.
#include <unity.h>

#include <cstdint>
#include <cstring>

#include "beacon.h"
#include "contract_vectors.h"
#include "crc16.h"
#include "serial.h"
#include "slot_timing.h"
#include "uplink.h"

using namespace srt;

void setUp() {}
void tearDown() {}

// ---------------------------------------------------------------------------
// CRC
// ---------------------------------------------------------------------------
static void test_crc_check_vector() {
  const char* s = "123456789";
  TEST_ASSERT_EQUAL_HEX16(0x29B1, crc16Ccitt(reinterpret_cast<const uint8_t*>(s), 9));
  TEST_ASSERT_EQUAL_HEX16(CV_CRC_CHECK, crc16Ccitt(reinterpret_cast<const uint8_t*>(s), 9));
}

static void test_crc_over_uplink_body() {
  // CRC over the 26-byte uplink body must equal the committed CRC.
  TEST_ASSERT_EQUAL_HEX16(CV_UPLINK_CRC, crc16Ccitt(CV_UPLINK_BYTES, 26));
}

// ---------------------------------------------------------------------------
// Uplink decode/encode
// ---------------------------------------------------------------------------
static void test_uplink_decode_vector() {
  Uplink u;
  TEST_ASSERT_TRUE(decodeUplink(CV_UPLINK_BYTES, CV_UPLINK_LEN, u));
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_VERSION, u.version);
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_NODE_ID, u.nodeId);
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_SEQUENCE, u.sequence);
  TEST_ASSERT_EQUAL_INT32(CV_UPLINK_LATITUDE_E7, u.latitudeE7);
  TEST_ASSERT_EQUAL_INT32(CV_UPLINK_LONGITUDE_E7, u.longitudeE7);
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_SPEED_CMS, u.speedCms);
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_COURSE_CDEG, u.courseCdeg);
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_BATTERY_MV, u.batteryMv);
  TEST_ASSERT_EQUAL_INT32(CV_UPLINK_GPS_TIME, (int32_t)u.gpsTime);
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_SUBSEC_MS, u.subsecMs);
  TEST_ASSERT_EQUAL_INT(CV_UPLINK_FLAGS, u.flags);
  TEST_ASSERT_TRUE(uplinkFixValid(u));
}

static void test_uplink_encode_matches_vector() {
  Uplink u;
  u.version = CV_UPLINK_VERSION;
  u.nodeId = CV_UPLINK_NODE_ID;
  u.sequence = CV_UPLINK_SEQUENCE;
  u.latitudeE7 = CV_UPLINK_LATITUDE_E7;
  u.longitudeE7 = CV_UPLINK_LONGITUDE_E7;
  u.speedCms = CV_UPLINK_SPEED_CMS;
  u.courseCdeg = CV_UPLINK_COURSE_CDEG;
  u.batteryMv = CV_UPLINK_BATTERY_MV;
  u.gpsTime = CV_UPLINK_GPS_TIME;
  u.subsecMs = CV_UPLINK_SUBSEC_MS;
  u.flags = CV_UPLINK_FLAGS;

  uint8_t out[64];
  const size_t n = encodeUplink(u, out, sizeof(out));
  TEST_ASSERT_EQUAL_UINT(CV_UPLINK_LEN, n);
  TEST_ASSERT_EQUAL_UINT8_ARRAY(CV_UPLINK_BYTES, out, CV_UPLINK_LEN);
}

static void test_uplink_rejects_bad_crc() {
  uint8_t corrupt[CV_UPLINK_LEN];
  memcpy(corrupt, CV_UPLINK_BYTES, CV_UPLINK_LEN);
  corrupt[10] ^= 0x01;  // flip one payload bit
  Uplink u;
  TEST_ASSERT_FALSE(decodeUplink(corrupt, CV_UPLINK_LEN, u));
}

static void test_uplink_rejects_wrong_length() {
  Uplink u;
  TEST_ASSERT_FALSE(decodeUplink(CV_UPLINK_BYTES, CV_UPLINK_LEN - 1, u));
  TEST_ASSERT_FALSE(decodeUplink(CV_UPLINK_BYTES, CV_UPLINK_LEN + 1, u));
}

// ---------------------------------------------------------------------------
// Beacon encode/decode (a boat decoder must accept what we encode)
// ---------------------------------------------------------------------------
static void buildBeaconFromVector(Beacon& b) {
  b.version = CV_BEACON_VERSION;
  b.frameEpochMs = (uint64_t)CV_BEACON_FRAME_EPOCH_MS;
  b.slotCount = CV_BEACON_SLOT_COUNT;
  b.flags = CV_BEACON_FLAGS;
  b.assignCount = (uint8_t)CV_BEACON_SLOT_MAP_COUNT;
  for (size_t i = 0; i < CV_BEACON_SLOT_MAP_COUNT; ++i) {
    b.assignments[i].nodeId = CV_BEACON_SLOT_MAP_NODE_IDS[i];
    b.assignments[i].slot = CV_BEACON_SLOT_MAP_SLOTS[i];
  }
}

static void test_beacon_encode_matches_vector() {
  Beacon b{};
  buildBeaconFromVector(b);
  uint8_t out[256];
  const size_t n = encodeBeacon(b, out, sizeof(out));
  TEST_ASSERT_EQUAL_UINT(CV_BEACON_LEN, n);
  TEST_ASSERT_EQUAL_UINT8_ARRAY(CV_BEACON_BYTES, out, CV_BEACON_LEN);
}

static void test_beacon_decode_roundtrip() {
  Beacon d{};
  TEST_ASSERT_TRUE(decodeBeacon(CV_BEACON_BYTES, CV_BEACON_LEN, d));
  TEST_ASSERT_EQUAL_INT(CV_BEACON_VERSION, d.version);
  TEST_ASSERT_TRUE(beaconArmed(d));
  TEST_ASSERT_EQUAL_INT(CV_BEACON_SLOT_COUNT, d.slotCount);
  TEST_ASSERT_TRUE(d.frameEpochMs == (uint64_t)CV_BEACON_FRAME_EPOCH_MS);
  TEST_ASSERT_EQUAL_INT(CV_BEACON_SLOT_MAP_COUNT, d.assignCount);
  for (size_t i = 0; i < CV_BEACON_SLOT_MAP_COUNT; ++i) {
    TEST_ASSERT_EQUAL_INT(CV_BEACON_SLOT_MAP_NODE_IDS[i], d.assignments[i].nodeId);
    TEST_ASSERT_EQUAL_INT(CV_BEACON_SLOT_MAP_SLOTS[i], d.assignments[i].slot);
  }
  // A boat decoder must find a node's slot in the authoritative table.
  uint8_t slot = 255;
  TEST_ASSERT_TRUE(beaconSlotForNode(d, (uint16_t)CV_BEACON_SLOT_MAP_NODE_IDS[1], slot));
  TEST_ASSERT_EQUAL_INT(CV_BEACON_SLOT_MAP_SLOTS[1], slot);
  // A node absent from the table has no slot.
  TEST_ASSERT_FALSE(beaconSlotForNode(d, 1234, slot));
}

static void test_beacon_rejects_bad_crc() {
  uint8_t corrupt[CV_BEACON_LEN];
  memcpy(corrupt, CV_BEACON_BYTES, CV_BEACON_LEN);
  corrupt[8] ^= 0x80;  // flip a bit in frame_epoch_ms
  Beacon d{};
  TEST_ASSERT_FALSE(decodeBeacon(corrupt, CV_BEACON_LEN, d));
}

static void test_beacon_empty_slotmap_roundtrip() {
  Beacon b{};
  b.version = BEACON_VERSION;
  b.frameEpochMs = 1751000000000ULL;
  b.slotCount = 50;
  b.flags = 0;  // disarmed
  b.assignCount = 0;
  uint8_t out[64];
  const size_t n = encodeBeacon(b, out, sizeof(out));
  TEST_ASSERT_EQUAL_UINT(BEACON_MIN_SIZE, n);  // 14 = 12 header + 0 entries + 2 crc
  Beacon d{};
  TEST_ASSERT_TRUE(decodeBeacon(out, n, d));
  TEST_ASSERT_EQUAL_INT(0, d.assignCount);
  TEST_ASSERT_FALSE(beaconArmed(d));
}

// ---------------------------------------------------------------------------
// Serial framing + de-framer
// ---------------------------------------------------------------------------
static void test_serial_uplink_frame_matches_vector() {
  Uplink u;
  u.version = CV_SERIAL_UPLINK_VERSION;
  u.nodeId = CV_SERIAL_UPLINK_NODE_ID;
  u.sequence = CV_SERIAL_UPLINK_SEQUENCE;
  u.latitudeE7 = CV_SERIAL_UPLINK_LATITUDE_E7;
  u.longitudeE7 = CV_SERIAL_UPLINK_LONGITUDE_E7;
  u.speedCms = CV_SERIAL_UPLINK_SPEED_CMS;
  u.courseCdeg = CV_SERIAL_UPLINK_COURSE_CDEG;
  u.batteryMv = CV_SERIAL_UPLINK_BATTERY_MV;
  u.gpsTime = CV_SERIAL_UPLINK_GPS_TIME;
  u.subsecMs = CV_SERIAL_UPLINK_SUBSEC_MS;
  u.flags = CV_SERIAL_UPLINK_FLAGS;
  UplinkMeta m;
  m.rssiDbm = (int16_t)CV_SERIAL_UPLINK_RSSI_DBM;
  m.snrCdb = (int16_t)CV_SERIAL_UPLINK_SNR_CDB;
  m.rxTimeMs = (uint64_t)CV_SERIAL_UPLINK_RX_TIME_MS;

  uint8_t out[64];
  const size_t n = encodeUplinkFrame(u, m, out, sizeof(out));
  TEST_ASSERT_EQUAL_UINT(CV_SERIAL_UPLINK_LEN, n);
  TEST_ASSERT_EQUAL_UINT8_ARRAY(CV_SERIAL_UPLINK_BYTES, out, CV_SERIAL_UPLINK_LEN);
}

// Feed a buffer to the parser; return true and capture the LAST frame produced.
static bool feedParser(FrameParser& p, const uint8_t* data, size_t len, uint8_t& outType,
                       uint8_t* outPayload, size_t& outLen) {
  bool got = false;
  for (size_t i = 0; i < len; ++i) {
    if (p.pushByte(data[i])) {
      got = true;
      outType = p.type();
      outLen = p.length();
      memcpy(outPayload, p.payload(), p.length());
    }
  }
  return got;
}

static void test_serial_parser_decodes_uplink_frame() {
  FrameParser p;
  uint8_t type = 0;
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  size_t len = 0;
  TEST_ASSERT_TRUE(
      feedParser(p, CV_SERIAL_UPLINK_BYTES, CV_SERIAL_UPLINK_LEN, type, payload, len));
  TEST_ASSERT_EQUAL_HEX8(ST_UPLINK, type);
  TEST_ASSERT_EQUAL_UINT(38, len);

  Uplink u;
  UplinkMeta m;
  TEST_ASSERT_TRUE(parseUplinkPayload(payload, len, u, m));
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_UPLINK_NODE_ID, u.nodeId);
  TEST_ASSERT_EQUAL_INT32(CV_SERIAL_UPLINK_LONGITUDE_E7, u.longitudeE7);
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_UPLINK_RSSI_DBM, m.rssiDbm);
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_UPLINK_SNR_CDB, m.snrCdb);
  TEST_ASSERT_TRUE(m.rxTimeMs == (uint64_t)CV_SERIAL_UPLINK_RX_TIME_MS);
  TEST_ASSERT_EQUAL_UINT32(0, p.crcErrors());
}

static void test_serial_parser_resyncs_after_garbage() {
  FrameParser p;
  uint8_t type = 0;
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  size_t len = 0;

  // Garbage: a false magic with an impossible length, then random bytes.
  const uint8_t junk[] = {0x00, 0x11, 0xA5, 0xFF, 0xFF, 0xFF, 0x22, 0x33, 0x44};
  uint8_t t2;
  size_t l2;
  uint8_t p2[8];
  TEST_ASSERT_FALSE(feedParser(p, junk, sizeof(junk), t2, p2, l2));

  // A real frame after the garbage must still parse.
  TEST_ASSERT_TRUE(
      feedParser(p, CV_SERIAL_UPLINK_BYTES, CV_SERIAL_UPLINK_LEN, type, payload, len));
  TEST_ASSERT_EQUAL_HEX8(ST_UPLINK, type);
  TEST_ASSERT_EQUAL_UINT(38, len);
}

static void test_serial_parser_counts_bad_crc() {
  FrameParser p;
  uint8_t corrupt[CV_SERIAL_UPLINK_LEN];
  memcpy(corrupt, CV_SERIAL_UPLINK_BYTES, CV_SERIAL_UPLINK_LEN);
  corrupt[CV_SERIAL_UPLINK_LEN - 1] ^= 0xFF;  // wreck the CRC high byte
  uint8_t type;
  size_t len;
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  TEST_ASSERT_FALSE(feedParser(p, corrupt, CV_SERIAL_UPLINK_LEN, type, payload, len));
  TEST_ASSERT_EQUAL_UINT32(1, p.crcErrors());
}

// ---------------------------------------------------------------------------
// Control frame parsing (Pi -> ESP32)
// ---------------------------------------------------------------------------
static void parseControlVector(const uint8_t* frame, size_t flen, uint8_t expectType,
                               uint8_t* outPayload, size_t& outLen) {
  FrameParser p;
  uint8_t type = 0;
  TEST_ASSERT_TRUE(feedParser(p, frame, flen, type, outPayload, outLen));
  TEST_ASSERT_EQUAL_HEX8(expectType, type);
}

static void test_parse_set_armed() {
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  size_t len;
  parseControlVector(CV_SERIAL_SET_ARMED_BYTES, CV_SERIAL_SET_ARMED_LEN, ST_SET_ARMED, payload,
                     len);
  uint8_t armed = 0xFF;
  TEST_ASSERT_TRUE(parseSetArmed(payload, len, armed));
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_SET_ARMED_ARMED, armed);
}

static void test_parse_set_epoch() {
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  size_t len;
  parseControlVector(CV_SERIAL_SET_EPOCH_BYTES, CV_SERIAL_SET_EPOCH_LEN, ST_SET_EPOCH, payload,
                     len);
  uint64_t epoch = 0;
  TEST_ASSERT_TRUE(parseSetEpoch(payload, len, epoch));
  TEST_ASSERT_TRUE(epoch == (uint64_t)CV_SERIAL_SET_EPOCH_FRAME_EPOCH_MS);
}

static void test_parse_set_timing() {
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  size_t len;
  parseControlVector(CV_SERIAL_SET_TIMING_BYTES, CV_SERIAL_SET_TIMING_LEN, ST_SET_TIMING,
                     payload, len);
  TimingCfg cfg;
  TEST_ASSERT_TRUE(parseSetTiming(payload, len, cfg));
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_SET_TIMING_SLOT_COUNT, cfg.slotCount);
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_SET_TIMING_TOA_MS, cfg.toaMs);
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_SET_TIMING_GUARD_MS, cfg.guardMs);
}

static void test_parse_set_slotmap() {
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  size_t len;
  parseControlVector(CV_SERIAL_SET_SLOTMAP_BYTES, CV_SERIAL_SET_SLOTMAP_LEN, ST_SET_SLOTMAP,
                     payload, len);
  SlotAssignment entries[BEACON_MAX_SLOTS];
  uint8_t count = 0;
  TEST_ASSERT_TRUE(parseSetSlotMap(payload, len, entries, BEACON_MAX_SLOTS, count));
  TEST_ASSERT_EQUAL_INT(CV_SERIAL_SET_SLOTMAP_SLOT_MAP_COUNT, count);
  for (size_t i = 0; i < CV_SERIAL_SET_SLOTMAP_SLOT_MAP_COUNT; ++i) {
    TEST_ASSERT_EQUAL_INT(CV_SERIAL_SET_SLOTMAP_SLOT_MAP_NODE_IDS[i], entries[i].nodeId);
    TEST_ASSERT_EQUAL_INT(CV_SERIAL_SET_SLOTMAP_SLOT_MAP_SLOTS[i], entries[i].slot);
  }
}

// The SET_SLOTMAP serial entry layout must match the beacon slot-map entry layout, so a
// slot map handed down by the Pi folds straight into the beacon. Verify byte identity.
static void test_slotmap_folds_into_beacon() {
  uint8_t payload[SERIAL_MAX_PAYLOAD];
  size_t len;
  parseControlVector(CV_SERIAL_SET_SLOTMAP_BYTES, CV_SERIAL_SET_SLOTMAP_LEN, ST_SET_SLOTMAP,
                     payload, len);
  SlotAssignment entries[BEACON_MAX_SLOTS];
  uint8_t count = 0;
  TEST_ASSERT_TRUE(parseSetSlotMap(payload, len, entries, BEACON_MAX_SLOTS, count));

  Beacon b{};
  buildBeaconFromVector(b);  // same 3 entries as the slot-map vector
  for (uint8_t i = 0; i < count; ++i) {
    TEST_ASSERT_EQUAL_INT(b.assignments[i].nodeId, entries[i].nodeId);
    TEST_ASSERT_EQUAL_INT(b.assignments[i].slot, entries[i].slot);
  }
}

// ---------------------------------------------------------------------------
// Slot timing
// ---------------------------------------------------------------------------
static void test_slot_timing_derivation() {
  SlotTiming t{57, 20, 50};
  TEST_ASSERT_EQUAL_UINT32(97, slotDurationMs(t));     // 57 + 2*20
  TEST_ASSERT_EQUAL_UINT32(4850, frameDurationMs(t));  // 50 * 97
}

static void test_slot_index_within_frame() {
  SlotTiming t{57, 20, 50};
  const uint64_t epoch = 1700000000000ULL;
  TEST_ASSERT_EQUAL_INT(0, currentSlotIndex(epoch, t, epoch));
  TEST_ASSERT_EQUAL_INT(0, currentSlotIndex(epoch, t, epoch + 96));
  TEST_ASSERT_EQUAL_INT(1, currentSlotIndex(epoch, t, epoch + 97));
  TEST_ASSERT_EQUAL_INT(49, currentSlotIndex(epoch, t, epoch + 49ULL * 97));
  TEST_ASSERT_EQUAL_INT(-1, currentSlotIndex(epoch, t, epoch + 4850));  // past last slot
  TEST_ASSERT_EQUAL_INT(-1, currentSlotIndex(epoch, t, epoch - 1));     // before frame
}

static void test_frame_epoch_progression() {
  SlotTiming t{57, 20, 50};
  const uint64_t anchor = 1700000000000ULL;
  TEST_ASSERT_TRUE(currentFrameEpochMs(anchor, t, anchor + 10) == anchor);
  TEST_ASSERT_TRUE(currentFrameEpochMs(anchor, t, anchor + 4850 + 5) == anchor + 4850);
  TEST_ASSERT_TRUE(nextFrameEpochMs(anchor, t, anchor + 10) == anchor + 4850);
  // slot start of slot 2 in the first frame
  TEST_ASSERT_TRUE(slotStartMs(anchor, t, 2) == anchor + 2ULL * 97);
}

// ---------------------------------------------------------------------------
int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_crc_check_vector);
  RUN_TEST(test_crc_over_uplink_body);
  RUN_TEST(test_uplink_decode_vector);
  RUN_TEST(test_uplink_encode_matches_vector);
  RUN_TEST(test_uplink_rejects_bad_crc);
  RUN_TEST(test_uplink_rejects_wrong_length);
  RUN_TEST(test_beacon_encode_matches_vector);
  RUN_TEST(test_beacon_decode_roundtrip);
  RUN_TEST(test_beacon_rejects_bad_crc);
  RUN_TEST(test_beacon_empty_slotmap_roundtrip);
  RUN_TEST(test_serial_uplink_frame_matches_vector);
  RUN_TEST(test_serial_parser_decodes_uplink_frame);
  RUN_TEST(test_serial_parser_resyncs_after_garbage);
  RUN_TEST(test_serial_parser_counts_bad_crc);
  RUN_TEST(test_parse_set_armed);
  RUN_TEST(test_parse_set_epoch);
  RUN_TEST(test_parse_set_timing);
  RUN_TEST(test_parse_set_slotmap);
  RUN_TEST(test_slotmap_folds_into_beacon);
  RUN_TEST(test_slot_timing_derivation);
  RUN_TEST(test_slot_index_within_frame);
  RUN_TEST(test_frame_epoch_progression);
  return UNITY_END();
}
