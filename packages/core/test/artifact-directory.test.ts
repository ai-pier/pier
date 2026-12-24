import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { artifactLimits, classifyFileLinkIcon, type Message } from '../src/index.ts';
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
    code: 'artifact_not_referenced',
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
