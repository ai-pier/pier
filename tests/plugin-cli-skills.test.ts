import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runNpm } from '../apps/daemon/src/npm-command.ts';
import { promisify } from 'node:util';
import { createPierHub } from '../packages/hub/src/index.ts';
import {
  addPluginEntries,
  ensurePluginDataDir,
  redactSecrets,
  validateSkillReferencePath,
} from '../apps/daemon/src/plugins.ts';
import { PierPluginCliError } from '../packages/core/src/plugin.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');
const pluginCorePath = pathToFileURL(resolve('packages/core/src/plugin.ts')).href;

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], {
      env: { ...env, PIER_PORT: env.PIER_PORT ?? '1' },
    });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (error) {
    const err = error as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    return {
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

async function packSamplePlugin(
  workDir: string,
  pkgName: string,
  version: string,
  sourceCode: string,
): Promise<{ tarballPath: string; pkgDir: string }> {
  const pkgDir = join(workDir, `${pkgName.replace(/[^a-z0-9-]/gi, '_')}-${version}`);
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify(
      {
        name: pkgName,
        version,
        type: 'module',
        main: './index.js',
        exports: './index.js',
        files: ['index.js'],
      },
      null,
      2,
    ),
  );
  await writeFile(join(pkgDir, 'index.js'), sourceCode);
  const { stdout } = await runNpm(['pack', '--quiet', '--ignore-scripts'], {
    cwd: pkgDir,
  });
  const tarballName = stdout.trim().split(/\r?\n/).pop()!;
  return { tarballPath: join(pkgDir, tarballName), pkgDir };
}

test('progressive multi-file skills: auto-install into detected host roots, protect hand-written skills, detect drift, and remove cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-skills-v1-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const extraSkillRoot = join(root, 'custom-skills');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // Pre-create ~/.agents (detected host root) WITHOUT ever running `pier skill install`.
  // Leave ~/.claude and ~/.codex absent to verify we never create non-existent host roots.
  await mkdir(join(homeDir, '.agents', 'skills', 'user-own-skill'), { recursive: true });
  const userOwnSkillPath = join(homeDir, '.agents', 'skills', 'user-own-skill', 'SKILL.md');
  const userOwnBody =
    '---\nname: user-own-skill\ndescription: Hand-written by user\n---\n\nKeep me!\n';
  await writeFile(userOwnSkillPath, userOwnBody);

  // Also create an unmanaged skill with the SAME directory name as one of the plugin's bundles
  // to verify we NEVER overwrite user-authored skills lacking the pier-managed-skill marker.
  await mkdir(join(homeDir, '.agents', 'skills', 'conflict-skill'), { recursive: true });
  const conflictSkillPath = join(homeDir, '.agents', 'skills', 'conflict-skill', 'SKILL.md');
  const conflictBody =
    '---\nname: conflict-skill\ndescription: User custom skill\n---\n\nDo not overwrite!\n';
  await writeFile(conflictSkillPath, conflictBody);

  const pluginPath = join(root, 'sample-skill-plugin.mjs');
  await writeFile(
    pluginPath,
    `export default {
  protocolVersion: 1,
  id: 'sample-cli',
  name: 'Sample CLI',
  version: '2.1.0',
  skill: 'LEGACY_FULL_SKILL_SHOULD_BE_SKIPPED_WHEN_SUMMARY_EXISTS',
  skillSummary: '## Sample CLI Summary\\nUse \`pier sample-cli\` and read standalone \`sample-guide\` skill.',
  skills: [
    {
      name: 'sample-guide',
      description: 'Guide for sample-cli: progressive usage & references',
      body: '# Sample Guide\\nRun \`pier sample-cli ok\`. See references/guide.md for details.',
      references: {
        'guide.md': '# Detailed Reference\\nStep 1: verify.',
        'nested/faq.md': '# FAQ\\nCommon questions.',
      },
    },
    {
      name: 'conflict-skill',
      description: 'Should be skipped when unmanaged skill exists',
      body: '# Plugin version that must NOT clobber user skill',
    },
  ],
  cli({ program, output }) {
    program.command('sample-cli').command('ok').action(() => output({ ok: true }));
  },
};\n`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_SKILL_ROOTS: extraSkillRoot,
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  // 1. Add plugin: should auto-materialize standalone skills into ~/.agents/skills and extraSkillRoot,
  // skip unmanaged conflict-skill, keep user-own-skill untouched, and never create ~/.claude or ~/.codex.
  const addRes = await runCli(['plugin', 'add', pluginPath], env);
  assert.equal(addRes.exitCode, 0, addRes.stderr);
  const addJson = JSON.parse(addRes.stdout) as {
    restartRequired: boolean;
    skillsRefreshed: string[];
    skillsSkipped?: Array<{ name: string; reason: string }>;
    added: Array<{ id: string; commands?: string[]; hasServer: boolean; hasWeb: boolean }>;
  };
  assert.equal(addJson.restartRequired, false);
  assert.deepEqual(addJson.added[0].commands, ['sample-cli']);
  assert.equal(addJson.added[0].hasServer, false);
  assert.equal(addJson.added[0].hasWeb, false);

  const managedSkillMd = join(homeDir, '.agents', 'skills', 'sample-guide', 'SKILL.md');
  const managedRefGuide = join(
    homeDir,
    '.agents',
    'skills',
    'sample-guide',
    'references',
    'guide.md',
  );
  const managedRefFaq = join(
    homeDir,
    '.agents',
    'skills',
    'sample-guide',
    'references',
    'nested',
    'faq.md',
  );
  assert.equal(existsSync(managedSkillMd), true);
  assert.equal(existsSync(managedRefGuide), true);
  assert.equal(existsSync(managedRefFaq), true);
  assert.equal(existsSync(join(extraSkillRoot, 'sample-guide', 'SKILL.md')), true);
  assert.equal(existsSync(join(homeDir, '.claude')), false);
  assert.equal(existsSync(join(homeDir, '.codex')), false);

  // Verify YAML header & ownership marker
  const managedContent = await readFile(managedSkillMd, 'utf8');
  assert.match(
    managedContent,
    /^---\nname: sample-guide\ndescription: "Guide for sample-cli: progressive usage & references"\n---/,
  );
  assert.match(managedContent, /<!-- pier-managed-skill: plugin=sample-cli@2\.1\.0 -->/);
  assert.equal(await readFile(managedRefGuide, 'utf8'), '# Detailed Reference\nStep 1: verify.');
  assert.equal(await readFile(managedRefFaq, 'utf8'), '# FAQ\nCommon questions.');

  // Verify unmanaged conflict-skill and user-own-skill were NOT modified
  assert.equal(await readFile(conflictSkillPath, 'utf8'), conflictBody);
  assert.equal(await readFile(userOwnSkillPath, 'utf8'), userOwnBody);
  assert.ok(
    addJson.skillsSkipped?.some(
      (s) => s.name === 'conflict-skill' && s.reason === 'unmanaged_existing_skill',
    ),
  );
  assert.match(addRes.stderr, /conflict-skill/);

  // 2. `pier skill print` uses `skillSummary` and does NOT emit legacy `skill`
  const printRes = await runCli(['skill', 'print'], env);
  assert.equal(printRes.exitCode, 0, printRes.stderr);
  assert.match(printRes.stdout, /## Sample CLI Summary/);
  assert.doesNotMatch(printRes.stdout, /LEGACY_FULL_SKILL_SHOULD_BE_SKIPPED_WHEN_SUMMARY_EXISTS/);

  // 3. `pier skill status` detects unmanaged conflict & reference file drift
  const status1 = JSON.parse((await runCli(['skill', 'status'], env)).stdout) as {
    upToDate: boolean;
    targets: Array<{
      target: string;
      upToDate: boolean;
      pluginSkills?: Array<{
        name: string;
        managed: boolean;
        upToDate: boolean;
        conflict?: string;
        driftedFiles?: string[];
      }>;
    }>;
  };
  const agentsTarget1 = status1.targets.find((item) => item.target === 'agents')!;
  assert.equal(agentsTarget1.pluginSkills?.find((s) => s.name === 'sample-guide')?.upToDate, true);
  assert.equal(
    agentsTarget1.pluginSkills?.find((s) => s.name === 'conflict-skill')?.conflict,
    'unmanaged',
  );
  assert.equal(status1.upToDate, false);

  // Tamper with a reference file -> status detects drift
  await writeFile(managedRefGuide, 'TAMPERED');
  const statusDrifted = JSON.parse((await runCli(['skill', 'status'], env)).stdout) as {
    targets: Array<{
      target: string;
      pluginSkills?: Array<{ name: string; upToDate: boolean; driftedFiles?: string[] }>;
    }>;
  };
  const driftedGuide = statusDrifted.targets
    .find((item) => item.target === 'agents')
    ?.pluginSkills?.find((s) => s.name === 'sample-guide');
  assert.equal(driftedGuide?.upToDate, false);
  assert.deepEqual(driftedGuide?.driftedFiles, ['references/guide.md']);

  // 4. `pier skill install --target agents` installs core ai-pier/SKILL.md, repairs drifted reference,
  // and still preserves unmanaged conflict-skill.
  const installRes = await runCli(['skill', 'install', '--target', 'agents'], env);
  assert.equal(installRes.exitCode, 0, installRes.stderr);
  const installJson = JSON.parse(installRes.stdout) as {
    installed: string[];
    pluginSkills?: string[];
    skipped?: Array<{ name: string }>;
  };
  assert.equal(installJson.installed.length, 1);
  assert.ok(installJson.pluginSkills?.includes(managedSkillMd));
  assert.ok(installJson.skipped?.some((s) => s.name === 'conflict-skill'));
  assert.equal(await readFile(managedRefGuide, 'utf8'), '# Detailed Reference\nStep 1: verify.');
  assert.equal(await readFile(conflictSkillPath, 'utf8'), conflictBody);

  // 5. `pier plugin remove sample-cli` deletes ONLY directories carrying `plugin=sample-cli@...`
  const rmRes = await runCli(['plugin', 'remove', 'sample-cli'], env);
  assert.equal(rmRes.exitCode, 0, rmRes.stderr);
  const rmJson = JSON.parse(rmRes.stdout) as {
    restartRequired: boolean;
    skillsRemoved?: string[];
  };
  assert.equal(rmJson.restartRequired, false);
  assert.equal(existsSync(join(homeDir, '.agents', 'skills', 'sample-guide')), false);
  assert.equal(existsSync(join(extraSkillRoot, 'sample-guide')), false);
  assert.equal(existsSync(join(extraSkillRoot, 'conflict-skill')), false);
  // Hand-written skills MUST remain intact!
  assert.equal(await readFile(userOwnSkillPath, 'utf8'), userOwnBody);
  assert.equal(await readFile(conflictSkillPath, 'utf8'), conflictBody);
  // Core ai-pier/SKILL.md was refreshed without sample-cli summary
  const coreAfterRm = await readFile(
    join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md'),
    'utf8',
  );
  assert.doesNotMatch(coreAfterRm, /## Sample CLI Summary/);
});

test('skill bundle validation rejects path traversal and reserved ai-pier name', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-skills-val-'));
  const stateDir = join(root, 'state');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  for (const badPath of ['../escape.md', '/abs.md', 'a/../../b.md', 'a\\b.md', '', './a.md']) {
    assert.throws(() => validateSkillReferencePath(badPath), /Invalid plugin skill reference path/);
  }
  assert.equal(validateSkillReferencePath('guide.md'), 'guide.md');
  assert.equal(validateSkillReferencePath('nested/ref-1.md'), 'nested/ref-1.md');

  const reservedNamePlugin = join(root, 'reserved.mjs');
  await writeFile(
    reservedNamePlugin,
    `export default {
  protocolVersion: 1,
  id: 'bad-skill-name',
  name: 'Bad',
  skills: [{ name: 'ai-pier', description: 'Reserved', body: 'no' }],
};\n`,
  );
  await assert.rejects(
    () => addPluginEntries(stateDir, [reservedNamePlugin]),
    /Invalid plugin skill bundle name/,
  );

  const traversalNamePlugin = join(root, 'traversal-name.mjs');
  await writeFile(
    traversalNamePlugin,
    `export default {
  protocolVersion: 1,
  id: 'bad-traversal',
  name: 'Bad',
  skills: [{ name: '../escape', description: 'Escape', body: 'no' }],
};\n`,
  );
  await assert.rejects(
    () => addPluginEntries(stateDir, [traversalNamePlugin]),
    /Invalid plugin skill bundle name/,
  );

  const traversalRefPlugin = join(root, 'traversal-ref.mjs');
  await writeFile(
    traversalRefPlugin,
    `export default {
  protocolVersion: 1,
  id: 'bad-ref',
  name: 'Bad',
  skills: [{ name: 'good-name', description: 'Ref escape', body: 'ok', references: { '../secret.md': 'nope' } }],
};\n`,
  );
  await assert.rejects(
    () => addPluginEntries(stateDir, [traversalRefPlugin]),
    /Invalid plugin skill reference path/,
  );
});

test('private registry persistence, redacted stderr classification, install-* cleanup, and restartRequired accuracy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-registry-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const npmCache = join(root, 'npm-cache');
  await mkdir(homeDir, { recursive: true });
  await mkdir(npmCache, { recursive: true });

  const v1Pack = await packSamplePlugin(
    root,
    'example-reg-cli',
    '1.0.0',
    `export default {
  protocolVersion: 1,
  id: 'example-reg-cli',
  name: 'Example Registry CLI',
  version: '1.0.0',
  cli({ program, output }) {
    program.command('reg-demo').action(() => output({ version: '1.0.0' }));
  },
};\n`,
  );
  const v2Pack = await packSamplePlugin(
    root,
    'example-reg-cli',
    '1.1.0',
    `export default {
  protocolVersion: 1,
  id: 'example-reg-cli',
  name: 'Example Registry CLI',
  version: '1.1.0',
  cli({ program, output }) {
    program.command('reg-demo').action(() => output({ version: '1.1.0' }));
  },
};\n`,
  );

  const v1Bytes = await readFile(v1Pack.tarballPath);
  const v2Bytes = await readFile(v2Pack.tarballPath);
  const sha = (buf: Buffer) => createHash('sha1').update(buf).digest('hex');

  let publishV2 = false;
  let registryHitCount = 0;
  const openSockets = new Set<import('node:net').Socket>();

  const registryServer = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/pkg-auth') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error:
            'Unable to authenticate with Bearer super-secret-bearer-token-9999 and _authToken=npm_secretToken1234567890',
        }),
      );
      return;
    }
    if (url === '/pkg-missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    if (url === '/pkg-timeout') {
      // Intentionally hold connection open to trigger timeout handling
      return;
    }
    if (url === '/example-reg-cli') {
      registryHitCount++;
      const addr = registryServer.address() as { port: number };
      const origin = `http://127.0.0.1:${addr.port}`;
      const versions: Record<string, unknown> = {
        '1.0.0': {
          name: 'example-reg-cli',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          exports: './index.js',
          dist: {
            shasum: sha(v1Bytes),
            tarball: `${origin}/tarballs/example-reg-cli-1.0.0.tgz`,
          },
        },
      };
      if (publishV2) {
        versions['1.1.0'] = {
          name: 'example-reg-cli',
          version: '1.1.0',
          type: 'module',
          main: './index.js',
          exports: './index.js',
          dist: {
            shasum: sha(v2Bytes),
            tarball: `${origin}/tarballs/example-reg-cli-1.1.0.tgz`,
          },
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'example-reg-cli',
          'dist-tags': { latest: publishV2 ? '1.1.0' : '1.0.0' },
          versions,
        }),
      );
      return;
    }
    if (url === '/tarballs/example-reg-cli-1.0.0.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(v1Bytes);
      return;
    }
    if (url === '/tarballs/example-reg-cli-1.1.0.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(v2Bytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  registryServer.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });

  await new Promise<void>((resolveListen) => registryServer.listen(0, '127.0.0.1', resolveListen));
  const regPort = (registryServer.address() as { port: number }).port;
  const registryUrl = `http://127.0.0.1:${regPort}/`;

  // Also launch a real local Pier Hub so we can prove CLI-only plugin suppresses daemon restart prompt
  // while server-bearing plugin DOES emit it!
  const hub = await createPierHub({ stateDir });
  const hubBaseUrl = await hub.listen();
  const hubPort = new URL(hubBaseUrl).port;

  t.after(async () => {
    for (const sock of openSockets) sock.destroy();
    await new Promise<void>((r) => registryServer.close(() => r()));
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: hubPort,
    npm_config_cache: npmCache,
    npm_config_fetch_retries: '0',
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  // 1. Redaction unit check
  const redacted = redactSecrets(
    'http://alice:TopSecretPass99@reg.example/pkg Authorization: Bearer abcdef123456 _authToken=npm_1234567890abcdef?token=xyz999',
  );
  assert.doesNotMatch(redacted, /TopSecretPass99|abcdef123456|npm_1234567890abcdef|xyz999/);

  // 2. 401/403 auth failure: clearly classified AND credentials redacted
  const authFail = await runCli(
    [
      'plugin',
      'add',
      'pkg-auth',
      '--registry',
      `http://user:MySecretPassword42@127.0.0.1:${regPort}/`,
    ],
    env,
  );
  assert.notEqual(authFail.exitCode, 0);
  assert.match(authFail.stderr, /401\/403|authentication failed/i);
  assert.doesNotMatch(
    authFail.stderr,
    /MySecretPassword42|super-secret-bearer-token-9999|npm_secretToken1234567890/,
  );

  // 3. 404 package not found
  const notFoundFail = await runCli(
    ['plugin', 'add', 'pkg-missing', '--registry', registryUrl],
    env,
  );
  assert.notEqual(notFoundFail.exitCode, 0);
  assert.match(notFoundFail.stderr, /404|not found/i);

  // 4. Network timeout
  const timeoutFail = await runCli(['plugin', 'add', 'pkg-timeout', '--registry', registryUrl], {
    ...env,
    PIER_PLUGIN_INSTALL_TIMEOUT_MS: '800',
  });
  assert.notEqual(timeoutFail.exitCode, 0);
  assert.match(timeoutFail.stderr, /timeout|unreachable/i);

  // 5. Successful install from private registry (pure CLI plugin):
  // - persists `registry`, `commands`, `hasServer: false`, `hasWeb: false`
  // - returns `restartRequired: false` and emits NO restart prompt even though Hub is live!
  const addV1 = await runCli(['plugin', 'add', 'example-reg-cli', '--registry', registryUrl], env);
  assert.equal(addV1.exitCode, 0, addV1.stderr);
  const addV1Json = JSON.parse(addV1.stdout) as {
    restartRequired: boolean;
    added: Array<{ id: string; registry?: string; commands?: string[] }>;
  };
  assert.equal(addV1Json.restartRequired, false);
  assert.equal(addV1Json.added[0].registry, registryUrl);
  assert.deepEqual(addV1Json.added[0].commands, ['reg-demo']);
  assert.doesNotMatch(addV1.stderr, /pier connect --restart/);

  const v1Run = await runCli(['reg-demo'], env);
  assert.equal(v1Run.exitCode, 0, v1Run.stderr);
  assert.deepEqual(JSON.parse(v1Run.stdout), { version: '1.0.0' });

  const installDirsAfterV1 = (await readdir(join(stateDir, 'plugin-packages'))).filter((n) =>
    n.startsWith('install-'),
  );
  assert.equal(installDirsAfterV1.length, 1);

  // 6. Upgrade WITHOUT `--registry` reuses saved `registry` and reclaims old `install-*` dir!
  publishV2 = true;
  const hitsBeforeUpgrade = registryHitCount;
  const upgradeRes = await runCli(['plugin', 'add', 'example-reg-cli', '--upgrade'], env);
  assert.equal(upgradeRes.exitCode, 0, upgradeRes.stderr);
  assert.ok(registryHitCount > hitsBeforeUpgrade, 'upgrade must query persisted private registry');
  const upgradeJson = JSON.parse(upgradeRes.stdout) as {
    restartRequired: boolean;
    cleanedInstallDirs?: string[];
    added: Array<{ registry?: string }>;
  };
  assert.equal(upgradeJson.restartRequired, false);
  assert.equal(upgradeJson.added[0].registry, registryUrl);
  assert.equal(upgradeJson.cleanedInstallDirs?.length, 1);

  const installDirsAfterUpgrade = (await readdir(join(stateDir, 'plugin-packages'))).filter((n) =>
    n.startsWith('install-'),
  );
  assert.equal(installDirsAfterUpgrade.length, 1);
  assert.notEqual(installDirsAfterUpgrade[0], installDirsAfterV1[0]);

  const v2Run = await runCli(['reg-demo'], env);
  assert.equal(v2Run.exitCode, 0, v2Run.stderr);
  assert.deepEqual(JSON.parse(v2Run.stdout), { version: '1.1.0' });

  // 7. Remove pure CLI plugin: `restartRequired: false`, no restart hint, and cleans up install-* dir!
  const removeCliRes = await runCli(['plugin', 'remove', 'example-reg-cli'], env);
  assert.equal(removeCliRes.exitCode, 0, removeCliRes.stderr);
  const removeCliJson = JSON.parse(removeCliRes.stdout) as {
    restartRequired: boolean;
    cleanedInstallDirs?: string[];
  };
  assert.equal(removeCliJson.restartRequired, false);
  assert.doesNotMatch(removeCliRes.stderr, /pier connect --restart/);
  assert.equal(removeCliJson.cleanedInstallDirs?.length, 1);
  const installDirsAfterRm = (await readdir(join(stateDir, 'plugin-packages'))).filter((n) =>
    n.startsWith('install-'),
  );
  assert.equal(installDirsAfterRm.length, 0);

  // 8. Server plugin DOES set `restartRequired: true` and emit restart hint when daemon is live
  const srvPlugin = join(root, 'server-plugin.mjs');
  await writeFile(
    srvPlugin,
    `export default { protocolVersion: 1, id: 'srv-demo', name: 'Server Demo', server() {} };\n`,
  );
  const addSrv = await runCli(['plugin', 'add', srvPlugin], env);
  assert.equal(addSrv.exitCode, 0, addSrv.stderr);
  assert.equal(JSON.parse(addSrv.stdout).restartRequired, true);
  assert.match(addSrv.stderr, /pier connect --restart/);

  const rmSrv = await runCli(['plugin', 'remove', 'srv-demo'], env);
  assert.equal(rmSrv.exitCode, 0, rmSrv.stderr);
  assert.equal(JSON.parse(rmSrv.stdout).restartRequired, true);
  assert.match(rmSrv.stderr, /pier connect --restart/);
});

test('CLI lazy loading avoids importing unrelated plugins and fault isolation protects core commands and healthy plugins', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-lazy-fault-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const importLog = join(root, 'imports.log');
  await mkdir(homeDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const alphaPath = join(root, 'alpha.mjs');
  await writeFile(
    alphaPath,
    `import { appendFileSync } from 'node:fs';
if (process.env.TEST_IMPORT_LOG) appendFileSync(process.env.TEST_IMPORT_LOG, 'alpha\\n');
export default {
  protocolVersion: 1,
  id: 'alpha-cli',
  name: 'Alpha CLI',
  cli({ program, output }) {
    program.command('alpha-cmd').alias('ac').action(() => output({ plugin: 'alpha' }));
  },
};\n`,
  );

  const betaPath = join(root, 'beta.mjs');
  await writeFile(
    betaPath,
    `import { appendFileSync } from 'node:fs';
if (process.env.TEST_IMPORT_LOG) appendFileSync(process.env.TEST_IMPORT_LOG, 'beta\\n');
export default {
  protocolVersion: 1,
  id: 'beta-cli',
  name: 'Beta CLI',
  cli({ program, output }) {
    program.command('beta-cmd').action(() => output({ plugin: 'beta' }));
  },
};\n`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: '1',
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  assert.equal((await runCli(['plugin', 'add', alphaPath, betaPath], env)).exitCode, 0);

  // Verify commands cached in plugins.json (including alias!)
  const manifest = JSON.parse(await readFile(join(stateDir, 'plugins.json'), 'utf8')) as Array<{
    id: string;
    commands?: string[];
  }>;
  assert.deepEqual(manifest.find((e) => e.id === 'alpha-cli')?.commands, ['ac', 'alpha-cmd']);
  assert.deepEqual(manifest.find((e) => e.id === 'beta-cli')?.commands, ['beta-cmd']);

  // 1. Built-in command `pier status` imports ZERO plugins
  const envWithLog = { ...env, TEST_IMPORT_LOG: importLog };
  const statusRes = await runCli(['status'], envWithLog);
  assert.equal(statusRes.exitCode, 0, statusRes.stderr);
  assert.equal(existsSync(importLog), false, 'built-in command must import zero plugins');

  // 2. Calling `pier alpha-cmd` imports ONLY alpha (beta is NOT imported)
  const alphaRes = await runCli(['alpha-cmd'], envWithLog);
  assert.equal(alphaRes.exitCode, 0, alphaRes.stderr);
  assert.deepEqual(JSON.parse(alphaRes.stdout), { plugin: 'alpha' });
  assert.equal((await readFile(importLog, 'utf8')).trim(), 'alpha');

  // 3. Calling alias `pier ac` also lazy-loads ONLY alpha
  await rm(importLog, { force: true });
  const aliasRes = await runCli(['ac'], envWithLog);
  assert.equal(aliasRes.exitCode, 0, aliasRes.stderr);
  assert.deepEqual(JSON.parse(aliasRes.stdout), { plugin: 'alpha' });
  assert.equal((await readFile(importLog, 'utf8')).trim(), 'alpha');

  // 4. `pier --help` loads both plugins
  await rm(importLog, { force: true });
  const helpRes = await runCli(['--help'], envWithLog);
  assert.equal(helpRes.exitCode, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /alpha-cmd/);
  assert.match(helpRes.stdout, /beta-cmd/);
  assert.deepEqual((await readFile(importLog, 'utf8')).trim().split('\n').sort(), [
    'alpha',
    'beta',
  ]);

  // 5. Legacy entry missing `commands` gracefully falls back to full load
  await rm(importLog, { force: true });
  const legacyManifest = manifest.map((item) =>
    item.id === 'beta-cli' ? { id: item.id, module: betaPath, source: betaPath } : item,
  );
  await writeFile(join(stateDir, 'plugins.json'), JSON.stringify(legacyManifest, null, 2));
  const fallbackRes = await runCli(['beta-cmd'], envWithLog);
  assert.equal(fallbackRes.exitCode, 0, fallbackRes.stderr);
  assert.deepEqual(JSON.parse(fallbackRes.stdout), { plugin: 'beta' });
  assert.deepEqual((await readFile(importLog, 'utf8')).trim().split('\n').sort(), [
    'alpha',
    'beta',
  ]);

  // Re-add beta so commands cache is restored, then test single-plugin fault isolation!
  assert.equal((await runCli(['plugin', 'add', betaPath], env)).exitCode, 0);

  // Break betaPath (syntax/import error) AND add a third plugin whose cli() throws after partial registration
  const crashInitPath = join(root, 'crash-init.mjs');
  await writeFile(
    crashInitPath,
    `export default {
  protocolVersion: 1,
  id: 'crash-init',
  name: 'Crash Init',
  cli({ program }) {
    program.command('crash-cmd');
    if (process.env.TRIGGER_CLI_CRASH === '1') {
      throw new Error('simulated cli init failure');
    }
  },
};\n`,
  );
  assert.equal((await runCli(['plugin', 'add', crashInitPath], env)).exitCode, 0);

  // Corrupt betaPath so dynamic import() fails
  await writeFile(betaPath, 'export default {{{ BROKEN SYNTAX;\n');
  const faultEnv = { ...env, TRIGGER_CLI_CRASH: '1' };

  // `pier --help` MUST still exit 0, warn to stderr, keep healthy `alpha-cmd`, and roll back `crash-cmd`
  const isolatedHelp = await runCli(['--help'], faultEnv);
  assert.equal(isolatedHelp.exitCode, 0, isolatedHelp.stderr);
  assert.match(isolatedHelp.stdout, /alpha-cmd/);
  assert.doesNotMatch(isolatedHelp.stdout, /crash-cmd/);
  assert.match(isolatedHelp.stderr, /beta-cli/);
  assert.match(isolatedHelp.stderr, /simulated cli init failure/);

  // `pier status` and healthy `pier alpha-cmd` are completely unaffected
  assert.equal((await runCli(['status'], faultEnv)).exitCode, 0);
  const healthyAfterFault = await runCli(['alpha-cmd'], faultEnv);
  assert.equal(healthyAfterFault.exitCode, 0, healthyAfterFault.stderr);
  assert.deepEqual(JSON.parse(healthyAfterFault.stdout), { plugin: 'alpha' });

  // Invoking broken plugins' own commands MUST fail with non-zero exit code and clear diagnostics
  const brokenImportCall = await runCli(['beta-cmd'], faultEnv);
  assert.notEqual(brokenImportCall.exitCode, 0);
  assert.match(brokenImportCall.stderr, /Cannot load PierPlugin/);

  const brokenInitCall = await runCli(['crash-cmd'], faultEnv);
  assert.notEqual(brokenInitCall.exitCode, 0);
  assert.match(brokenInitCall.stderr, /simulated cli init failure/);
});

test('semantic exit codes with PierPluginCliError and pluginDataDir isolation (0700 + anti-traversal)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-exit-data-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  await mkdir(homeDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // Direct unit check on ensurePluginDataDir traversal protection & 0700 permissions
  for (const badId of ['../escape', 'a/b', 'a\\b', '.', '..', '', 'UpperCase']) {
    assert.throws(() => ensurePluginDataDir(stateDir, badId), /Invalid plugin ID/);
  }
  const directDir = ensurePluginDataDir(stateDir, 'sample-direct');
  assert.equal(directDir, join(stateDir, 'plugin-data', 'sample-direct'));
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(stateDir, 'plugin-data'))).mode & 0o777, 0o700);
    assert.equal((await stat(directDir)).mode & 0o777, 0o700);
  } else assert.ok((await stat(directDir)).isDirectory());

  // Verify PierPluginCliError Symbol.hasInstance contract
  const sampleErr = new PierPluginCliError('guard_blocked', 'Needs approval', {
    exitCode: 10,
    recoverable: true,
    hint: 'Pass --confirm',
    details: { step: 2 },
  });
  assert.ok(sampleErr instanceof PierPluginCliError);
  assert.equal(sampleErr.exitCode, 10);

  // End-to-end CLI plugin testing PierPluginCliError, structural error object, and ctx.pluginDataDir
  const pluginPath = join(root, 'semantic-plugin.mjs');
  await writeFile(
    pluginPath,
    `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PierPluginCliError } from ${JSON.stringify(pluginCorePath)};

export default {
  protocolVersion: 1,
  id: 'semantic-cli',
  name: 'Semantic CLI',
  cli({ program, output, pluginDataDir }) {
    const cmd = program.command('semantic');
    cmd.command('guard').action(() => {
      throw new PierPluginCliError('guard_blocked', 'Confirmation required before executing', {
        exitCode: 10,
        recoverable: true,
        hint: 'Re-run with --confirm',
        details: { resource: 'demo-item' },
      });
    });
    cmd.command('auth-expired').action(() => {
      throw Object.assign(new Error('Session token expired'), {
        code: 'auth_expired',
        exitCode: 3,
        recoverable: true,
        hint: 'Run semantic login',
      });
    });
    cmd.command('bad-args').action(() => {
      throw { code: 'invalid_input', message: 'Missing required flag', exitCode: 2 };
    });
    cmd.command('store').action(() => {
      const dir = pluginDataDir('semantic-cli');
      const file = join(dir, 'cache.json');
      writeFileSync(file, JSON.stringify({ cached: true }), { mode: 0o600 });
      output({ dir, file });
    });
    cmd.command('escape').action(() => {
      pluginDataDir('../outside');
    });
  },
};\n`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  assert.equal((await runCli(['plugin', 'add', pluginPath], env)).exitCode, 0);

  // 1. PierPluginCliError preserves exitCode 10 & structured JSON stderr
  const guardRes = await runCli(['semantic', 'guard'], env);
  assert.equal(guardRes.exitCode, 10);
  const guardErr = JSON.parse(guardRes.stderr.trim()) as {
    code: string;
    message: string;
    exitCode: number;
    recoverable: boolean;
    hint: string;
    details: { resource: string };
  };
  assert.deepEqual(guardErr, {
    code: 'guard_blocked',
    message: 'Confirmation required before executing',
    exitCode: 10,
    recoverable: true,
    hint: 'Re-run with --confirm',
    details: { resource: 'demo-item' },
  });

  // 2. Structurally compatible Error object preserves exitCode 3
  const authRes = await runCli(['semantic', 'auth-expired'], env);
  assert.equal(authRes.exitCode, 3);
  const authErr = JSON.parse(authRes.stderr.trim());
  assert.equal(authErr.code, 'auth_expired');
  assert.equal(authErr.exitCode, 3);
  assert.equal(authErr.recoverable, true);
  assert.equal(authErr.hint, 'Run semantic login');

  // 3. Plain object with code + exitCode preserves exitCode 2
  const badArgsRes = await runCli(['semantic', 'bad-args'], env);
  assert.equal(badArgsRes.exitCode, 2);
  const badArgsErr = JSON.parse(badArgsRes.stderr.trim());
  assert.equal(badArgsErr.code, 'invalid_input');
  assert.equal(badArgsErr.exitCode, 2);

  // 4. ctx.pluginDataDir creates 0700 isolated directory and never pollutes plugins.json
  const storeRes = await runCli(['semantic', 'store'], env);
  assert.equal(storeRes.exitCode, 0, storeRes.stderr);
  const storeOut = JSON.parse(storeRes.stdout) as { dir: string; file: string };
  assert.equal(storeOut.dir, join(stateDir, 'plugin-data', 'semantic-cli'));
  if (process.platform !== 'win32') assert.equal((await stat(storeOut.dir)).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(await readFile(storeOut.file, 'utf8')), { cached: true });
  const pluginsJsonRaw = await readFile(join(stateDir, 'plugins.json'), 'utf8');
  assert.doesNotMatch(pluginsJsonRaw, /cache\.json/);

  // 5. ctx.pluginDataDir rejects traversal inside CLI command
  const escapeRes = await runCli(['semantic', 'escape'], env);
  assert.equal(escapeRes.exitCode, 1);
  assert.match(escapeRes.stderr, /Invalid plugin ID/);
});

