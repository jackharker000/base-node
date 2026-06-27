// Runtime configuration. Everything that varies by deployment — cloud URL, API key,
// serial device, intervals — comes from the environment, never hardcoded or committed.
// See .env.example and docs/pi-setup.md.

export interface Config {
  dbPath: string;
  serialDevice: string;
  serialBaud: number;

  cloudUrl: string;
  cloudApiKey: string;

  forwardBatchSize: number;
  forwardIntervalMs: number;
  forwardMaxAttempts: number;

  downlinkIntervalMs: number;

  healthPort: number;

  localApiEnabled: boolean;
  localApiPort: number;

  defaultRaceId: number | null;
  logLevel: string;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`config ${key}: not a number: ${v}`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  return v === '1' || v.toLowerCase() === 'true' || v.toLowerCase() === 'yes';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raceIdRaw = env.SRT_RACE_ID;
  return {
    dbPath: env.SRT_DB_PATH ?? './data/base.sqlite',
    serialDevice: env.SRT_SERIAL_DEVICE ?? '/dev/ttyUSB0',
    serialBaud: num(env, 'SRT_SERIAL_BAUD', 115200),

    cloudUrl: env.SRT_CLOUD_URL ?? '',
    cloudApiKey: env.SRT_CLOUD_API_KEY ?? '',

    forwardBatchSize: num(env, 'SRT_FORWARD_BATCH', 200),
    forwardIntervalMs: num(env, 'SRT_FORWARD_INTERVAL_MS', 2000),
    forwardMaxAttempts: num(env, 'SRT_FORWARD_MAX_ATTEMPTS', 12),

    downlinkIntervalMs: num(env, 'SRT_DOWNLINK_INTERVAL_MS', 15000),

    healthPort: num(env, 'SRT_HEALTH_PORT', 8080),

    localApiEnabled: bool(env, 'SRT_LOCAL_API', false),
    localApiPort: num(env, 'SRT_LOCAL_API_PORT', 8090),

    defaultRaceId: raceIdRaw === undefined || raceIdRaw === '' ? null : Number(raceIdRaw),
    logLevel: env.SRT_LOG_LEVEL ?? 'info',
  };
}
