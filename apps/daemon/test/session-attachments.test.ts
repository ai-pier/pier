import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
  mkdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { PierError, attachmentLimits, type Adapter, type NativeSession } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { PierClient } from '@ai-pier/sdk';
import { buildServer } from '../src/server.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { FederatedService } from '../src/federated-service.ts';
import {
  AttachmentUploadReceiver,
  MAX_ATTACHMENT_FILENAME_UTF8_BYTES,
  cleanupExpiredAttachments,
  sanitizeAttachmentFilename,
  writeAttachmentStream,
  type AttachmentFileOpener,
} from '../src/session-attachments.ts';
import {
  ATTACHMENT_RPC_CHUNK_BYTES,
  registerDeviceAttachmentHandlers,
  uploadAttachmentToRemoteDevice,
} from '../src/device-attachments-rpc.ts';
import type { DeviceHub } from '../src/device-hub.ts';
import type { DeviceRequestHandler } from '../src/device-node-requests.ts';

const sampleSession: NativeSession = {
  nativeId: 'native-attach-1',
  cwd: '/isolated/project',
  title: 'Attachment Test Session',
  updatedAt: '2026-12-28T00:00:00.000Z',
};

const sampleAdapter: Adapter = {
  agent: 'sample',
  list: async () => [sampleSession],
  lookup: async () => sampleSession,
  locate: async (nativeId) => ({ nativeId, cwd: sampleSession.cwd }),
  read: async () => ({ session: sampleSession, access: { mode: 'reply' }, messages: [] }),
  send: async (nativeId) => ({ nativeId }),
};

function createTestHub(options?: {
  online?: boolean;
  supportsAttachments?: boolean;
  handlers?: Map<string, (args: unknown) => Promise<unknown>>;
}): DeviceHub {
  const online = options?.online ?? true;
  const supportsAttachments = options?.supportsAttachments ?? true;
  const handlers = options?.handlers ?? new Map();
  return {
    store: {
      id: 'hub-local-id',
      name: 'Hub',
      joined: async () => undefined,
      get: async () => undefined,
      list: async () => [],
      listUplinks: async () => [],
      getUplink: async () => undefined,
      upsertUplink: async () => {
        throw new Error('not implemented');
      },
      updateUplink: async () => {
        throw new Error('not implemented');
      },
      deleteUplink: async () => false,
      uplinkEventCursor: async (_id: string, _epoch: string, initial: number) => initial,
      saveUplinkEventCursor: async () => {},
      close: async () => {},
    },
    online: () => online,
    supportsSessionAttachments: () => online && supportsAttachments,
    call: async (_deviceId: string, method: string, params: unknown) => {
      const fn = handlers.get(method);
      if (!fn) throw new PierError('method_not_found', `Method ${method} not found`, 501);
      return fn(params);
    },
    bindEvents() {},
    cachedSession: async () => undefined,
    onDeviceStatusChange: () => () => {},
    onDeviceDisconnect: () => () => {},
    close: async () => {},
  } as unknown as DeviceHub;
}

test('sanitizeAttachmentFilename strips traversal, separators, null bytes and preserves extensions', () => {
  assert.equal(sanitizeAttachmentFilename('../evil.zip'), 'evil.zip');
  assert.equal(sanitizeAttachmentFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeAttachmentFilename('C:\\Users\\a\\..\\skill.tar.gz'), 'skill.tar.gz');
  assert.equal(sanitizeAttachmentFilename('bad\x00name\x1f.json'), 'badname.json');
  assert.equal(sanitizeAttachmentFilename('..'), 'attachment');
  assert.equal(sanitizeAttachmentFilename('   '), 'attachment');
  const veryLong = 'a'.repeat(200) + '.tar.gz';
  const cleaned = sanitizeAttachmentFilename(veryLong);
  assert.ok(cleaned.endsWith('.tar.gz'));
  assert.ok(cleaned.length <= attachmentLimits.maxFilenameLength);
});

