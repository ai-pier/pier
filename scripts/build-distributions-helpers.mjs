import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';

export const repoMeta = (directory) => ({
  repository: { type: 'git', url: 'https://github.com/ai-pier/pier.git', directory },
  homepage: 'https://github.com/ai-pier/pier#readme',
  bugs: { url: 'https://github.com/ai-pier/pier/issues' },
});

export function runSync(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}

export function runAsync(command, args, cwd, env = process.env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolvePromise();
      else
        reject(
          new Error(
            `${command} ${args.join(' ')} exited with ${code !== null ? `status ${code}` : `signal ${signal}`}`,
          ),
        );
    });
  });
}

/**
 * Execute async tasks with bounded concurrency, fail-closed: the first error
 * stops scheduling new tasks and rejects once active workers settle.
 */
export async function runBounded(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError;

  async function loop() {
    while (!firstError) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!firstError) firstError = error;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => loop()));
  if (firstError) throw firstError;
  return results;
}

export async function readPluginWebInputs(targetRoot, dir) {
  const inputsPath = join(targetRoot, 'dist/web-inputs.json');
  const webDir = join(targetRoot, 'dist/web');
  if (!existsSync(inputsPath) || !existsSync(webDir)) {
    throw new Error(
      `Missing built web assets in ${dir}/dist/. Run \`pnpm --filter "./plugins/*" build\` first (or use \`pnpm pack:local\`).`,
    );
  }
  return JSON.parse(await readFile(inputsPath, 'utf8'));
}

export async function includeNotices(inputs, baseDir, targetDir) {
  const roots = new Set();
  for (const item of inputs) {
    const path = await realpath(resolve(baseDir, item));
    const offset = path.lastIndexOf(sep + 'node_modules' + sep);
    if (offset < 0) continue;
    const start = offset + (sep + 'node_modules' + sep).length;
    const parts = path.slice(start).split(sep);
    roots.add(join(path.slice(0, start), ...parts.slice(0, parts[0].startsWith('@') ? 2 : 1)));
  }
  for (const dir of roots) {
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const notices = (await readdir(dir, { withFileTypes: true })).filter(
      (f) => f.isFile() && /^(?:licen[cs]e|copying|notice)(?:$|[._-])/i.test(f.name),
    );
    if (notices.length) {
      const out = join(
        targetDir,
        'licenses',
        'dependencies',
        manifest.name.replace('/', '+') + '-' + manifest.version,
      );
      await mkdir(out, { recursive: true });
      for (const file of notices) await copyFile(join(dir, file.name), join(out, file.name));
    }
  }
}

export const OFFICIAL_SIMPLE_PLUGINS = [
  {
    id: 'terminal',
    dir: 'plugins/terminal',
    stagingName: 'plugin-terminal',
    description:
      'Official PierPlugin v1 interactive remote terminal plugin for AI Pier: zero-native-compile PTY bridge, SSE stream, multi-tenant ACL, CLI, and workbench.sidePane tab',
  },
  {
    id: 'preview',
    dir: 'plugins/preview',
    stagingName: 'plugin-preview',
    description:
      'Official PierPlugin v1 browser & local dev server preview plugin for AI Pier workbench.sidePane with headless Chromium remote viewport and isolated sandbox fallback',
    external: ['playwright', 'playwright-core'],
  },
  { id: 'files', dir: 'plugins/files', stagingName: 'plugin-files' },
  { id: 'git', dir: 'plugins/git', stagingName: 'plugin-git' },
  { id: 'screen', dir: 'plugins/screen', stagingName: 'plugin-screen' },
  {
    id: 'cron',
    dir: 'plugins/cron',
    stagingName: 'plugin-cron',
    importedLibraries: ['node:sqlite'],
  },
  {
    id: 'notify',
    dir: 'plugins/notify',
    stagingName: 'plugin-notify',
    importedLibraries: ['node:sqlite'],
  },
  {
    id: 'sync',
    dir: 'plugins/sync',
    stagingName: 'plugin-sync',
    importedLibraries: ['node:sqlite'],
    mainFields: ['module', 'main'],
  },
  {
    id: 'succession',
    dir: 'plugins/succession',
    stagingName: 'plugin-succession',
    importedLibraries: ['node:sqlite'],
  },
  {
    id: 'world',
    dir: 'plugins/world',
    stagingName: 'plugin-world',
    importedLibraries: ['node:sqlite'],
  },
  {
    id: 'eval',
    dir: 'plugins/eval',
    stagingName: 'plugin-eval',
    importedLibraries: ['node:sqlite'],
  },
  {
    id: 'briefing',
    dir: 'plugins/briefing',
    stagingName: 'plugin-briefing',
    importedLibraries: ['node:sqlite'],
  },
  {
    id: 'captain',
    dir: 'plugins/captain',
    stagingName: 'plugin-captain',
    importedLibraries: ['node:sqlite'],
  },
  {
    id: 'standby',
    dir: 'plugins/standby',
    stagingName: 'plugin-standby',
    importedLibraries: ['node:sqlite'],
  },
];

