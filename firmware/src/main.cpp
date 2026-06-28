// Base ESP32 firmware entrypoint — hardware glue ONLY.
//
// Everything in this file is compiled exclusively for the Arduino/ESP32 target and is
// HARDWARE-UNVERIFIED in CI (no board in the loop). All testable logic lives in
// lib/protocol/ and is covered by the native Unity tests. The radio/GPS/UART/ISR code
// below is written against RadioLib (SX1276) and TinyGPSPlus and is intended to compile
// and link into a valid esp32dev image; bring-up is tracked in CHANGES.md.
#if defined(ARDUINO)

#include <Arduino.h>
#include <SPI.h>
#include <RadioLib.h>
#include <TinyGPSPlus.h>

#include "beacon.h"
#include "config.h"
#include "serial.h"
#include "slot_timing.h"
#include "uplink.h"

using namespace srt;

// --- Board pin map: LILYGO TTGO LoRa32 (SX1276) -------------------------------
// SX1276 LoRa radio on the TTGO's onboard SPI. No BUSY pin, no TCXO.
static constexpr int PIN_LORA_CS = 18;    // NSS
static constexpr int PIN_LORA_SCK = 5;    // SPI SCK
static constexpr int PIN_LORA_MOSI = 27;  // SPI MOSI
static constexpr int PIN_LORA_MISO = 19;  // SPI MISO
static constexpr int PIN_LORA_RST = 23;   // TTGO LoRa32 reset
static constexpr int PIN_LORA_DIO0 = 26;  // TX/RX-done IRQ (replaces SX1262 DIO1/BUSY)
static constexpr int PIN_LORA_DIO1 = 33;  // secondary DIO (unused by LoRa RX/TX-done)
// GPS moved OFF GPIO16/17 (PSRAM/flash conflict on some ESP32 modules) to safe pins.
static constexpr int PIN_GPS_RX = 34;  // ESP32 RX2 <- GPS TX (input-only pin, OK for RX)
static constexpr int PIN_GPS_TX = 32;  // ESP32 TX2 -> GPS RX
static constexpr int PIN_GPS_PPS = 4;
static constexpr int PIN_STATUS_LED = 2;

// --- Hardware objects --------------------------------------------------------
// The radio is constructed lazily inside radioInstance() to avoid static-init-order
// issues on a bare ESP32 (a namespace-scope `new Module(...)` can run before the C++
// runtime / Arduino core is fully up and hang the board before setup()).
static SX1276& radioInstance() {
  static SX1276 radio = new Module(PIN_LORA_CS, PIN_LORA_DIO0, PIN_LORA_RST, PIN_LORA_DIO1);
  return radio;
}
static TinyGPSPlus gps;
static HardwareSerial& GpsSerial = Serial2;

// Set true once radio.begin() succeeds; when false the radio is treated as absent and
// all radio I/O is skipped so a missing/unresponsive SX1276 cannot block or crash us.
static bool radioReady = false;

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
  if (!radioReady || !loraRxFlag) return;
  loraRxFlag = false;

  SX1276& radio = radioInstance();
  uint8_t buf[UPLINK_SIZE + 8];
  // Mirror the boat's proven RX read (src/radio.cpp receiveBeaconWindow): read the on-air
  // length first, validate it, then read exactly that many bytes. getPacketLength() MUST be
  // called before readData() on SX127x. We pass the *actual* on-air length (clamped to the
  // buffer) to BOTH readData() and decodeUplink() so a well-formed 28-byte uplink is decoded
  // rather than rejected on a stale/over-long length (which previously bumped crc_errors with
  // packets_rx_total stuck at 0).
  const size_t pktLen = radio.getPacketLength();
  if (pktLen == 0 || pktLen > sizeof(buf)) { radio.startReceive(); return; }
  const int state = radio.readData(buf, pktLen);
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

  if (!radioReady) return;  // no radio present: skip TX, never block
  SX1276& radio = radioInstance();
  radio.transmit(buf, n);  // blocking; brief, well under a slot
  radio.startReceive();    // return to RX so uplinks are still heard
  // Stamp the TX time for HEALTH. nowUtcMs() only returns a value once PPS-locked; in
  // bench mode (SRT_ALLOW_BEACON_WITHOUT_PPS, no PPS) it returns 0, which would leave
  // last_beacon_ms stuck at 0 forever even though we are transmitting. Fall back to the
  // free-running millis() clock so HEALTH reflects that beacons are going out.
  const uint64_t utc = nowUtcMs();
  lastBeaconMs = (utc != 0) ? utc : (uint64_t)millis();
}

