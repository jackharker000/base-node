// Base ESP32 firmware entrypoint — hardware glue ONLY.
//
// Everything in this file is compiled exclusively for the Arduino/ESP32 target and is
// HARDWARE-UNVERIFIED in CI (no board in the loop). All testable logic lives in
// lib/protocol/ and is covered by the native Unity tests. The radio/GPS/UART/ISR code
// below is written against RadioLib (SX1262) and TinyGPSPlus and is intended to compile
// and link into a valid esp32dev image; bring-up is tracked in CHANGES.md.
#if defined(ARDUINO)

#include <Arduino.h>
#include <RadioLib.h>
#include <TinyGPSPlus.h>

#include "beacon.h"
#include "config.h"
#include "serial.h"
#include "slot_timing.h"
#include "uplink.h"

using namespace srt;

// --- Board pin map (adjust to your board; see docs/wiring.md) ----------------
static constexpr int PIN_LORA_CS = 5;
static constexpr int PIN_LORA_DIO1 = 26;
static constexpr int PIN_LORA_RST = 27;
static constexpr int PIN_LORA_BUSY = 25;
static constexpr int PIN_GPS_RX = 16;  // ESP32 RX2 <- GPS TX
static constexpr int PIN_GPS_TX = 17;  // ESP32 TX2 -> GPS RX
static constexpr int PIN_GPS_PPS = 4;
static constexpr int PIN_STATUS_LED = 2;

// --- Hardware objects --------------------------------------------------------
static SX1262 radio = new Module(PIN_LORA_CS, PIN_LORA_DIO1, PIN_LORA_RST, PIN_LORA_BUSY);
static TinyGPSPlus gps;
static HardwareSerial& GpsSerial = Serial2;

// --- Runtime state -----------------------------------------------------------
static volatile bool loraRxFlag = false;
static volatile uint32_t ppsMicros = 0;
static volatile bool ppsFlag = false;

// Clock discipline: UTC reference captured at the last PPS edge.
static uint64_t utcSecAtPps = 0;
static uint32_t millisAtPps = 0;
static bool ppsLocked = false;

// Beacon / TDMA state (fed by the Pi over serial).
static Beacon beacon;
static SlotTiming timing{cfg::DEFAULT_TOA_MS, cfg::DEFAULT_GUARD_MS, cfg::DEFAULT_SLOT_COUNT};
static uint64_t anchorEpochMs = 0;
static uint64_t nextBeaconMs = 0;

// Counters for health.
static uint32_t packetsRxTotal = 0;
static uint32_t crcErrorsTotal = 0;
static uint64_t lastBeaconMs = 0;
static uint32_t lastHealthMs = 0;
static uint32_t bootMs = 0;

static FrameParser piParser;

// ISRs -----------------------------------------------------------------------
static void IRAM_ATTR onLoraRx() { loraRxFlag = true; }
static void IRAM_ATTR onPps() {
  ppsMicros = micros();
  ppsFlag = true;
}

// Current best estimate of UTC milliseconds (PPS-disciplined when available).
static uint64_t nowUtcMs() {
  if (!ppsLocked) return 0;  // no trustworthy clock yet
  return utcSecAtPps * 1000ULL + (uint64_t)(millis() - millisAtPps);
}

static uint64_t gpsUtcSeconds() {
  if (!gps.date.isValid() || !gps.time.isValid()) return 0;
  // Days from civil date (Howard Hinnant's algorithm), then to Unix seconds.
  int y = gps.date.year();
  unsigned m = gps.date.month();
  unsigned d = gps.date.day();
  y -= m <= 2;
  const int era = (y >= 0 ? y : y - 399) / 400;
  const unsigned yoe = (unsigned)(y - era * 400);
  const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  const long long days = (long long)era * 146097 + (long long)doe - 719468;
  return (uint64_t)(days * 86400LL + gps.time.hour() * 3600LL + gps.time.minute() * 60LL +
                    gps.time.second());
}