export async function buildOfficialPlugin({
  root,
  staging,
  version,
  zod,
  exportEntry,
  dir,
  stagingName,
  description,
  external = [],
  mainFields,
}) {
  const targetRoot = join(root, dir);
  const targetPkg = join(staging, stagingName);
  const targetEntry = join(targetRoot, 'src/index.ts');
  const targetManifest = JSON.parse(await readFile(join(targetRoot, 'package.json'), 'utf8'));
  const { metafile: targetMetafile } = await build({
    metafile: true,
    absWorkingDir: root,
    entryPoints: [targetEntry],
    outfile: join(targetPkg, 'dist/index.js'),
    platform: 'node',
    format: 'esm',
    target: 'node24',
    bundle: true,
    ...(external.length ? { external } : {}),
    ...(mainFields?.length ? { mainFields } : {}),
    banner: {
      js: 'import {createRequire as createBundleRequire} from "node:module"; const require=createBundleRequire(import.meta.url); const __dirname=import.meta.dirname; const __filename=import.meta.filename;',
    },
  });
  const targetWebInputs = await readPluginWebInputs(targetRoot, dir);
  await includeNotices(
    [
      ...Object.keys(targetMetafile.inputs),
      ...targetWebInputs.map((file) => resolve(targetRoot, file)),
    ],
    root,
    targetPkg,
  );
  await cp(join(targetRoot, 'dist/web'), join(targetPkg, 'web'), { recursive: true });
  let hasSkillAsset = false;
  if (existsSync(join(targetRoot, 'SKILL.md'))) {
    await copyFile(join(targetRoot, 'SKILL.md'), join(targetPkg, 'SKILL.md'));
    hasSkillAsset = true;
  }
  if (existsSync(join(targetRoot, 'skills'))) {
    await cp(join(targetRoot, 'skills'), join(targetPkg, 'skills'), { recursive: true });
    hasSkillAsset = true;
  }
  if (!hasSkillAsset) {
    throw new Error(`Missing SKILL.md or skills/ directory in ${dir}`);
  }
  await copyFile(join(targetRoot, 'README.md'), join(targetPkg, 'README.md'));
  await writeFile(
    join(targetPkg, 'package.json'),
    JSON.stringify(
      {
        name: targetManifest.name,
        version,
        license: targetManifest.license || 'MIT',
        ...repoMeta(dir),
        description: description ?? targetManifest.description,
        type: 'module',
        pierWeb: '../web/',
        exports: { '.': exportEntry('./dist/index.js', './dist/index.d.ts') },
        dependencies: { zod },
        ...(targetManifest.peerDependencies
          ? { peerDependencies: targetManifest.peerDependencies }
          : {}),
        ...(targetManifest.peerDependenciesMeta
          ? { peerDependenciesMeta: targetManifest.peerDependenciesMeta }
          : {}),
        engines: { node: '>=24.12' },
      },
      null,
      2,
    ) + '\n',
  );
  return targetPkg;
}

const dtsWorkerPath = fileURLToPath(new URL('./dts-worker.mjs', import.meta.url));

function runDtsWorker(job) {
  return new Promise((resolvePromise, reject) => {
    const worker = new Worker(dtsWorkerPath, { execArgv: [], workerData: job });
    let settled = false;
    worker.once('message', () => {
      settled = true;
      resolvePromise();
    });
    worker.once('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`dts-worker exited with code ${code} (${job.label})`));
      }
    });
  });
}

/**
 * Generate all distribution `.d.ts` bundles by batching the 10 lightweight
 * core/sdk plugins into one TS Program and running the 6 independent type-graph
 * groups in parallel worker threads (bounded by CPU count, fail-closed).
 */
