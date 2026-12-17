import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { CatalogPlugin } from '../../apps/daemon/src/plugin-catalog.ts';
import { SendJournal } from '../../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../../apps/daemon/src/plugins.ts';
import { buildServer } from '../../apps/daemon/src/server.ts';
import { PierService } from '../../packages/core/src/service.ts';

export async function marketplace(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), 'pier-marketplace-'));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: state,
    TMPDIR: state,
    PIER_STATE_DIR: state,
    PIER_PORT: '1',
    npm_config_cache: join(state, 'npm-cache'),
    npm_config_fetch_retries: '0',
  };
  const servers: ReturnType<typeof buildServer>[] = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    await rm(state, { recursive: true, force: true });
  });
  async function start() {
    const journal = new SendJournal(state);
    const server = buildServer({
      service: new PierService([], () => true),
      journal,
      ...(await loadPluginHost(state, env)),
      webRoot: resolve('apps/web/dist'),
      policy: {
        resolvePrincipal: (req) =>
          req.headers.authorization === 'Bearer member'
            ? { role: 'user', id: 'member' }
            : undefined,
      },
    });
    servers.push(server);
    const request = (suffix = '', payload?: object, token = journal.token, revision?: string) =>
      server.inject({
        url: '/api/plugin-management' + suffix,
        method: !suffix
          ? 'GET'
          : suffix.startsWith('/sources/') && suffix !== '/sources/refresh'
            ? 'DELETE'
            : 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          ...(revision && { 'if-match': '"' + revision + '"' }),
        },
        payload,
      });
    return { server, token: journal.token, request };
  }
  async function cli(...args: string[]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [resolve('apps/daemon/src/cli.ts'), ...args],
      { env },
    );
    return JSON.parse(stdout);
  }
  return { state, env, cli, start, manifest: join(state, 'plugins.json') };
}

export async function registry(t: TestContext, state: string, env: NodeJS.ProcessEnv) {
  const dir = join(state, 'mock-package');
  const pkg = {
    name: 'pier-contributor',
    version: '1.0.0',
    main: 'index.js',
    type: 'module',
    scripts: { postinstall: 'node -e "process.exit(99)"' },
  };
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
  await writeFile(
    join(dir, 'index.js'),
    `
    export default {
      id:'contributed',name:'Contribution',protocolVersion:1,version:'1.0.0',
      cli({program,output}){program.command('contributed').action(()=>output({ok:true}));}
    };`,
  );
  const { stdout } = await promisify(execFile)('npm', ['pack', '--quiet', '--ignore-scripts'], {
    cwd: dir,
    env,
  });
  const bytes = await readFile(join(dir, stdout.trim()));
  const mock = { hits: 0, downloads: 0, status: 200, raw: '', plugins: [] as CatalogPlugin[] };
  const service = createServer((req, res) => {
    const path = req.url ?? '';
    if (path.startsWith('/catalog.json')) {
      mock.hits++;
      res.writeHead(mock.status, {
        'content-type': 'application/json',
        location: base + '/blocked',
      });
      res.end(
        mock.raw ||
          JSON.stringify({ catalogVersion: 1, name: 'Team catalog', plugins: mock.plugins }),
      );
      return;
    }
    mock.downloads++;
    if (path === '/' + pkg.name) {
      res.setHeader('Content-Type', 'application/json');
      const dist = {
        shasum: createHash('sha1').update(bytes).digest('hex'),
        tarball: base + '/archive.tgz',
      };
      res.end(
        JSON.stringify({
          name: pkg.name,
          'dist-tags': { latest: pkg.version },
          versions: { [pkg.version]: { ...pkg, dist } },
        }),
      );
    } else if (path === '/archive.tgz') res.end(bytes);
    else res.writeHead(404).end();
  });
  await new Promise<void>((accept) => service.listen(0, '127.0.0.1', accept));
  t.after(() => new Promise<void>((accept) => service.close(() => accept())));
  const address = service.address();
  if (!address || typeof address === 'string') throw new Error('Missing mock catalog address');
  const base = 'http://127.0.0.1:' + address.port;
  const plugin: CatalogPlugin = {
    id: 'contributed',
    name: 'Contribution',
    description: 'A new CLI plugin',
    descriptionZh: '社区贡献的命令行插件',
    author: 'Team Pier',
    homepage: 'https://example.org/plugins/contributed',
    registry: base + '/',
    package: pkg.name + '@' + pkg.version,
    version: pkg.version,
  };
  mock.plugins.push(plugin);
  return { mock, url: base + '/catalog.json', plugin };
}
