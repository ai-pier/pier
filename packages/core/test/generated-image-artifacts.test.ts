import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  isAllowedRuntimeGeneratedImagePath,
  isSensitiveArtifactPath,
  type Adapter,
  type Message,
  type NativeSession,
} from '../src/index.ts';
import { extractSessionArtifactReferences, readSessionArtifactFile } from '../src/artifact.ts';
import { PierService } from '../src/service.ts';
import {
  classifyImageLoadError,
  isRetryableImageLoadError,
} from '../../react/src/attachment-handoff/handoff-state.ts';
import { ImageLoadTimeoutError } from '../../react/src/turn-image-visibility.ts';

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
  'base64',
);

test('artifact-policy narrowly permits .codex/generated_images raster images while blocking all other .codex paths', () => {
  const allowed = [
    '/Users/demo/.codex/generated_images/01a2a0f2-6db9/layout.png',
    '/tmp/work/.codex/generated_images/demo.png',
    '/home/dev/.codex/generated_images/run-1/sub/preview.webp',
    '/home/dev/.codex/generated_images/run-1/photo.jpeg',
    '/home/dev/.codex/generated_images/run-1/shot.jpg',
    '/home/dev/.codex/generated_images/run-1/anim.gif',
    '/home/dev/.codex/generated_images/run-1/hero.avif',
    'C:\\Users\\demo\\.codex\\generated_images\\run-1\\diagram.png',
  ];
  for (const path of allowed) {
    assert.equal(isAllowedRuntimeGeneratedImagePath(path), true, `expected allowed: ${path}`);
    assert.equal(isSensitiveArtifactPath(path), false, `expected non-sensitive: ${path}`);
  }

  const blocked = [
    '/Users/demo/.codex/auth.json',
    '/Users/demo/.codex/config.toml',
    '/Users/demo/.codex/history.jsonl',
    '/Users/demo/.codex/sessions/2026/12/31/rollout.png',
    '/Users/demo/.codex/generated_images',
    '/Users/demo/.codex/generated_images/',
    '/Users/demo/.codex/generated_images/01a2a0f2-6db9',
    '/Users/demo/.codex/generated_images/01a2a0f2-6db9/vector.svg',
    '/Users/demo/.codex/generated_images/01a2a0f2-6db9/index.html',
    '/Users/demo/.codex/generated_images/01a2a0f2-6db9/notes.txt',
    '/Users/demo/.codex/generated_images/01a2a0f2-6db9/meta.json',
    '/Users/demo/.codex/generated_images/01a2a0f2-6db9/.env.png',
    '/Users/demo/.codex/generated_images/secret-dir/a.png',
    '/Users/demo/.codex/generated_images/.ssh/leak.png',
    '/Users/demo/.codex/generated_images/.codex/nested.png',
    '/Users/demo/.codex/generated_images/../auth.json',
    '/.codex/generated_images/root-level.png',
    '/etc/.codex/generated_images/system.png',
    '/private/etc/.codex/generated_images/system.png',
    '/Users/demo/.claude/generated_images/other-runtime.png',
    '/Users/demo/.ssh/.codex/generated_images/nested.png',
  ];
  for (const path of blocked) {
    assert.equal(isAllowedRuntimeGeneratedImagePath(path), false, `expected disallowed: ${path}`);
    assert.equal(isSensitiveArtifactPath(path), true, `expected sensitive: ${path}`);
  }
});