test('plugin add strictly rejects invalid skills body/node hook and records hasNode for restartRequired', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-strict-add-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  await mkdir(homeDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  const badBodyPlugin = join(root, 'bad-body.mjs');
  await writeFile(
    badBodyPlugin,
    `export default {
  protocolVersion: 1,
  id: 'bad-body',
  name: 'Bad Body',
  skills: [{ name: 'bad-body-skill', description: 'Invalid body type', body: 123 }],
};\n`,
  );
  const badBodyRes = await runCli(['plugin', 'add', badBodyPlugin], env);
  assert.notEqual(badBodyRes.exitCode, 0);
  assert.match(badBodyRes.stderr, /Invalid plugin skill bundle body/);

  const badAsyncBodyPlugin = join(root, 'bad-async-body.mjs');
  await writeFile(
    badAsyncBodyPlugin,
    `export default {
  protocolVersion: 1,
  id: 'bad-async-body',
  name: 'Bad Async Body',
  skills: () => [{ name: 'async-skill', description: 'Non-string resolved body', body: () => null }],
};\n`,
  );
  const badAsyncRes = await runCli(['plugin', 'add', badAsyncBodyPlugin], env);
  assert.notEqual(badAsyncRes.exitCode, 0);
  assert.match(badAsyncRes.stderr, /must resolve to a string/);

  const badNodePlugin = join(root, 'bad-node-hook.mjs');
  await writeFile(
    badNodePlugin,
    `export default {
  protocolVersion: 1,
  id: 'bad-node-hook',
  name: 'Bad Node Hook',
  node: 'not-a-function',
};\n`,
  );
  const badNodeRes = await runCli(['plugin', 'add', badNodePlugin], env);
  assert.notEqual(badNodeRes.exitCode, 0);
  assert.match(badNodeRes.stderr, /Invalid PierPlugin v1 export/);

  // Nothing invalid should have been persisted to plugins.json.
  assert.equal(existsSync(join(stateDir, 'plugins.json')), false);

  // A node()-only plugin persists hasNode: true and sets restartRequired: true on add and remove.
  const nodeOnlyPlugin = join(root, 'node-only.mjs');
  await writeFile(
    nodeOnlyPlugin,
    `export default {
  protocolVersion: 1,
  id: 'node-only-demo',
  name: 'Node Only Demo',
  node(host) {
    host.registerMethod('ping', () => ({ ok: true }));
  },
};\n`,
  );
  const addNodeRes = await runCli(['plugin', 'add', nodeOnlyPlugin], env);
  assert.equal(addNodeRes.exitCode, 0, addNodeRes.stderr);
  const addNodeJson = JSON.parse(addNodeRes.stdout) as {
    restartRequired: boolean;
    added: Array<{ id: string; hasServer: boolean; hasWeb: boolean; hasNode: boolean }>;
  };
  assert.equal(addNodeJson.restartRequired, true);
  assert.equal(addNodeJson.added[0].hasServer, false);
  assert.equal(addNodeJson.added[0].hasWeb, false);
  assert.equal(addNodeJson.added[0].hasNode, true);

  const rmNodeRes = await runCli(['plugin', 'remove', 'node-only-demo'], env);
  assert.equal(rmNodeRes.exitCode, 0, rmNodeRes.stderr);
  assert.equal(JSON.parse(rmNodeRes.stdout).restartRequired, true);
});

