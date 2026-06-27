// Gateway entrypoint — wires the halves together:
//   serial in -> ingest (authoritative SQLite) -> store-and-forward to cloud
//   cloud config -> downlink -> serial control out (keeps the ESP32 beacon correct)
// Graceful shutdown flushes the forward queue before exit.
import { loadConfig } from './config';
import { createLogger } from './log';
import { openDatabase } from './db/database';
import { Store } from './ingest/store';
import { SequenceTracker } from './ingest/sequence';
import { Ingestor } from './ingest/ingest';
import { SerialReader } from './serial/reader';
import { FileBytePort } from './serial/port';
import { Forwarder } from './forward/forwarder';
import { HttpCloudClient } from './forward/cloudClient';
import { Downlinker } from './downlink/downlink';
import { HealthMonitor, startHealthServer } from './health/health';
import { LocalApi } from './api/localApi';
import { SerialType, decodeHealthPayload, decodeUplinkPayload } from './contract/serial';
import { dirname, join } from 'node:path';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger('gateway', cfg.logLevel);
  log.info('starting base-node gateway', { db: cfg.dbPath, serial: cfg.serialDevice });

  const db = openDatabase(cfg.dbPath);
  const store = new Store(db);
  const ingest = new Ingestor(store, new SequenceTracker(), { defaultRaceId: cfg.defaultRaceId });

  const localApi = cfg.localApiEnabled ? new LocalApi({ store, defaultRaceId: cfg.defaultRaceId }, log) : null;

  const health = new HealthMonitor({
    store,
    isSerialConnected: () => reader.connected,
    serialCrcErrors: () => reader.crcErrors,
    dbPath: cfg.dbPath,
  });

  // Serial in: dispatch decoded frames.
  const reader = new SerialReader(
    () => {
      const port = new FileBytePort(cfg.serialDevice, cfg.serialBaud, log);
      port.open();
      return port;
    },
    (frame) => {
      switch (frame.type) {
        case SerialType.UPLINK: {
          const d = decodeUplinkPayload(frame.payload);
          if (!d) {
            log.warn('malformed UPLINK payload', { len: frame.payload.length });
            return;
          }
          const r = ingest.ingestUplink(d);
          health.recordUplink();
          if (r.inserted && localApi) {
            localApi.broadcast({
              node_id: d.node_id,
              ts: d.rx_time_ms,
              lat: d.latitude_e7,
              lon: d.longitude_e7,
              sog: d.speed_cms,
              cog: d.course_cdeg,
              seq: d.sequence,
            });
          }
          break;
        }
        case SerialType.HEALTH: {
          const h = decodeHealthPayload(frame.payload);
          if (h) health.setEspHealth(h);
          break;
        }
        case SerialType.LOG:
          log.info('esp32 log', { text: new TextDecoder().decode(frame.payload) });
          break;
        case SerialType.ACK:
          log.debug('esp32 ack', { ref: frame.payload[0], code: frame.payload[1] });
          break;
        default:
          log.debug('unhandled serial frame', { type: frame.type, len: frame.payload.length });
      }
    },
    log.child('serial'),
    { reconnectMs: 1000 },
  );

  // Cloud client (no-op-ish if unconfigured: posts fail -> data stays queued, never lost).
  const cloud = new HttpCloudClient({ baseUrl: cfg.cloudUrl, apiKey: cfg.cloudApiKey });

  const forwarder = new Forwarder(
    store,
    cloud,
    {
      batchSize: cfg.forwardBatchSize,
      intervalMs: cfg.forwardIntervalMs,
      maxAttempts: cfg.forwardMaxAttempts,
      onCloudState: (ok) => health.setCloudReachable(ok),
    },
    log.child('forward'),
  );

  const downlinker = new Downlinker(store, cloud, reader, log.child('downlink'), {
    intervalMs: cfg.downlinkIntervalMs,
    cachePath: join(cfg.dbPath === ':memory:' ? '.' : dirname(cfg.dbPath), 'config-cache.json'),
    onCloudState: (ok) => health.setCloudReachable(ok),
  });

  if (!cfg.cloudUrl) {
    log.warn('SRT_CLOUD_URL not set: fixes will be stored locally and queued until configured');
  }

  const healthServer = startHealthServer(health, cfg.healthPort, log.child('health'));
  if (localApi) localApi.start(cfg.localApiPort);
  reader.start();
  forwarder.start();
  downlinker.start();
  log.info('gateway running');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutting down', { signal });
    reader.stop();
    downlinker.stop();
    forwarder.stop();
    try {
      await forwarder.flush(); // best-effort final drain; unsynced rows survive in WAL
    } catch (e) {
      log.warn('final flush failed', { err: String(e) });
    }
    localApi?.stop();
    healthServer.close();
    db.close();
    log.info('shutdown complete');
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('fatal:', e);
  process.exit(1);
});