static void applyTiming(uint8_t slotCount, uint16_t toaMs, uint16_t guardMs) {
  timing.slotCount = slotCount;
  timing.toaMs = toaMs;
  timing.guardMs = guardMs;
  // toa/guard are the base's OWN slot-timing config; they are NOT carried in the v2
  // beacon (each node derives slot length from its own toa/guard). Only slot_count and
  // the epoch are broadcast.
  beacon.slotCount = slotCount;
}

static void sendAck(uint8_t refType, uint8_t code) {
  uint8_t out[16];
  const size_t n = encodeAckFrame(refType, code, out, sizeof(out));
  if (n) Serial.write(out, n);
}

// Handle one control frame from the Pi.
static void handleControlFrame(uint8_t type, const uint8_t* payload, size_t len) {
  uint8_t code = 0;  // 0 = applied
  switch (type) {
    case ST_SET_ARMED: {
      uint8_t armed;
      if (parseSetArmed(payload, len, armed))
        beacon.flags = armed ? (beacon.flags | BEACON_FLAG_ARMED) : (beacon.flags & ~BEACON_FLAG_ARMED);
      else
        code = 1;
      break;
    }
    case ST_SET_EPOCH: {
      uint64_t epoch;
      if (parseSetEpoch(payload, len, epoch)) {
        anchorEpochMs = epoch;
        beacon.frameEpochMs = epoch;
      } else {
        code = 1;
      }
      break;
    }
    case ST_SET_TIMING: {
      TimingCfg cfg;
      if (parseSetTiming(payload, len, cfg))
        applyTiming(cfg.slotCount, cfg.toaMs, cfg.guardMs);
      else
        code = 1;
      break;
    }
    case ST_SET_SLOTMAP: {
      uint8_t count;
      if (parseSetSlotMap(payload, len, beacon.assignments, BEACON_MAX_SLOTS, count))
        beacon.assignCount = count;
      else
        code = 1;
      break;
    }
    case ST_PING:
      lastHealthMs = 0;  // force an immediate health frame
      break;
    default:
      code = 2;  // unknown type
      break;
  }
  if (type != ST_PING) sendAck(type, code);
}

static void pumpSerialControl() {
  while (Serial.available() > 0) {
    if (piParser.pushByte((uint8_t)Serial.read())) {
      handleControlFrame(piParser.type(), piParser.payload(), piParser.length());
    }
  }
}

static void handleLoraRx() {
  if (!loraRxFlag) return;
  loraRxFlag = false;

  uint8_t buf[UPLINK_SIZE + 8];
  const size_t pktLen = radio.getPacketLength();
  const int state = radio.readData(buf, pktLen < sizeof(buf) ? pktLen : sizeof(buf));
  radio.startReceive();
  if (state != RADIOLIB_ERR_NONE) return;

  Uplink u;
  if (!decodeUplink(buf, pktLen, u)) {
    ++crcErrorsTotal;  // CRC/length failure: drop but count
    return;
  }
  ++packetsRxTotal;

  UplinkMeta meta;
  meta.rssiDbm = (int16_t)lround(radio.getRSSI());
  meta.snrCdb = (int16_t)lround(radio.getSNR() * 100.0);
  meta.rxTimeMs = nowUtcMs();

  uint8_t frame[SERIAL_UPLINK_PAYLOAD_SIZE + SERIAL_OVERHEAD];
  const size_t n = encodeUplinkFrame(u, meta, frame, sizeof(frame));
  if (n) Serial.write(frame, n);
}

static void transmitBeacon() {
  beacon.version = BEACON_VERSION;
  beacon.frameEpochMs = nextBeaconMs;  // this beacon announces the upcoming frame

  uint8_t buf[BEACON_HEADER_SIZE + BEACON_ENTRY_SIZE * BEACON_MAX_SLOTS + BEACON_CRC_SIZE];
  const size_t n = encodeBeacon(beacon, buf, sizeof(buf));
  if (n == 0) return;

  radio.transmit(buf, n);  // blocking; brief, well under a slot
  radio.startReceive();
  lastBeaconMs = nowUtcMs();
}