test('matters plugin exports standalone pier-matters skill, keeps composed ai-pier/SKILL.md under 46KB, and matches actual CLI subcommands', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-skill-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  await mkdir(join(homeDir, '.agents'), { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const {
    mattersPlugin,
    mattersSkillBundles,
    mattersSkillDescription,
    mattersSkillSummary,
    matterTools,
    parseSkillFrontmatterDescription,
  } = await import('../plugins/matters/src/index.ts');

  // 1. Single source of truth, compact description budget (<= 380 chars), and frontmatter parser edge cases.
  assert.equal(mattersPlugin.skillSummary, mattersSkillSummary);
  assert.equal(mattersSkillBundles.length, 1);
  assert.equal(mattersSkillBundles[0]!.name, 'pier-matters');
  assert.equal(mattersSkillBundles[0]!.description, mattersSkillDescription);
  assert.ok(
    mattersSkillDescription.length <= 380,
    `pier-matters description must stay <= 380 chars to minimize context tax, got ${mattersSkillDescription.length}`,
  );
  assert.equal(
    parseSkillFrontmatterDescription(
      "---\nname: demo\ndescription: 'It''s a ''quoted'' skill' # trailing\n---\nbody",
    ),
    "It's a 'quoted' skill",
  );
  assert.equal(
    parseSkillFrontmatterDescription(
      '---\nname: demo\ndescription: "Escaped \\"quote\\" ok" # note\n---\nbody',
    ),
    'Escaped "quote" ok',
  );
  assert.equal(
    parseSkillFrontmatterDescription(
      '---\nname: demo\ndescription: Plain unquoted value # comment\n---\nbody',
    ),
    'Plain unquoted value',
  );
  assert.throws(
    () => parseSkillFrontmatterDescription('---\nname: demo\n---\nbody'),
    /Missing frontmatter description/,
  );
  assert.equal(
    existsSync(resolve('plugins/matters/SKILL.md')),
    false,
    'legacy duplicate SKILL.md removed',
  );
  assert.equal(
    existsSync(resolve('plugins/matters/skills/pier-matters/SKILL.md')),
    true,
    'canonical standalone SKILL.md exists',
  );

  // 2. Register all built-in official plugins and materialize skills into ~/.agents/skills.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: '1',
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  const builtinEntries = [
    resolve('plugins/matters/src/index.ts'),
    resolve('plugins/terminal/src/index.ts'),
    resolve('plugins/preview/src/index.ts'),
    resolve('plugins/files/src/index.ts'),
    resolve('plugins/git/src/index.ts'),
    resolve('plugins/screen/src/index.ts'),
    resolve('plugins/cron/src/index.ts'),
    resolve('plugins/usage/src/index.ts'),
    resolve('plugins/notify/src/index.ts'),
    resolve('plugins/sync/src/index.ts'),
  ];
  const addRes = await runCli(['plugin', 'add', ...builtinEntries], env);
  assert.equal(addRes.exitCode, 0, addRes.stderr);

  const installRes = await runCli(['skill', 'install', '--target', 'agents'], env);
  assert.equal(installRes.exitCode, 0, installRes.stderr);

  const coreSkillPath = join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md');
  const mattersSkillPath = join(homeDir, '.agents', 'skills', 'pier-matters', 'SKILL.md');
  assert.equal(existsSync(coreSkillPath), true, 'ai-pier/SKILL.md must be installed');
  assert.equal(existsSync(mattersSkillPath), true, 'pier-matters/SKILL.md must be installed');

  // 3. Composed ai-pier/SKILL.md stays plugin-neutral in frontmatter, embeds compact summary, and stays < 46KB.
  const coreSkill = await readFile(coreSkillPath, 'utf8');
  const coreFrontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(coreSkill)?.[1] ?? '';
  assert.doesNotMatch(
    coreFrontmatter,
    /pier-matters|Matter\b/i,
    'core ai-pier frontmatter description must remain plugin-neutral',
  );
  const coreBytes = Buffer.byteLength(coreSkill, 'utf8');
  assert.ok(
    coreBytes < 46_080,
    `composed ai-pier/SKILL.md with all built-in plugins must be < 46080 bytes, got ${coreBytes}`,
  );
  assert.match(coreSkill, /Read standalone skill `pier-matters`/);
  assert.match(coreSkill, /pier-matters/);
  assert.doesNotMatch(coreSkill, /Playbook 0: Zero-Friction Bootstrap/);

  // 4. Standalone pier-matters/SKILL.md contains managed marker, compact 5-domain triggers + scope boundary,
  //    Playbook 0 first-turn actionability, accurate self-ID lookup, and list return-shape distinction.
  const mattersSkill = await readFile(mattersSkillPath, 'utf8');
  assert.match(mattersSkill, /^---\nname: pier-matters\ndescription: /);
  assert.match(mattersSkill, /<!-- pier-managed-skill: plugin=matters@/);
  for (const pattern of [
    /start matters & act as coordinator/i,
    /建事项\/当主控\/统筹/,
    /dispatch & review child sessions\/worktrees/i,
    /派子会话\/验收/,
    /inherited shared memory & grouping/i,
    /共享记忆\/归组/,
    /escalate\/hand over/i,
    /拍板\/交接/,
    /skip for single-turn Q&A\/coding or external todo\/kanban apps/i,
    /Do NOT merely agree verbally/,
    /PIER_SESSION_ID/,
    /sessions_find/,
    /pier find/,
    /pier resolve --agent/,
    /pier matter list --parent root/,
    /bare \*\*array\*\*/i,
    /workspace snapshot \*\*object\*\*/i,
    /--ref-session <failedSessionId>/,
  ]) {
    assert.match(mattersSkill, pattern, `pier-matters/SKILL.md must match ${pattern}`);
  }
  assert.match(
    mattersSkill,
    /pier list --cwd/,
    'pier-matters/SKILL.md should document the supported `pier list --cwd` filter',
  );

  // 5. Every `pier matter <subcommand>` in both pier-matters/SKILL.md and mattersSkillSummary must exist in
  //    real `pier matter --help`, and every MCP tool named in mattersSkillSummary must exist in matterTools.
  const matterHelpRes = await runCli(['matter', '--help'], env);
  assert.equal(matterHelpRes.exitCode, 0, matterHelpRes.stderr);
  const commandsSection = matterHelpRes.stdout.split(/\r?\nCommands:\r?\n/)[1] ?? '';
  const registeredSubcommands = new Set<string>();
  for (const line of commandsSection.split(/\r?\n/)) {
    const match = /^\s{2}([a-z][a-z-]*(?:\|[a-z][a-z-]*)*)\b/.exec(line);
    if (match) {
      for (const name of match[1]!.split('|')) registeredSubcommands.add(name);
    }
  }
  assert.ok(
    registeredSubcommands.size >= 15,
    'expected comprehensive registered pier matter subcommands',
  );
  const mentionedSubcommands = new Set<string>();
  for (const match of mattersSkill.matchAll(/\bpier matter ([a-z][a-z-]*)\b/g)) {
    mentionedSubcommands.add(match[1]!);
  }
  assert.ok(
    mentionedSubcommands.size >= 15,
    'expected comprehensive pier matter commands in skill',
  );
  for (const sub of mentionedSubcommands) {
    assert.ok(
      registeredSubcommands.has(sub),
      `pier-matters/SKILL.md references unknown subcommand \`pier matter ${sub}\``,
    );
  }
  const summaryPipeMatch = /`pier matter ([a-z|-]+)`/.exec(mattersSkillSummary);
  assert.ok(summaryPipeMatch, 'mattersSkillSummary must list pier matter subcommands');
  for (const sub of summaryPipeMatch[1]!.split('|')) {
    assert.ok(
      registeredSubcommands.has(sub),
      `mattersSkillSummary references unknown subcommand \`pier matter ${sub}\``,
    );
  }
  const registeredTools = new Set(matterTools.map((tool) => tool.name));
  const summaryTools = [...mattersSkillSummary.matchAll(/\b(matters?_[a-z_]+)\b/g)].map(
    (match) => match[1]!,
  );
  assert.ok(summaryTools.length >= 4, 'mattersSkillSummary must list core matter MCP tools');
  for (const toolName of summaryTools) {
    assert.ok(
      registeredTools.has(toolName),
      `mattersSkillSummary references unknown MCP tool \`${toolName}\``,
    );
  }
});

test('upgrading or removing a server/web plugin preserves its install-* directory until daemon boot sweeps unused dirs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-hot-upgrade-preserve-'));
  const stateDir = join(root, 'state');
  const pkgV1Dir = join(root, 'web-v1');
  const pkgV2Dir = join(root, 'web-v2');
  const tgzV1 = join(root, 'example-web-1.0.0.tgz');
  const tgzV2 = join(root, 'example-web-1.1.0.tgz');
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeWebPkg = async (dir: string, version: string, outTgz: string) => {
    await mkdir(join(dir, 'web'), { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'example-hot-web', version, type: 'module', main: './index.js' }),
    );
    await writeFile(
      join(dir, 'web', 'entry.js'),
      `export function register() { return '${version}'; }\n`,
    );
    await writeFile(
      join(dir, 'index.js'),
      `import { fileURLToPath } from 'node:url';\nexport default { protocolVersion: 1, id: 'hot-web', name: 'Hot Web', version: '${version}', web: { entryFile: fileURLToPath(new URL('./web/entry.js', import.meta.url)) } };\n`,
    );
    await execFileAsync('tar', [
      '-czf',
      outTgz,
      '-C',
      dir,
      '--transform',
      's|^\\./|package/|',
      '.',
    ]);
  };
  await writeWebPkg(pkgV1Dir, '1.0.0', tgzV1);
  await writeWebPkg(pkgV2Dir, '1.1.0', tgzV2);

  let publishV2 = false;
  const { createServer } = await import('node:http');
  const registry = createServer(async (req, res) => {
    const port = (registry.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    if (req.url === '/example-hot-web') {
      const versions: Record<string, unknown> = {
        '1.0.0': {
          name: 'example-hot-web',
          version: '1.0.0',
          dist: { tarball: `${base}/tarballs/1.0.0.tgz` },
        },
      };
      if (publishV2) {
        versions['1.1.0'] = {
          name: 'example-hot-web',
          version: '1.1.0',
          dist: { tarball: `${base}/tarballs/1.1.0.tgz` },
        };
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name: 'example-hot-web',
          'dist-tags': { latest: publishV2 ? '1.1.0' : '1.0.0' },
          versions,
        }),
      );
      return;
    }
    if (req.url === '/tarballs/1.0.0.tgz' || req.url === '/tarballs/1.1.0.tgz') {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(await readFile(req.url.includes('1.1.0') ? tgzV2 : tgzV1));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise<void>((resolveReady) => registry.listen(0, '127.0.0.1', resolveReady));
  t.after(() => new Promise<void>((resolveClose) => registry.close(() => resolveClose())));
  const registryUrl = `http://127.0.0.1:${(registry.address() as { port: number }).port}/`;
  const env = { ...process.env, PIER_STATE_DIR: stateDir };

  const addV1 = await runCli(['plugin', 'add', 'example-hot-web', '--registry', registryUrl], env);
  assert.equal(addV1.exitCode, 0, addV1.stderr);
  const dirsAfterV1 = (await readdir(join(stateDir, 'plugin-packages'))).filter((n) =>
    n.startsWith('install-'),
  );
  assert.equal(dirsAfterV1.length, 1);
  const oldEntryPath = join(
    stateDir,
    'plugin-packages',
    dirsAfterV1[0]!,
    'node_modules',
    'example-hot-web',
    'web',
    'entry.js',
  );

  // Upgrade web plugin (restartRequired: true): old install-* dir MUST stay readable on disk!
  publishV2 = true;
  const upgrade = await runCli(['plugin', 'add', 'example-hot-web', '--upgrade'], env);
  assert.equal(upgrade.exitCode, 0, upgrade.stderr);
  const upgradeJson = JSON.parse(upgrade.stdout) as {
    restartRequired: boolean;
    cleanedInstallDirs?: string[];
  };
  assert.equal(upgradeJson.restartRequired, true);
  assert.equal(upgradeJson.cleanedInstallDirs, undefined);
  assert.match(await readFile(oldEntryPath, 'utf8'), /1\.0\.0/);

  const dirsAfterUpgrade = (await readdir(join(stateDir, 'plugin-packages'))).filter((n) =>
    n.startsWith('install-'),
  );
  assert.equal(dirsAfterUpgrade.length, 2);

  // Daemon boot sweeps stale install-* dirs cleanly after loading the active manifest.
  const { cleanupUnusedPluginInstallDirs } = await import('../apps/daemon/src/plugins.ts');
  const swept = await cleanupUnusedPluginInstallDirs(stateDir, env);
  assert.equal(swept.length, 1);
  const dirsAfterSweep = (await readdir(join(stateDir, 'plugin-packages'))).filter((n) =>
    n.startsWith('install-'),
  );
  assert.equal(dirsAfterSweep.length, 1);
  assert.notEqual(dirsAfterSweep[0], dirsAfterV1[0]);
});

