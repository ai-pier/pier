import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  artifactLimits,
  classifyFileLinkIcon,
  isBroadStaticDirectoryPath,
  type Message,
} from '../src/index.ts';
import {
  extractSessionArtifactReferences,
  isSensitiveArtifactPath,
  readSessionArtifactFile,
} from '../src/artifact.ts';

function tryMkfifo(fifoPath: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('classifyFileLinkIcon recognizes explicit trailing-slash directory paths', () => {
  assert.equal(classifyFileLinkIcon('repo/'), 'directory');
  assert.equal(classifyFileLinkIcon('/data00/home/dev/project/'), 'directory');
  assert.equal(classifyFileLinkIcon('C:\\Users\\dev\\project\\'), 'directory');
  assert.equal(classifyFileLinkIcon('README.md'), 'markdown');
  assert.equal(classifyFileLinkIcon('archive.dat'), 'file');
});

test('readSessionArtifactFile supports directory listing, natural sorting, nested drill-down, parentPath bounds & 200-entry truncation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dir-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoDir = join(root, 'repo');
  const emptyDir = join(repoDir, 'empty-dir');
  const subDir = join(repoDir, 'docs');
  const deepDir = join(subDir, 'nested');
  const largeDir = join(root, 'large-dir');

  await Promise.all([
    mkdir(emptyDir, { recursive: true }),
    mkdir(deepDir, { recursive: true }),
    mkdir(largeDir, { recursive: true }),
  ]);

  const readmePath = join(repoDir, 'README.md');
  const file2Path = join(repoDir, 'item-2.txt');
  const file10Path = join(repoDir, 'item-10.txt');
  const deepCodePath = join(deepDir, 'index.ts');

  await Promise.all([
    writeFile(readmePath, '# Repo Root\n'),
    writeFile(file2Path, 'two'),
    writeFile(file10Path, 'ten'),
    writeFile(deepCodePath, 'export const ok = true;\n'),
  ]);

  // Create 205 files in largeDir to exercise the 200-entry cap
  await Promise.all(
    Array.from({ length: 205 }, (_, i) =>
      writeFile(join(largeDir, `entry-${String(i + 1).padStart(3, '0')}.txt`), `v=${i}`),
    ),
  );

  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      text: `Browse [repo](${pathToFileURL(repoDir).href}) and [large](${pathToFileURL(largeDir).href}/).`,
    },
  ];
  const refs = extractSessionArtifactReferences(messages);

  // 1. Root directory preview: sorted dirs first, then natural file order; no parentPath at sandbox root
  const rootArtifact = await readSessionArtifactFile(repoDir, refs);
  assert.equal(rootArtifact.kind, 'directory');
  assert.equal(rootArtifact.name, 'repo');
  assert.equal(rootArtifact.parentPath, undefined);
  assert.equal(rootArtifact.truncated, false);
  assert.equal(rootArtifact.totalCount, 5);
  assert.deepEqual(
    rootArtifact.entries.map((e) => `${e.kind}:${e.name}`),
    [
      'directory:docs',
      'directory:empty-dir',
      'file:item-2.txt',
      'file:item-10.txt',
      'file:README.md',
    ],
  );
  const readmeEntry = rootArtifact.entries.find((e) => e.name === 'README.md');
  assert.equal(readmeEntry?.size, Buffer.byteLength('# Repo Root\n'));
  assert.ok(readmeEntry?.updatedAt);

  // 2. Trailing slash in requested path normalizes cleanly
  const trailingSlashArtifact = await readSessionArtifactFile(`${repoDir}/`, refs);
  assert.equal(trailingSlashArtifact.kind, 'directory');
  assert.equal(trailingSlashArtifact.path, rootArtifact.path);

  // 3. Drill down into nested directories with bounded parentPath
  const docsArtifact = await readSessionArtifactFile(subDir, refs);
  assert.equal(docsArtifact.kind, 'directory');
  assert.equal(docsArtifact.parentPath, rootArtifact.path);

  const deepArtifact = await readSessionArtifactFile(deepDir, refs);
  assert.equal(deepArtifact.kind, 'directory');
  assert.equal(deepArtifact.parentPath, docsArtifact.path);

  // 4. Drill down into nested regular file inside referenced directory
  const codeArtifact = await readSessionArtifactFile(deepCodePath, refs);
  assert.equal(codeArtifact.kind, 'code');
  assert.equal(codeArtifact.language, 'typescript');
  assert.equal(codeArtifact.content, 'export const ok = true;\n');

  // 5. Empty directory
  const emptyArtifact = await readSessionArtifactFile(emptyDir, refs);
  assert.equal(emptyArtifact.kind, 'directory');
  assert.deepEqual(emptyArtifact.entries, []);
  assert.equal(emptyArtifact.totalCount, 0);
  assert.equal(emptyArtifact.truncated, false);
  assert.equal(emptyArtifact.parentPath, rootArtifact.path);

  // 6. Truncation cap at 200 entries
  const largeArtifact = await readSessionArtifactFile(largeDir, refs);
  assert.equal(largeArtifact.kind, 'directory');
  assert.equal(largeArtifact.entries.length, artifactLimits.directoryEntries);
  assert.equal(largeArtifact.totalCount, 205);
  assert.equal(largeArtifact.truncated, true);
  assert.equal(largeArtifact.entries[0]?.name, 'entry-001.txt');
  assert.equal(largeArtifact.entries.at(-1)?.name, 'entry-200.txt');
});