static void scheduleBeacon() {
#if defined(SRT_ALLOW_BEACON_WITHOUT_PPS)
  // BENCH-TEST ONLY: when PPS is not locked, fall back to a free-running millis() clock
  // so the base still emits beacons indoors with no GPS, letting us exercise the boat
  // link. This is intentionally NOT UTC-disciplined and must NEVER ship to production —
  // beacons carry a fabricated millis()-based epoch, not real UTC.
  if (!ppsLocked) {
    const uint64_t now = (uint64_t)millis();
    if (nextBeaconMs == 0) nextBeaconMs = now + frameDurationMs(timing);
    if (now >= nextBeaconMs) {
      // transmitBeacon() reads nextBeaconMs for the announced epoch; harmless on bench.
      transmitBeacon();
      nextBeaconMs += frameDurationMs(timing);
    }
    return;
  }
#endif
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
  delay(50);
  Serial.println("BASE boot: setup start");
  Serial.flush();

  GpsSerial.begin(9600, SERIAL_8N1, PIN_GPS_RX, PIN_GPS_TX);
  Serial.println("BASE boot: GPS serial up");
  Serial.flush();

  pinMode(PIN_STATUS_LED, OUTPUT);
  pinMode(PIN_GPS_PPS, INPUT);
  attachInterrupt(digitalPinToInterrupt(PIN_GPS_PPS), onPps, RISING);

  beacon.version = BEACON_VERSION;
  beacon.flags = 0;  // start disarmed
  applyTiming(cfg::DEFAULT_SLOT_COUNT, cfg::DEFAULT_TOA_MS, cfg::DEFAULT_GUARD_MS);
  beacon.assignCount = 0;

  Serial.println("BASE boot: radio init begin");
  Serial.flush();
  // Bring up the TTGO's SPI bus explicitly before the radio: SCK, MISO, MOSI, NSS.
  SPI.begin(PIN_LORA_SCK, PIN_LORA_MISO, PIN_LORA_MOSI, PIN_LORA_CS);
  SX1276& radio = radioInstance();
  // SX1276 begin(freq, bw, sf, cr, syncWord, power, preambleLength, gain). No TCXO,
  // no regulator/LDO arg (those were SX1262-only). gain=0 => automatic gain control.
  int st = radio.begin(cfg::LORA_FREQ_MHZ, cfg::LORA_BW_KHZ, cfg::LORA_SF, cfg::LORA_CR,
                       cfg::LORA_SYNC_WORD, 10, cfg::LORA_PREAMBLE, 0);  // 10dBm (was 17) to cut TX brownout
  if (st == RADIOLIB_ERR_NONE) {
    // SX1276 has no DIO2-RF-switch / TCXO / DCDC controls; nothing to configure here.
    // Explicitly (re)commit the sync word the boats transmit on. The boat firmware calls
    // setSyncWord() right after begin() (src/radio.cpp); the base must do the SAME so the
    // boat->base UPLINK RX matches. Relying on begin()'s syncWord arg alone is not enough
    // here: this base was ported from SX1262 to SX1276 and pins a different RadioLib major
    // (6.x) than the boats (7.x), across which SX127x sync-word programming changed. Without
    // this, the base hears RF energy (crc_errors increments) but never validates an uplink
    // (packets_rx_total stays 0). 0x12 must be byte-identical to RadioConfig::sync_word.
    radio.setSyncWord(cfg::LORA_SYNC_WORD);
    radio.setCRC(true);  // explicit LoRa PHY CRC ON (must match boats, else RX silently drops)
    radio.setPacketReceivedAction(onLoraRx);
    radio.startReceive();
    radioReady = true;
    Serial.println("BASE boot: radio init OK");
  } else {
    // Tolerate an absent/unresponsive SX1276: log the fault and continue. radioReady
    // stays false so all radio I/O is skipped; health frames still report to the Pi.
    radioReady = false;
    Serial.print("BASE boot: radio init FAILED, code=");
    Serial.println(st);
    Serial.println("BASE boot: continuing without radio");
  }
  Serial.flush();

#if defined(SRT_ALLOW_BEACON_WITHOUT_PPS)
  Serial.println("BASE boot: WARNING SRT_ALLOW_BEACON_WITHOUT_PPS set (bench mode, no PPS required)");
  Serial.flush();
#endif

  Serial.println("BASE boot: setup done");
  Serial.flush();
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