test('sendCompressedPluginAsset maps missing asset ENOENT/ENOTDIR to 404 with no-store instead of 500', async () => {
  const { readPluginAssetMeta, sendCompressedPluginAsset } =
    await import('../apps/daemon/src/server/plugin-asset-cache.ts');
  const { PierError } = await import('../packages/core/src/index.ts');

  const dir = await mkdtemp(join(tmpdir(), 'pier-asset-enoent-'));
  const filePath = join(dir, 'entry.js');
  await writeFile(filePath, 'export const version = 1;\n', 'utf8');

  const metaBefore = await readPluginAssetMeta(filePath);
  assert.ok(metaBefore?.hash);

  await rm(filePath, { force: true });

  const headers = new Map<string, string>();
  const fakeReq = {
    headers: { 'accept-encoding': 'gzip, br' },
    query: { v: metaBefore.hash },
  } as unknown as Parameters<typeof sendCompressedPluginAsset>[0];
  const fakeReply = {
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    header(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return fakeReply;
    },
    type() {
      return fakeReply;
    },
    code() {
      return fakeReply;
    },
    send() {
      return fakeReply;
    },
  } as unknown as Parameters<typeof sendCompressedPluginAsset>[1];

  await assert.rejects(
    () => sendCompressedPluginAsset(fakeReq, fakeReply, filePath, 'text/javascript; charset=utf-8'),
    (err: unknown) => err instanceof PierError && err.code === 'not_found' && err.status === 404,
  );
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.equal(await readPluginAssetMeta(filePath), undefined);

  await rm(dir, { recursive: true, force: true });
});