test('writeAttachmentStream writes atomically with 0600 permissions, enforces maxBytes and cleans up temp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-att-unit-'));
  try {
    const payload = Buffer.from('hello-skill-archive-content');
    const uploaded = await writeAttachmentStream({
      stateDir: dir,
      scopeId: 'session:sample.1',
      filename: '../my-skill.zip',
      mediaType: 'application/zip',
      stream: Readable.from([payload]),
    });
    assert.equal(uploaded.name, 'my-skill.zip');
    assert.equal(uploaded.size, payload.byteLength);
    assert.equal(uploaded.mediaType, 'application/zip');
    assert.equal(uploaded.sha256, createHash('sha256').update(payload).digest('hex'));
    assert.ok(uploaded.path.startsWith(join(dir, 'attachments')));
    assert.deepEqual(await readFile(uploaded.path), payload);
    const fileStat = await stat(uploaded.path);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const scopeDirStat = await stat(dirname(uploaded.path));
    assert.equal(scopeDirStat.mode & 0o777, 0o700);

    // Oversized stream rejected with 413 and leaves no .tmp-* files behind.
    await assert.rejects(
      () =>
        writeAttachmentStream({
          stateDir: dir,
          scopeId: 'session:sample.1',
          filename: 'too-big.bin',
          stream: Readable.from([Buffer.alloc(128), Buffer.alloc(128)]),
          maxBytes: 200,
        }),
      (err: unknown) => err instanceof PierError && err.status === 413,
    );
    const filesInScope = await readdir(dirname(uploaded.path));
    assert.equal(
      filesInScope.some((f) => f.startsWith('.tmp-')),
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleanupExpiredAttachments removes expired files and stale temp files while keeping fresh ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-att-clean-'));
  try {
    const scopeDir = join(dir, 'attachments', 'deadbeef0011223344556677');
    await mkdir(scopeDir, { recursive: true });
    const oldFile = join(scopeDir, 'old.zip');
    const freshFile = join(scopeDir, 'fresh.zip');
    const staleTmp = join(scopeDir, '.tmp-abandoned');
    await writeFile(oldFile, 'old');
    await writeFile(freshFile, 'fresh');
    await writeFile(staleTmp, 'tmp');
    const now = Date.now();
    const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    await utimes(oldFile, eightDaysAgo, eightDaysAgo);
    await utimes(staleTmp, twoHoursAgo, twoHoursAgo);

    const result = await cleanupExpiredAttachments(dir, { now });
    assert.equal(result.removedFiles, 2);
    const remaining = await readdir(scopeDir);
    assert.deepEqual(remaining, ['fresh.zip']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP attachment routes support SDK uploads, enforce 413 limit, and block read-only shares', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-att-http-'));
  const events = new EventStore(dir);
  const journal = new SendJournal(dir);
  const hub = createTestHub();
  const service = new FederatedService(
    [{ adapter: sampleAdapter, source: '/isolated/sample' }],
    () => true,
    hub,
    journal,
  );
  const app = buildServer({ service, journal, events, plugins: [], hub });
  await app.ready();
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const list = await service.list();
    const sessionId = list.sessions[0]!.id;
    const client = new PierClient({ baseUrl, token: journal.token });

    // Session attachment upload via SDK.
    const zipBytes = new Uint8Array(Buffer.from('PK\x03\x04fake-zip-payload'));
    const uploaded = await client.uploadSessionAttachment(sessionId, zipBytes, {
      filename: '../my-skill.zip',
      mediaType: 'application/zip',
    });
    assert.equal(uploaded.name, 'my-skill.zip');
    assert.equal(uploaded.size, zipBytes.byteLength);
    assert.deepEqual(await readFile(uploaded.path), Buffer.from(zipBytes));

    // Global attachment upload for NewSession via SDK.
    const mdBytes = new Uint8Array(Buffer.from('# Notes\n'));
    const globalUploaded = await client.uploadAttachment(mdBytes, {
      filename: 'notes.md',
      mediaType: 'text/markdown',
    });
    assert.equal(globalUploaded.name, 'notes.md');
    assert.deepEqual(await readFile(globalUploaded.path), Buffer.from(mdBytes));

    // Oversized Content-Length rejected with 413.
    const overRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/attachments`,
      headers: {
        authorization: `Bearer ${journal.token}`,
        'content-type': 'application/octet-stream',
        'content-length': String(attachmentLimits.maxBytesPerFile + 1),
        'x-pier-filename': 'huge.zip',
      },
      payload: Buffer.from('x'),
    });
    assert.equal(overRes.statusCode, 413);

    // Read-only share grant is blocked (403); reply share grant is allowed.
    const roGrant = await journal.issueSessionGrant(sessionId, 'read-only');
    const roRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/attachments`,
      headers: {
        authorization: `Bearer ${roGrant.token}`,
        'content-type': 'application/octet-stream',
        'x-pier-filename': 'blocked.txt',
      },
      payload: Buffer.from('blocked'),
    });
    assert.equal(roRes.statusCode, 403);

    const replyGrant = await journal.issueSessionGrant(sessionId, 'reply');
    const replyRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/attachments`,
      headers: {
        authorization: `Bearer ${replyGrant.token}`,
        'content-type': 'application/octet-stream',
        'x-pier-filename': 'allowed.txt',
      },
      payload: Buffer.from('allowed'),
    });
    assert.equal(replyRes.statusCode, 200);
  } finally {
    await app.close();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('remote device chunked upload writes multi-chunk file on remote node and rejects legacy nodes', async () => {
  const remoteDir = await mkdtemp(join(tmpdir(), 'pier-att-remote-'));
  const receiver = new AttachmentUploadReceiver(remoteDir);
  try {
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    const serve: DeviceRequestHandler = (name, schema, handler) => {
      handlers.set(name, async (input: unknown) => {
        const parsed = schema.parse(input);
        return handler(parsed);
      });
    };
    const fakeService = {
      authorize: async () => ({}),
    } as unknown as PierService;
    registerDeviceAttachmentHandlers(serve, {
      stateDir: remoteDir,
      service: fakeService,
      receiver,
      assertSendSession: async () => {},
    });

    const deviceId = randomUUID();
    const localSession = `sample.${'a'.repeat(24)}.remote-1`;
    const hub = createTestHub({ online: true, supportsAttachments: true, handlers });

    // Multi-chunk payload (> 2 chunks = 1.25 MiB).
    const multiChunk = randomBytes(ATTACHMENT_RPC_CHUNK_BYTES * 2 + 123_456);
    const result = await uploadAttachmentToRemoteDevice({
      hub,
      deviceId,
      sessionId: localSession,
      filename: 'big-skill.zip',
      mediaType: 'application/zip',
      totalBytes: multiChunk.byteLength,
      stream: Readable.from([
        multiChunk.subarray(0, 300_000),
        multiChunk.subarray(300_000, 900_000),
        multiChunk.subarray(900_000),
      ]),
    });

    assert.equal(result.name, 'big-skill.zip');
    assert.equal(result.size, multiChunk.byteLength);
    assert.ok(result.path.startsWith(join(remoteDir, 'attachments')));
    assert.equal(result.sha256, createHash('sha256').update(multiChunk).digest('hex'));
    assert.deepEqual(await readFile(result.path), multiChunk);
    assert.equal(receiver.activeCount, 0);

    // Legacy node without sessionAttachments capability fails explicitly with 501.
    const legacyHub = createTestHub({ online: true, supportsAttachments: false, handlers });
    await assert.rejects(
      () =>
        uploadAttachmentToRemoteDevice({
          hub: legacyHub,
          deviceId,
          sessionId: localSession,
          filename: 'legacy.zip',
          stream: Readable.from([Buffer.from('abc')]),
        }),
      (err: unknown) =>
        err instanceof PierError && err.status === 501 && err.code === 'node_upgrade_required',
    );
  } finally {
    await receiver.disposeAll();
    await rm(remoteDir, { recursive: true, force: true });
  }
});

function createPartialWriteOpener(mode: 'half' | 'zero'): AttachmentFileOpener {
  return async (path, flags, fileMode) => {
    const real = await open(path, flags, fileMode);
    return {
      async write(buffer, offset = 0, length = buffer.byteLength - offset) {
        if (mode === 'zero') {
          return { bytesWritten: 0 };
        }
        const sliceLen = Math.max(1, Math.floor(length / 2));
        return real.write(buffer, offset, sliceLen);
      },
      close: () => real.close(),
    };
  };
}

test('P1-3: local and remote uploads loop through partial writes and fail+cleanup on zero-progress writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-att-partial-'));
  try {
    const payload = randomBytes(4096);
    const expectedHash = createHash('sha256').update(payload).digest('hex');

    const localUploaded = await writeAttachmentStream({
      stateDir: dir,
      scopeId: 'session:partial-local',
      filename: 'partial.bin',
      stream: Readable.from([payload]),
      openFile: createPartialWriteOpener('half'),
    });
    assert.equal(localUploaded.size, payload.byteLength);
    assert.equal(localUploaded.sha256, expectedHash);
    assert.deepEqual(await readFile(localUploaded.path), payload);

    await assert.rejects(
      () =>
        writeAttachmentStream({
          stateDir: dir,
          scopeId: 'session:partial-local',
          filename: 'zero.bin',
          stream: Readable.from([payload]),
          openFile: createPartialWriteOpener('zero'),
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'attachment_write_failed' && err.status === 500,
    );
    const localFiles = await readdir(dirname(localUploaded.path));
    assert.equal(
      localFiles.some((f) => f.startsWith('.tmp-')),
      false,
    );

    const halfReceiver = new AttachmentUploadReceiver(dir, undefined, {
      openFile: createPartialWriteOpener('half'),
    });
    const uploadId = randomUUID();
    await halfReceiver.begin({
      uploadId,
      scopeId: 'session:partial-remote',
      filename: 'remote-partial.bin',
    });
    await halfReceiver.chunk({ uploadId, seq: 0, dataBase64: payload.toString('base64') });
    const remoteUploaded = await halfReceiver.finish(uploadId);
    assert.equal(remoteUploaded.size, payload.byteLength);
    assert.equal(remoteUploaded.sha256, expectedHash);
    assert.deepEqual(await readFile(remoteUploaded.path), payload);

    const zeroReceiver = new AttachmentUploadReceiver(dir, undefined, {
      openFile: createPartialWriteOpener('zero'),
    });
    const zeroId = randomUUID();
    await zeroReceiver.begin({
      uploadId: zeroId,
      scopeId: 'session:partial-remote',
      filename: 'remote-zero.bin',
    });
    await assert.rejects(
      () =>
        zeroReceiver.chunk({ uploadId: zeroId, seq: 0, dataBase64: payload.toString('base64') }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'attachment_write_failed' && err.status === 500,
    );
    assert.equal(zeroReceiver.activeCount, 0);
    const remoteFiles = await readdir(dirname(remoteUploaded.path));
    assert.equal(
      remoteFiles.some((f) => f.startsWith('.tmp-')),
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('E1: sanitizeAttachmentFilename caps multi-byte CJK filenames by UTF-8 byte length and writes safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-att-utf8-'));
  try {
    const rawName = '测'.repeat(80) + '.zip';
    const sanitized = sanitizeAttachmentFilename(rawName);
    assert.ok(sanitized.endsWith('.zip'));
    assert.ok(Buffer.byteLength(sanitized, 'utf8') <= MAX_ATTACHMENT_FILENAME_UTF8_BYTES);

    const uploaded = await writeAttachmentStream({
      stateDir: dir,
      scopeId: 'session:utf8',
      filename: rawName,
      stream: Readable.from([Buffer.from('zip-bytes')]),
    });
    assert.ok(uploaded.name.endsWith('.zip'));
    assert.ok(Buffer.byteLength(uploaded.name, 'utf8') <= MAX_ATTACHMENT_FILENAME_UTF8_BYTES);
    assert.deepEqual(await readFile(uploaded.path), Buffer.from('zip-bytes'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('E2: disposeAll during concurrent begin() closes handle and removes temporary file immediately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-att-begin-dispose-'));
  try {
    let releaseOpen!: () => void;
    let enteredOpen!: () => void;
    const openEntered = new Promise<void>((resolve) => {
      enteredOpen = resolve;
    });
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let createdTmpPath = '';
    let closedCount = 0;

    const receiver = new AttachmentUploadReceiver(dir, undefined, {
      openFile: async (path, flags, mode) => {
        createdTmpPath = path;
        enteredOpen();
        await openGate;
        const real = await open(path, flags, mode);
        return {
          write: (buf, off, len) => real.write(buf, off, len),
          close: async () => {
            closedCount += 1;
            await real.close();
          },
        };
      },
    });

    const uploadId = randomUUID();
    const beginPromise = receiver.begin({
      uploadId,
      scopeId: 'session:concurrent-dispose',
      filename: 'inflight.zip',
    });
    await openEntered;
    assert.equal(receiver.pendingBeginCount, 1);

    await receiver.disposeAll();
    releaseOpen();

    await assert.rejects(
      () => beginPromise,
      (err: unknown) =>
        err instanceof PierError && err.code === 'upload_aborted' && err.status === 499,
    );
    assert.equal(receiver.activeCount, 0);
    assert.equal(receiver.pendingBeginCount, 0);
    assert.equal(closedCount, 1);
    await assert.rejects(() => stat(createdTmpPath), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
