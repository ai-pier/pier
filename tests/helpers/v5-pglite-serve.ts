// PGlite has one backend. Feed the production serve command one real SQL connection,
// so transactions from independent HTTP clients cannot interleave on its socket.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { runServeCommand } from '../../apps/daemon/src/cli-serve.ts';
import { configuration } from '../../apps/daemon/src/config.ts';
import { loadPluginHost } from '../../apps/daemon/src/plugins.ts';

assert.equal(process.argv[2], 'serve');
const connectionString = process.env.PIER_DATABASE_URL;
assert.ok(connectionString?.startsWith('postgres://postgres@127.0.0.1:'));
const config = configuration();
const client = new Client({ connectionString });
await client.connect();
const { plugins, pluginFailures, pluginManagement } = await loadPluginHost(
  config.state,
  process.env,
);
assert.deepEqual(pluginFailures, []);
await runServeCommand({
  config,
  daemonOptions: { stateDir: config.state, port: config.port, host: config.host },
  cliVersion: JSON.parse(readFileSync('package.json', 'utf8')).version,
  entryScript: resolve('apps/daemon/src/cli.ts'),
  webRoot: resolve('apps/web/dist'),
  plugins,
  pluginLoadFailures: pluginFailures,
  pluginManagement,
  database: {
    executor: {
      query<Row extends Record<string, unknown>>(sql: string, values?: readonly unknown[]) {
        return client.query<Row>(sql, values ? [...values] : undefined);
      },
    },
  },
});