test('readSessionArtifactFile directory sandbox blocks prefix collisions, escaping symlinks, sensitive files, root symlinks & FIFOs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dir-security-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoDir = join(root, 'repo');
  const prefixCollisionDir = join(root, 'repo-other');
  const prefixSecretDir = join(root, 'repo-secret');
  const gitDir = join(repoDir, '.git');
  const envSubDir = join(repoDir, '.env.local');
  const sshSubDir = join(repoDir, '.ssh');
  const safeSubDir = join(repoDir, 'src');

  await Promise.all([
    mkdir(gitDir, { recursive: true }),
    mkdir(envSubDir, { recursive: true }),
    mkdir(sshSubDir, { recursive: true }),
    mkdir(safeSubDir, { recursive: true }),
    mkdir(prefixCollisionDir, { recursive: true }),
    mkdir(prefixSecretDir, { recursive: true }),
  ]);

  const safeFile = join(safeSubDir, 'app.ts');
  const outsideFile = join(prefixCollisionDir, 'data.txt');
  const secretOutsideFile = join(prefixSecretDir, 'data.txt');
  const envFile = join(repoDir, '.env');
  const npmrcFile = join(repoDir, '.npmrc');
  const rsaFile = join(repoDir, 'id_rsa');
  const gitConfigFile = join(gitDir, 'config');
  const gitHeadFile = join(gitDir, 'HEAD');
  const envDirChild = join(envSubDir, 'nested.txt');
  const sshConfig = join(sshSubDir, 'config');

  await Promise.all([
    writeFile(safeFile, 'export const safe = 1;\n'),
    writeFile(outsideFile, 'outside sibling data\n'),
    writeFile(secretOutsideFile, 'secret sibling data\n'),
    writeFile(envFile, 'API_KEY=secret\n'),
    writeFile(npmrcFile, '//registry/:_authToken=secret\n'),
    writeFile(rsaFile, '-----BEGIN OPENSSH PRIVATE KEY-----\n'),
    writeFile(gitConfigFile, '[remote "origin"]\nurl = https://token@example.com/repo.git\n'),
    writeFile(gitHeadFile, 'ref: refs/heads/main\n'),
    writeFile(envDirChild, 'nested under .env.local dir\n'),
    writeFile(sshConfig, 'Host *\n'),
  ]);

  // Symlinks: in-sandbox valid, escaping to /etc/passwd, escaping to sibling dir, pointing to .env, pointing to .git/config, dangling, pointing to /
  const internalLink = join(repoDir, 'app-link.ts');
  const escapePasswdLink = join(repoDir, 'passwd-link.txt');
  const escapeSiblingLink = join(repoDir, 'sibling-link.txt');
  const escapeSiblingDirLink = join(repoDir, 'sibling-dir-link');
  const envSymlink = join(repoDir, 'innocent-env.txt');
  const gitConfigSymlink = join(repoDir, 'innocent-git.txt');
  const danglingLink = join(repoDir, 'broken-link.txt');
  const rootSymlink = join(root, 'root-escape');

  await Promise.all([
    symlink(safeFile, internalLink),
    symlink('/etc/passwd', escapePasswdLink),
    symlink(outsideFile, escapeSiblingLink),
    symlink(prefixCollisionDir, escapeSiblingDirLink),
    symlink(envFile, envSymlink),
    symlink(gitConfigFile, gitConfigSymlink),
    symlink(join(repoDir, 'missing.txt'), danglingLink),
    symlink('/', rootSymlink),
  ]);

  const fifoPath = join(repoDir, 'named.fifo');
  const hasFifo = tryMkfifo(fifoPath);

  const refs = extractSessionArtifactReferences([
    {
      id: 'a1',
      role: 'assistant',
      text: `Dirs: [repo](${pathToFileURL(repoDir).href}) and [root-link](${pathToFileURL(rootSymlink).href})`,
    },
  ]);

  // 1. Directory listing must silently filter out sensitive files, sensitive dirs, escaping/dangling symlinks, and FIFOs
  const listing = await readSessionArtifactFile(repoDir, refs);
  assert.equal(listing.kind, 'directory');
  const names = listing.entries.map((e) => e.name);
  assert.ok(names.includes('src'), 'expected safe subdirectory src');
  assert.ok(names.includes('app-link.ts'), 'expected valid in-sandbox symlink');

  for (const forbidden of [
    '.env',
    '.env.local',
    '.npmrc',
    'id_rsa',
    '.ssh',
    'passwd-link.txt',
    'sibling-link.txt',
    'sibling-dir-link',
    'innocent-env.txt',
    'innocent-git.txt',
    'broken-link.txt',
    'named.fifo',
  ]) {
    assert.ok(!names.includes(forbidden), `must not expose ${forbidden} in directory listing`);
  }

  // .git/config is blocked in .git listing AND direct reads
  assert.equal(isSensitiveArtifactPath(gitConfigFile), true);
  const gitListing = await readSessionArtifactFile(gitDir, refs);
  assert.equal(gitListing.kind, 'directory');
  assert.ok(!gitListing.entries.some((e) => e.name === 'config'), 'must hide .git/config');

  // 2. Prefix collision directories must be rejected (403)
  await assert.rejects(() => readSessionArtifactFile(prefixCollisionDir, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  await assert.rejects(() => readSessionArtifactFile(outsideFile, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  await assert.rejects(() => readSessionArtifactFile(secretOutsideFile, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });

  // 3. Escaping symlinks & root symlink must be rejected
  await assert.rejects(() => readSessionArtifactFile(escapePasswdLink, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });
  await assert.rejects(() => readSessionArtifactFile(escapeSiblingLink, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  await assert.rejects(
    () => readSessionArtifactFile(join(escapeSiblingDirLink, 'data.txt'), refs),
    {
      status: 403,
      code: 'artifact_not_referenced',
    },
  );
  await assert.rejects(() => readSessionArtifactFile(rootSymlink, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });
  await assert.rejects(() => readSessionArtifactFile('/etc/hosts', refs), {
    status: 403,
    code: 'artifact_forbidden',
  });

  // 4. Direct reads of sensitive files & descendants of sensitive segments -> 403 artifact_forbidden
  for (const sensitive of [
    envFile,
    npmrcFile,
    rsaFile,
    gitConfigFile,
    envDirChild,
    sshConfig,
    envSymlink,
    gitConfigSymlink,
  ]) {
    await assert.rejects(() => readSessionArtifactFile(sensitive, refs), {
      status: 403,
      code: 'artifact_forbidden',
    });
  }

  // 5. In-sandbox symlink to safe file is readable
  const linkedFile = await readSessionArtifactFile(internalLink, refs);
  assert.equal(linkedFile.kind, 'code');
  assert.equal(linkedFile.content, 'export const safe = 1;\n');

  // 6. FIFO special file still strictly fails closed with 403 artifact_not_regular_file
  if (hasFifo) {
    await assert.rejects(() => readSessionArtifactFile(fifoPath, refs), {
      status: 403,
      code: 'artifact_not_regular_file',
    });
  }
});

test('P0-1: recursive system sensitive prefixes and overly broad top-level directories are strictly blocked', async (t) => {
  for (const sensitiveSystem of [
    '/etc',
    '/etc/passwd',
    '/etc/sudoers.d',
    '/etc/sudoers.d/custom',
    '/private/etc',
    '/private/etc/hosts',
    '/proc',
    '/proc/self/environ',
    '/sys',
    '/sys/class/net',
    '/dev',
    '/dev/null',
    '/boot',
    '/boot/grub',
    '/root',
    '/root/.bashrc',
    '/run',
    '/run/systemd',
    '/var/run',
    '/var/run/docker.sock',
    '/private/var/run/syslog',
    'C:\\Windows',
    'C:\\Windows\\System32\\cmd.exe',
  ]) {
    assert.equal(
      isSensitiveArtifactPath(sensitiveSystem),
      true,
      `expected sensitive system path blocked: ${sensitiveSystem}`,
    );
    await assert.rejects(() => readSessionArtifactFile(sensitiveSystem, [sensitiveSystem]), {
      status: 403,
      code: 'artifact_forbidden',
    });
  }

  for (const broadStatic of [
    '/home',
    '/Users',
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    '/usr',
    'C:\\Users',
  ]) {
    assert.equal(
      isBroadStaticDirectoryPath(broadStatic),
      true,
      `expected broad top-level dir blocked: ${broadStatic}`,
    );
  }

  // Broad top-level dirs (homedir, /tmp, /var) must NEVER enter allowedDirRealPaths
  const home = homedir();
  const root = await mkdtemp(join(tmpdir(), 'pier-broad-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unreferencedChild = join(root, 'unreferenced-sibling.txt');
  const referencedProject = join(root, 'explicit-project');
  const projectFile = join(referencedProject, 'index.ts');
  await mkdir(referencedProject, { recursive: true });
  await Promise.all([
    writeFile(unreferencedChild, 'should not be reachable via /tmp'),
    writeFile(projectFile, 'export const allowed = true;\n'),
  ]);

  const broadRefs = extractSessionArtifactReferences([
    {
      id: 'a1',
      role: 'assistant',
      text: [
        `Broad refs: [home](${pathToFileURL(home).href}) [tmp](file:///tmp) [var](file:///var)`,
        `Explicit child: [project](${pathToFileURL(referencedProject).href})`,
      ].join('\n'),
    },
  ]);

  for (const broadTarget of [home, '/tmp', '/var', '/usr', '/home']) {
    await assert.rejects(() => readSessionArtifactFile(broadTarget, broadRefs), {
      status: 403,
      code: 'artifact_forbidden',
    });
  }

  // Because /tmp did NOT enter allowedDirRealPaths, unreferenced files under /tmp stay blocked (403)
  await assert.rejects(() => readSessionArtifactFile(unreferencedChild, broadRefs), {
    status: 403,
    code: 'artifact_not_referenced',
  });

  // Explicitly referenced child project directory and its files remain accessible
  const projectListing = await readSessionArtifactFile(referencedProject, broadRefs);
  assert.equal(projectListing.kind, 'directory');
  assert.equal(projectListing.parentPath, undefined);
  const loadedFile = await readSessionArtifactFile(projectFile, broadRefs);
  assert.equal(loadedFile.kind, 'code');
  assert.equal(loadedFile.content, 'export const allowed = true;\n');
});

test('P1-1 & P2-4: circular symlinks (ELOOP), oversized directory scan budget, and symlink flood budget', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dir-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Circular symlinks (loop-a -> loop-b -> loop-a)
  const loopDir = join(root, 'loop-dir');
  const loopA = join(loopDir, 'loop-a');
  const loopB = join(loopDir, 'loop-b');
  const okFile = join(loopDir, 'ok.txt');
  await mkdir(loopDir, { recursive: true });
  await Promise.all([
    writeFile(okFile, 'still readable'),
    symlink(loopB, loopA),
    symlink(loopA, loopB),
  ]);

  const loopRefs = extractSessionArtifactReferences([
    {
      id: 'a1',
      role: 'assistant',
      text: `Check [loopDir](${pathToFileURL(loopDir).href}) and [loopA](${pathToFileURL(loopA).href})`,
    },
  ]);

  const loopListing = await readSessionArtifactFile(loopDir, loopRefs);
  assert.equal(loopListing.kind, 'directory');
  assert.deepEqual(
    loopListing.entries.map((e) => e.name),
    ['ok.txt'],
  );
  await assert.rejects(() => readSessionArtifactFile(loopA, loopRefs), {
    status: 403,
    code: 'artifact_not_regular_file',
  });
  await assert.rejects(() => readSessionArtifactFile(loopB, loopRefs), {
    status: 403,
    code: 'artifact_not_regular_file',
  });

  // 2. Oversized directory exceeding directoryScanLimit (2000) stops cleanly with truncated=true
  const hugeDir = join(root, 'huge-dir');
  await mkdir(hugeDir, { recursive: true });
  const totalHuge = artifactLimits.directoryScanLimit + 60;
  for (let batch = 0; batch < totalHuge; batch += 200) {
    const end = Math.min(totalHuge, batch + 200);
    await Promise.all(
      Array.from({ length: end - batch }, (_, idx) =>
        writeFile(join(hugeDir, `f-${String(batch + idx).padStart(4, '0')}.txt`), ''),
      ),
    );
  }
  const hugeArtifact = await readSessionArtifactFile(hugeDir, [hugeDir]);
  assert.equal(hugeArtifact.kind, 'directory');
  assert.equal(hugeArtifact.entries.length, artifactLimits.directoryEntries);
  assert.equal(hugeArtifact.truncated, true);
  assert.ok(hugeArtifact.totalCount > hugeArtifact.entries.length);
  assert.ok(hugeArtifact.totalCount <= artifactLimits.directoryScanLimit);

  // 3. Symlink flood exceeding directorySymlinkResolveLimit (200) stops resolving cleanly with truncated=true
  const symlinkFloodDir = join(root, 'symlink-flood');
  await mkdir(symlinkFloodDir, { recursive: true });
  const targetFile = join(symlinkFloodDir, 'real.txt');
  await writeFile(targetFile, 'hello');
  const totalLinks = artifactLimits.directorySymlinkResolveLimit + 40;
  await Promise.all(
    Array.from({ length: totalLinks }, (_, idx) =>
      symlink(targetFile, join(symlinkFloodDir, `link-${String(idx).padStart(3, '0')}.txt`)),
    ),
  );
  const floodArtifact = await readSessionArtifactFile(symlinkFloodDir, [symlinkFloodDir]);
  assert.equal(floodArtifact.kind, 'directory');
  assert.equal(floodArtifact.entries.length, artifactLimits.directoryEntries);
  assert.equal(floodArtifact.truncated, true);
  assert.ok(floodArtifact.totalCount > floodArtifact.entries.length);
});