export async function emitAllDistributionDts(root, targets) {
  const { sdk, hubPkg, pluginPkg, usagePkg, reactPkg, simplePluginDirs } = targets;
  // Order heaviest graphs first (LPT) so 4-core CI runners overlap them optimally.
  const jobs = [
    {
      label: 'react',
      preferredConfigPath: join(root, 'packages/react/tsconfig.package.json'),
      specs: [
        {
          outPath: join(reactPkg, 'index.d.ts'),
          entry: {
            filePath: join(root, 'packages/react/src/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: ['react', 'zod'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        },
      ],
    },
    {
      label: 'plugin-usage',
      preferredConfigPath: join(root, 'plugins/usage/tsconfig.package.json'),
      specs: [
        {
          outPath: join(usagePkg, 'dist/index.d.ts'),
          entry: {
            filePath: join(root, 'plugins/usage/src/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: ['node:sqlite', 'zod'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        },
        {
          outPath: join(usagePkg, 'dist/ui/index.d.ts'),
          entry: {
            filePath: join(root, 'plugins/usage/src/ui/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: ['react'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        },
        {
          outPath: join(usagePkg, 'dist/vue/index.d.ts'),
          entry: {
            filePath: join(root, 'plugins/usage/src/vue/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk', '@types/react', 'csstype'],
              importedLibraries: ['vue'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        },
      ],
    },
    {
      label: 'plugin-matters',
      preferredConfigPath: join(root, 'plugins/matters/tsconfig.package.json'),
      specs: [
        {
          outPath: join(pluginPkg, 'dist/index.d.ts'),
          entry: {
            filePath: join(root, 'plugins/matters/src/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: ['node:sqlite', 'zod', 'node:events'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        },
        {
          outPath: join(pluginPkg, 'dist/ui/index.d.ts'),
          entry: {
            filePath: join(root, 'plugins/matters/src/ui/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: ['react', 'zod'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        },
      ],
    },
    {
      label: 'simple-plugins-a',
      preferredConfigPath: join(root, 'scripts/tsconfig.dts-bundle.json'),
      specs: OFFICIAL_SIMPLE_PLUGINS.slice(0, Math.ceil(OFFICIAL_SIMPLE_PLUGINS.length / 2)).map(
        (plugin) => ({
          outPath: join(simplePluginDirs[plugin.id], 'dist/index.d.ts'),
          entry: {
            filePath: join(root, plugin.dir, 'src/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: [...(plugin.importedLibraries ?? []), 'zod'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        }),
      ),
    },
    {
      label: 'simple-plugins-b',
      preferredConfigPath: join(root, 'scripts/tsconfig.dts-bundle.json'),
      specs: OFFICIAL_SIMPLE_PLUGINS.slice(Math.ceil(OFFICIAL_SIMPLE_PLUGINS.length / 2)).map(
        (plugin) => ({
          outPath: join(simplePluginDirs[plugin.id], 'dist/index.d.ts'),
          entry: {
            filePath: join(root, plugin.dir, 'src/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: [...(plugin.importedLibraries ?? []), 'zod'],
              allowedTypesLibraries: [],
            },
            output: { exportReferencedTypes: false },
          },
        }),
      ),
    },
    {
      label: 'sdk',
      preferredConfigPath: join(root, 'packages/sdk/tsconfig.package.json'),
      specs: [
        {
          outPath: join(sdk, 'index.d.ts'),
          entry: {
            filePath: join(root, 'packages/sdk/src/index.ts'),
            libraries: { inlinedLibraries: ['@ai-pier/core'], allowedTypesLibraries: [] },
          },
        },
        {
          outPath: join(sdk, 'plugins.d.ts'),
          entry: {
            filePath: join(root, 'packages/sdk/src/plugins.ts'),
            libraries: { inlinedLibraries: ['@ai-pier/core'], allowedTypesLibraries: [] },
            output: { exportReferencedTypes: false },
          },
        },
        {
          outPath: join(sdk, 'lifecycle.d.ts'),
          entry: {
            filePath: join(root, 'packages/sdk/src/lifecycle.ts'),
            libraries: { inlinedLibraries: ['@ai-pier/core'], allowedTypesLibraries: [] },
          },
        },
        {
          outPath: join(sdk, 'vite.d.ts'),
          entry: {
            filePath: join(root, 'packages/sdk/src/vite.ts'),
            libraries: {
              inlinedLibraries: [],
              importedLibraries: ['node:http'],
              allowedTypesLibraries: [],
            },
          },
        },
      ],
    },
    {
      label: 'hub',
      preferredConfigPath: join(root, 'packages/hub/tsconfig.package.json'),
      specs: [
        {
          outPath: join(hubPkg, 'index.d.ts'),
          entry: {
            filePath: join(root, 'packages/hub/src/index.ts'),
            libraries: {
              inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
              importedLibraries: ['fastify', 'ws', 'zod', 'node:sqlite'],
              allowedTypesLibraries: [],
            },
          },
        },
      ],
    },
  ];

  // Cap DTS worker concurrency at 4 (overridable via PIER_DTS_WORKERS) to keep
  // peak RSS bounded on both CI runners and high-core local machines while using
  // all 4 vCPUs on ubuntu-24.04 runners.
  const envLimit = Number(process.env.PIER_DTS_WORKERS);
  const maxWorkers = Number.isInteger(envLimit) && envLimit >= 1 ? envLimit : 4;
  const workerConcurrency = Math.max(1, Math.min(maxWorkers, availableParallelism()));
  await runBounded(jobs, workerConcurrency, runDtsWorker);
}
