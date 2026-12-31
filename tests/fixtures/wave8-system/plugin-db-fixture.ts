import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PierPlugin } from '../../../packages/core/src/plugin.ts';

interface PluginRouteRequest {
  readonly headers: Record<string, string | string[] | undefined>;
}

interface PluginInjectResponse {
  readonly statusCode: number;
  readonly payload: string;
  json<T = unknown>(): T;
}

interface PluginRouteApp {
  get(path: string, handler: (req: PluginRouteRequest) => Promise<unknown>): void;
  inject(options: {
    method: string;
    url: string;
    headers?: Record<string, string>;
  }): Promise<PluginInjectResponse>;
}

export interface DrainDbPluginTimeline {
  inFlightEnteredAt?: number;
  inFlightDbReadAt?: number;
  inFlightInjectStatus?: number;
  pluginClosedAt?: number;
  errors: string[];
}

export interface DrainDbPluginFixture {
  readonly plugin: PierPlugin;
  readonly timeline: DrainDbPluginTimeline;
  readonly entered: Promise<void>;
  release(): void;
  isDbOpen(): boolean;
}

/**
 * Real SQLite-backed plugin fixture replicating the exact `database is not open` failure mode
 * when `registry.close()` runs before already-admitted requests and nested internal calls finish.
 */
export function createDrainDbPluginFixture(stateDir: string): DrainDbPluginFixture {
  const dbPath = join(stateDir, 'wave8-drain-plugin.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
  db.exec("INSERT OR REPLACE INTO items (id, val) VALUES (1, 'alive-row')");

  let open = true;
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const timeline: DrainDbPluginTimeline = { errors: [] };

  const plugin: PierPlugin = {
    protocolVersion: 1,
    id: 'wave8-drain-db',
    name: 'Wave 8 Drain DB Fixture',
    version: '1.0.0',
    server(host) {
      host.registerRoutes((rawApi) => {
        const api = rawApi as PluginRouteApp;
        api.get('/plugins/wave8-drain-db/slow-read', async () => {
          timeline.inFlightEnteredAt = performance.now();
          markEntered();
          await gate;
          // Query the plugin's real SQLite database AFTER shutdown began.
          const row = db.prepare('SELECT val FROM items WHERE id = 1').get() as
            | { val: string }
            | undefined;
          timeline.inFlightDbReadAt = performance.now();
          return { ok: true, value: row?.val ?? null };
        });

        api.get('/plugins/wave8-drain-db/nested-inject-read', async (req) => {
          timeline.inFlightEnteredAt = performance.now();
          markEntered();
          await gate;
          // Execute a nested in-process route call via Fastify inject while server is draining.
          const sub = await api.inject({
            method: 'GET',
            url: '/api/plugins/wave8-drain-db/inner-db',
            headers: {
              ...(typeof req.headers.authorization === 'string' && {
                authorization: req.headers.authorization,
              }),
            },
          });
          timeline.inFlightInjectStatus = sub.statusCode;
          const row = db.prepare('SELECT val FROM items WHERE id = 1').get() as
            | { val: string }
            | undefined;
          timeline.inFlightDbReadAt = performance.now();
          return {
            ok: true,
            subStatus: sub.statusCode,
            subBody: sub.statusCode === 200 ? sub.json() : sub.payload,
            value: row?.val ?? null,
          };
        });

        api.get('/plugins/wave8-drain-db/inner-db', async () => {
          const row = db.prepare('SELECT val FROM items WHERE id = 1').get() as
            | { val: string }
            | undefined;
          return { innerOk: true, value: row?.val ?? null };
        });
      });

      return {
        close() {
          timeline.pluginClosedAt = performance.now();
          if (open) {
            open = false;
            db.close();
          }
        },
      };
    },
  };

  return {
    plugin,
    timeline,
    entered,
    release() {
      releaseGate();
    },
    isDbOpen() {
      return open;
    },
  };
}
