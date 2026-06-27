// OPTIONAL local fallback API (behind SRT_LOCAL_API). When the committee boat has a Wi-Fi
// hotspot but no internet, spectators can still watch live: an HTTP endpoint serves recent
// fixes and a WebSocket pushes new ones. This is independent of cloud forwarding.
import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Store } from '../ingest/store';
import type { Logger } from '../log';

export interface LocalApiDeps {
  store: Store;
  defaultRaceId: number | null;
}

export class LocalApi {
  private server: Server | undefined;
  private wss: WebSocketServer | undefined;
  private readonly clients = new Set<WebSocket>();

  constructor(
    private readonly deps: LocalApiDeps,
    private readonly log: Logger,
  ) {}

  start(port: number): void {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/api/fixes') {
        const since = Number(url.searchParams.get('since') ?? '0');
        const limit = Math.min(Number(url.searchParams.get('limit') ?? '500'), 5000);
        const raceParam = url.searchParams.get('race');
        const raceId = raceParam !== null ? Number(raceParam) : this.deps.defaultRaceId;
        const fixes = this.deps.store.recentFixes(since, limit, raceId);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ fixes }));
        return;
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ service: 'base-node local API', ws: '/ws', fixes: '/api/fixes' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    });

    this.wss = new WebSocketServer({ server: this.server, path: '/ws' });
    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      ws.on('close', () => this.clients.delete(ws));
      ws.on('error', () => this.clients.delete(ws));
    });

    this.server.listen(port, () => this.log.info('local API listening', { port }));
  }

  /** Push a newly ingested fix to all connected spectators. */
  broadcast(fix: Record<string, unknown>): void {
    if (this.clients.size === 0) return;
    const msg = JSON.stringify({ type: 'fix', fix });
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) ws.send(msg);
    }
  }

  stop(): void {
    for (const ws of this.clients) ws.close();
    this.clients.clear();
    this.wss?.close();
    this.server?.close();
  }
}