static void scheduleBeacon() {
  if (!ppsLocked || anchorEpochMs == 0) return;
  const uint64_t now = nowUtcMs();
  if (nextBeaconMs == 0) nextBeaconMs = nextFrameEpochMs(anchorEpochMs, timing, now);
  if (now >= nextBeaconMs) {
    transmitBeacon();
    nextBeaconMs += frameDurationMs(timing);
  }
}

static void sendHealth() {
  const uint32_t now = millis();
  if (now - lastHealthMs < cfg::HEALTH_INTERVAL_MS && lastHealthMs != 0) return;
  lastHealthMs = now;

  Health h{};
  h.fwVersion = cfg::FW_VERSION;
  h.uptimeS = (now - bootMs) / 1000;
  h.packetsRxTotal = packetsRxTotal;
  h.crcErrorsTotal = crcErrorsTotal;
  h.ppsCHz = 0;  // computed by the Pi from arrival rate; left 0 here
  h.gpsFix = gps.location.isValid() ? 1 : 0;
  h.ppsLocked = ppsLocked ? 1 : 0;
  h.sats = (uint8_t)gps.satellites.value();
  h.slotCount = timing.slotCount;
  h.armed = beaconArmed(beacon) ? 1 : 0;
  h.frameEpochMs = beacon.frameEpochMs;
  h.lastBeaconMs = lastBeaconMs;

  uint8_t out[SERIAL_HEALTH_PAYLOAD_SIZE + SERIAL_OVERHEAD];
  const size_t n = encodeHealthFrame(h, out, sizeof(out));
  if (n) Serial.write(out, n);
}

static void disciplineClock() {
  if (!ppsFlag) return;
  ppsFlag = false;
  const uint64_t sec = gpsUtcSeconds();
  if (sec == 0) return;
  // The PPS edge marks the start of the NEXT UTC second after the last NMEA sentence.
  utcSecAtPps = sec + 1;
  millisAtPps = millis();  // close enough; PPS ISR captured micros for finer work
  ppsLocked = true;
  if (anchorEpochMs == 0) anchorEpochMs = utcSecAtPps * 1000ULL;
}

void setup() {
  bootMs = millis();
  Serial.begin(cfg::SERIAL_BAUD);
  GpsSerial.begin(9600, SERIAL_8N1, PIN_GPS_RX, PIN_GPS_TX);

  pinMode(PIN_STATUS_LED, OUTPUT);
  pinMode(PIN_GPS_PPS, INPUT);
  attachInterrupt(digitalPinToInterrupt(PIN_GPS_PPS), onPps, RISING);

  beacon.version = BEACON_VERSION;
  beacon.flags = 0;  // start disarmed
  applyTiming(cfg::DEFAULT_SLOT_COUNT, cfg::DEFAULT_TOA_MS, cfg::DEFAULT_GUARD_MS);
  beacon.assignCount = 0;

  int st = radio.begin(cfg::LORA_FREQ_MHZ, cfg::LORA_BW_KHZ, cfg::LORA_SF, cfg::LORA_CR,
                       cfg::LORA_SYNC_WORD, 17, cfg::LORA_PREAMBLE, cfg::LORA_TCXO_V);
  if (st == RADIOLIB_ERR_NONE) {
    radio.setDio2AsRfSwitch(true);
    radio.setPacketReceivedAction(onLoraRx);
    radio.startReceive();
  }
  // If radio.begin failed, the status LED stays off and health still reports.
}

void loop() {
  while (GpsSerial.available() > 0) gps.encode((char)GpsSerial.read());
  disciplineClock();
  pumpSerialControl();
  handleLoraRx();
  scheduleBeacon();
  sendHealth();

  digitalWrite(PIN_STATUS_LED, ppsLocked ? HIGH : LOW);
}

#else
// Native build excludes src/ entirely (see platformio.ini build_src_filter); this guard
// is belt-and-braces so the file is harmless if ever compiled for the host.
#endif  // ARDUINO