test('readSessionArtifactFile enforces reference whitelist, anti-symlink escape, and raster magic bytes for .codex/generated_images', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-gen-img-security-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const codexRoot = join(root, '.codex');
  const genDir = join(codexRoot, 'generated_images', 'run-abc');
  const outsideDir = join(root, 'outside');
  await Promise.all([mkdir(genDir, { recursive: true }), mkdir(outsideDir, { recursive: true })]);

  const validPng = join(genDir, 'layout.png');
  const unreferencedPng = join(genDir, 'unreferenced.png');
  const fakePng = join(genDir, 'fake.png');
  const authJson = join(codexRoot, 'auth.json');
  const outsidePng = join(outsideDir, 'private.png');
  const leafSymlinkToOutside = join(genDir, 'escape-leaf.png');
  const leafSymlinkToAuth = join(genDir, 'escape-auth.png');
  const dirSymlink = join(codexRoot, 'generated_images', 'escape-dir');
  const viaDirSymlinkPng = join(dirSymlink, 'private.png');

  await Promise.all([
    writeFile(validPng, TINY_PNG_BYTES),
    writeFile(unreferencedPng, TINY_PNG_BYTES),
    writeFile(fakePng, 'API_TOKEN=not-a-real-png\n'),
    writeFile(authJson, '{"token":"hidden"}\n'),
    writeFile(outsidePng, TINY_PNG_BYTES),
  ]);
  await Promise.all([
    symlink(outsidePng, leafSymlinkToOutside),
    symlink(authJson, leafSymlinkToAuth),
    symlink(outsideDir, dirSymlink),
  ]);

  const messages: Message[] = [
    {
      id: 'u-1',
      role: 'user',
      text: `Do not trust user link [unreferenced](${unreferencedPng})`,
    },
    {
      id: 'a-1',
      role: 'assistant',
      text: [
        `Preview [layout](${validPng})`,
        `Fake [fake](${fakePng})`,
        `Auth [auth](${authJson})`,
        `Dir [gen](${genDir})`,
        `Leaf escape [leaf](${leafSymlinkToOutside})`,
        `Auth escape [auth-link](${leafSymlinkToAuth})`,
        `Dir escape [dir-link](${viaDirSymlinkPng})`,
      ].join('\n'),
    },
  ];

  const refs = extractSessionArtifactReferences(messages);

  // 1. Referenced valid PNG inside .codex/generated_images succeeds.
  const loaded = await readSessionArtifactFile(validPng, refs);
  assert.equal(loaded.kind, 'image');
  assert.equal(loaded.mimeType, 'image/png');
  assert.equal(loaded.name, 'layout.png');
  assert.equal(loaded.size, TINY_PNG_BYTES.length);
  assert.equal(loaded.dataBase64, TINY_PNG_BYTES.toString('base64'));

  // 2. Unreferenced / user-only PNG -> 403 artifact_not_referenced.
  await assert.rejects(() => readSessionArtifactFile(unreferencedPng, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });

  // 3. Plain text disguised as .png -> 415 artifact_invalid_image.
  await assert.rejects(() => readSessionArtifactFile(fakePng, refs), {
    status: 415,
    code: 'artifact_invalid_image',
  });

  // 4. .codex/auth.json & generated_images directory browsing -> 403 artifact_forbidden.
  await assert.rejects(() => readSessionArtifactFile(authJson, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });
  await assert.rejects(() => readSessionArtifactFile(genDir, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });

  // 5. Leaf symlink escape & intermediate directory symlink escape -> 403 artifact_forbidden.
  await assert.rejects(() => readSessionArtifactFile(leafSymlinkToOutside, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });
  await assert.rejects(() => readSessionArtifactFile(leafSymlinkToAuth, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });
  await assert.rejects(() => readSessionArtifactFile(viaDirSymlinkPng, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });
});

test('PierService.readArtifact fast-paths head references without scanning history and falls back to history pages when needed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-artifact-fastpath-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const headPng = join(root, '.codex', 'generated_images', 'run-head', 'head.png');
  const olderPng = join(root, '.codex', 'generated_images', 'run-old', 'older.png');
  await Promise.all([
    mkdir(join(root, '.codex', 'generated_images', 'run-head'), { recursive: true }),
    mkdir(join(root, '.codex', 'generated_images', 'run-old'), { recursive: true }),
  ]);
  await Promise.all([writeFile(headPng, TINY_PNG_BYTES), writeFile(olderPng, TINY_PNG_BYTES)]);

  let readHistoryCalls = 0;
  const session: NativeSession = {
    nativeId: 'sess-fast',
    cwd: root,
    title: 'Artifact Fast Path',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return {
        session,
        access: { mode: 'reply' },
        messages: [{ id: 'm-head', role: 'assistant', text: `Head image: [head.png](${headPng})` }],
        history: { before: 'cursor-1' },
      };
    },
    async readHistory() {
      readHistoryCalls += 1;
      return {
        source: { nativeId: session.nativeId, cwd: session.cwd },
        messages: [
          { id: 'm-old', role: 'assistant', text: `Older image: [older.png](${olderPng})` },
        ],
        history: {},
      };
    },
    async send() {
      return { nativeId: session.nativeId };
    },
  };

  const service = new PierService([{ adapter, source: 'codex-src' }], () => true);
  const listed = await service.list();
  const id = listed.sessions[0]!.id;

  const headResult = await service.readArtifact(id, headPng);
  assert.equal(headResult.kind, 'image');
  assert.equal(readHistoryCalls, 0, 'head-referenced artifact should not scan history pages');

  const olderResult = await service.readArtifact(id, olderPng);
  assert.equal(olderResult.kind, 'image');
  assert.equal(readHistoryCalls, 1, 'older-page artifact should paginate and resolve');
});

test('classifyImageLoadError and isRetryableImageLoadError distinguish timeout, network, format, and auth failures', () => {
  assert.equal(classifyImageLoadError(new ImageLoadTimeoutError(5000)), 'timeout');
  assert.equal(classifyImageLoadError({ status: 504, code: 'device_call_timeout' }), 'timeout');
  assert.equal(classifyImageLoadError({ status: 408 }), 'timeout');
  assert.equal(classifyImageLoadError({ status: 403, code: 'forbidden' }), 'unauthorized');
  assert.equal(classifyImageLoadError({ status: 404, code: 'image_unavailable' }), 'not-found');
  assert.equal(classifyImageLoadError(new Error('Empty image payload')), 'invalid-format');
  assert.equal(classifyImageLoadError(new Error('Unsupported image format')), 'invalid-format');
  assert.equal(classifyImageLoadError({ name: 'EncodingError' }), 'invalid-format');
  assert.equal(classifyImageLoadError(new Error('fetch failed')), 'network');

  assert.equal(isRetryableImageLoadError('timeout'), true);
  assert.equal(isRetryableImageLoadError('network'), true);
  assert.equal(isRetryableImageLoadError('not-found'), false);
  assert.equal(isRetryableImageLoadError('unauthorized'), false);
  assert.equal(isRetryableImageLoadError('invalid-format'), false);
  assert.equal(isRetryableImageLoadError(null), false);
});
