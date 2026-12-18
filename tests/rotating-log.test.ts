import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RotatingLogStream,
  rotateLogFiles,
  bridgeConsoleToStream,
} from '../apps/daemon/src/rotating-log.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'pier-rotate-'));
}

async function writeAll(stream: RotatingLogStream, chunks: string[]): Promise<void> {
  for (const chunk of chunks)
    await new Promise<void>((resolve, reject) =>
      stream.write(chunk, (err) => (err ? reject(err) : resolve())),
    );
  await new Promise<void>((resolve) => stream.end(() => resolve()));
}

test('rotateLogFiles shifts archives and drops the oldest beyond maxFiles', () => {
  const dir = tempDir();
  const file = join(dir, 'daemon.log');
  const names = ['', '.1', '.2', '.3'];
  names.forEach((suffix, i) => {
    writeFileSync(file + suffix, `content-${i}`);
  });

  rotateLogFiles(file, 3);

  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'content-0');
  assert.equal(readFileSync(`${file}.2`, 'utf8'), 'content-1');
  assert.equal(readFileSync(`${file}.3`, 'utf8'), 'content-2');
  // The former .3 was older than the retention window and is removed.
  assert.equal(existsSync(`${file}.4`), false);
  assert.equal(existsSync(file), false);
});

test('RotatingLogStream rotates by size and keeps at most maxFiles archives', async () => {
  const dir = tempDir();
  const file = join(dir, 'daemon.log');
  const stream = new RotatingLogStream({ filePath: file, maxBytes: 50, maxFiles: 2 });

  const chunks = Array.from({ length: 12 }, (_, i) => `line-${i}-${'x'.repeat(20)}\n`);
  await writeAll(stream, chunks);

  assert.ok(stream.rotations >= 3, `expected several rotations, got ${stream.rotations}`);
  assert.equal(stream.rotationFailures, 0);
  // Active file plus .1/.2 only: no archive beyond retention.
  const archives = readdirSync(dir)
    .filter((n) => /^daemon\.log\.\d+$/.test(n))
    .sort();
  assert.deepEqual(archives, ['daemon.log.1', 'daemon.log.2']);
  // The newest chunk is readable in the active file.
  const active = readFileSync(file, 'utf8');
  assert.match(active, /line-11/);
  // Retention intentionally drops the oldest archives; the most recent lines must
  // survive across active + retained archives with no loss inside the window.
  let retained = active;
  for (const name of archives) retained += readFileSync(join(dir, name), 'utf8');
  for (let i = 9; i < 12; i += 1)
    assert.ok(retained.includes(`line-${i}-`), `missing recent line ${i}`);
  // Each retained archive is a complete rotation generation (newline-terminated lines).
  for (const name of archives) assert.match(readFileSync(join(dir, name), 'utf8'), /\n$/);
});

test('RotatingLogStream honors an existing large file as starting size', async () => {
  const dir = tempDir();
  const file = join(dir, 'daemon.log');
  writeFileSync(file, 'x'.repeat(80));
  const stream = new RotatingLogStream({ filePath: file, maxBytes: 100, maxFiles: 1 });
  await writeAll(stream, ['y'.repeat(40)]);
  // 80 + 40 crosses 100 -> one rotation; the pre-existing content is archived.
  assert.equal(stream.rotations, 1);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'x'.repeat(80));
  assert.equal(readFileSync(file, 'utf8'), 'y'.repeat(40));
});

test('bridgeConsoleToStream routes console output into the rotating file', async () => {
  const dir = tempDir();
  const file = join(dir, 'daemon.log');
  const stream = new RotatingLogStream({ filePath: file, maxBytes: 1024, maxFiles: 2 });
  bridgeConsoleToStream(stream);
  console.warn('pier.bridge.probe', 42);
  await new Promise<void>((resolve) => stream.end(() => resolve()));
  assert.match(readFileSync(file, 'utf8'), /pier\.bridge\.probe 42/);
});
