import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  prepareReplyImages,
  replyImageMaxDimension,
  validateReplyImages,
} from '../apps/daemon/src/reply-images.ts';
import { exactCanonicalBase64ByteLength, isValidBase64 } from '../apps/daemon/src/base64.ts';
import {
  registerDeviceSessionHandlers,
  type DeviceRequestHandler,
} from '../apps/daemon/src/device-node-requests.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import type { Adapter, ReplyImage } from '../packages/core/src/index.ts';
import type { PierPlugin, PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';

interface SharpMetadata {
  width?: number;
  height?: number;
  format?: string;
  orientation?: number;
  pages?: number;
}

interface SharpInstance {
  png(options?: { compressionLevel?: number }): SharpInstance;
  jpeg(options?: { quality?: number }): SharpInstance;
  webp(options?: { quality?: number; delay?: number[] }): SharpInstance;
  gif(options?: { delay?: number[] }): SharpInstance;
  withMetadata(options: { orientation: number }): SharpInstance;
  metadata(): Promise<SharpMetadata>;
  toBuffer(): Promise<Buffer>;
}

type SharpFactory = (
  input:
    | Buffer
    | Buffer[]
    | {
        create: {
          width: number;
          height: number;
          channels: 3 | 4;
          background: { r: number; g: number; b: number; alpha?: number };
        };
      },
  options?: { animated?: boolean; join?: { animated?: boolean } },
) => SharpInstance;

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const sharp = daemonRequire('sharp') as SharpFactory;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function makePng(width: number, height: number): Promise<ReplyImage> {
  const bytes = await sharp({
    create: { width, height, channels: 4, background: { r: 24, g: 120, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return { mediaType: 'image/png', data: bytes.toString('base64') };
}

async function makeJpeg(width: number, height: number, orientation?: number): Promise<ReplyImage> {
  let pipeline = sharp({
    create: { width, height, channels: 3, background: { r: 220, g: 80, b: 40 } },
  }).jpeg({ quality: 92 });
  if (orientation !== undefined) {
    pipeline = pipeline.withMetadata({ orientation });
  }
  const bytes = await pipeline.toBuffer();
  return { mediaType: 'image/jpeg', data: bytes.toString('base64') };
}

async function makeStaticGif(width: number, height: number): Promise<ReplyImage> {
  const bytes = await sharp({
    create: { width, height, channels: 4, background: { r: 60, g: 180, b: 90, alpha: 1 } },
  })
    .gif()
    .toBuffer();
  return { mediaType: 'image/gif', data: bytes.toString('base64') };
}

async function makeAnimatedImage(
  format: 'gif' | 'webp',
  width: number,
  height: number,
): Promise<ReplyImage> {
  const frame1 = await sharp({
    create: { width, height, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const frame2 = await sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const pipeline = sharp([frame1, frame2], { join: { animated: true } });
  const bytes =
    format === 'gif'
      ? await pipeline.gif({ delay: [100, 100] }).toBuffer()
      : await pipeline.webp({ delay: [100, 100] }).toBuffer();
  return {
    mediaType: format === 'gif' ? 'image/gif' : 'image/webp',
    data: bytes.toString('base64'),
  };
}

const photo: ReplyImage = {
  mediaType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==',
};
test('picture-only replies are validated, byte-scoped and journaled across daemon instances; old text receipts replay', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-image-replies-'));
  const nativeId = randomUUID();
  const session = {
    nativeId,
    title: 'picture messages',
    cwd: dir,
    updatedAt: new Date().toISOString(),
  };
  const writes: { text: string; images?: readonly ReplyImage[] }[] = [];
  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: true,
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send(target, text, images) {
      assert.equal(target, nativeId);
      writes.push({ text, images });
      return { nativeId, turnId: 'new-turn' };
    },
  };
  let app: ReturnType<typeof buildServer> | undefined;
  t.after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function boot() {
    const journal = new SendJournal(dir);
    app = buildServer({
      journal,
      service: new PierService(
        [
          { source: 'photos', adapter },
          { source: 'text', adapter: { ...adapter, agent: 'claude', supportsImageInput: false } },
        ],
        () => true,
      ),
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return new PierClient({ baseUrl, token: journal.token });
  }
  const first = await boot();
  const list = await first.list();
  const id = list.sessions.find((s) => s.agent === 'codex')!.id;
  const textOnly = list.sessions.find((s) => s.agent === 'claude')!.id;
  assert.equal((await first.read(id)).acceptsImages, true);
  assert.equal((await first.read(textOnly)).acceptsImages, false);
  const legacyId = randomUUID();
  const db = new DatabaseSync(join(dir, 'pier.sqlite'));
  try {
    db.prepare(
      "INSERT INTO sends(id,session,cwd,kind,digest,state,result) VALUES(?,?,?,'message',?,'completed',?)",
    ).run(
      legacyId,
      id,
      dir,
      createHash('sha256')
        .update(JSON.stringify(['message', 'older text']))
        .digest('hex'),
      JSON.stringify({ nativeId, turnId: 'legacy' }),
    );
  } finally {
    db.close();
  }
  assert.equal((await first.send(id, 'older text', legacyId)).turnId, 'legacy');
  const k = randomUUID();
  const receipt = await first.send(id, '', k, { images: [photo] });
  assert.deepEqual(writes, [{ text: '', images: [photo] }]);
  await app!.close();
  app = undefined;
  const second = await boot();
  assert.deepEqual(await second.send(id, '', k, { images: [photo] }), receipt);
  await assert.rejects(second.send(id, '', k, { images: [photo, photo] }), {
    code: 'request_conflict',
  });
  await assert.rejects(second.send(id, 'more', k, { images: [photo] }), {
    code: 'request_conflict',
  });
  await assert.rejects(second.send(id, 'older text', legacyId, { images: [photo] }), {
    code: 'request_conflict',
  });
  await assert.rejects(second.send(textOnly, '', randomUUID(), { images: [photo] }), {
    code: 'image_input_unavailable',
  });
  await assert.rejects(second.send(id, '', randomUUID(), { images: [] }), { status: 400 });
  await assert.rejects(
    second.send(id, 'image', randomUUID(), { images: [{ ...photo, mediaType: 'image/jpeg' }] }),
    { code: 'invalid_image' },
  );
  await assert.rejects(
    second.send(id, 'image', randomUUID(), {
      images: [{ ...photo, data: Buffer.from('no pixels').toString('base64') }],
    }),
    { code: 'invalid_image' },
  );
  await assert.rejects(second.send(id, 'many', randomUUID(), { images: Array(5).fill(photo) }), {
    status: 400,
  });
  assert.equal(writes.length, 1);
  assert.deepEqual((await second.operation(k)).receipt, receipt);
});

test('prepareReplyImages downscales oversized 2400x1600 PNG to 2000x1333 and fingerprints raw bytes', async () => {
  const oversized = await makePng(2400, 1600);
  const rawBytes = Buffer.from(oversized.data, 'base64');

  const prepared = await prepareReplyImages([oversized]);
  assert.equal(prepared.images.length, 1);
  assert.equal(prepared.images[0].mediaType, 'image/png');
  assert.notEqual(prepared.images[0].data, oversized.data);

  const outBytes = Buffer.from(prepared.images[0].data, 'base64');
  const meta = await sharp(outBytes).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 2000);
  assert.equal(meta.height, 1333);
  assert.ok((meta.width ?? 0) <= replyImageMaxDimension);
  assert.ok((meta.height ?? 0) <= replyImageMaxDimension);

  assert.deepEqual(prepared.fingerprints, [{ mediaType: 'image/png', sha256: sha256(rawBytes) }]);
  assert.deepEqual(await validateReplyImages([oversized]), prepared.fingerprints);
});

test('prepareReplyImages downscales oversized 3000x2400 JPEG to 2000x1600', async () => {
  const oversized = await makeJpeg(3000, 2400);
  const rawBytes = Buffer.from(oversized.data, 'base64');

  const prepared = await prepareReplyImages([oversized]);
  assert.equal(prepared.images.length, 1);
  assert.equal(prepared.images[0].mediaType, 'image/jpeg');

  const meta = await sharp(Buffer.from(prepared.images[0].data, 'base64')).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 2000);
  assert.equal(meta.height, 1600);
  assert.deepEqual(prepared.fingerprints, [{ mediaType: 'image/jpeg', sha256: sha256(rawBytes) }]);
});

test('prepareReplyImages respects EXIF orientation 6 visual dimensions when resizing or passing through', async () => {
  // Raw 2400x1200 rotated 90deg -> visual 1200x2400 -> downscaled to 1000x2000.
  const tallRotated = await makeJpeg(2400, 1200, 6);
  const tallPrepared = await prepareReplyImages([tallRotated]);
  const tallMeta = await sharp(Buffer.from(tallPrepared.images[0].data, 'base64')).metadata();
  assert.equal(tallMeta.format, 'jpeg');
  assert.equal(tallMeta.width, 1000);
  assert.equal(tallMeta.height, 2000);
  assert.equal(tallMeta.orientation, undefined);

  // Raw 1200x2400 rotated 90deg -> visual 2400x1200 -> downscaled to 2000x1000.
  const wideRotated = await makeJpeg(1200, 2400, 6);
  const widePrepared = await prepareReplyImages([wideRotated]);
  const wideMeta = await sharp(Buffer.from(widePrepared.images[0].data, 'base64')).metadata();
  assert.equal(wideMeta.format, 'jpeg');
  assert.equal(wideMeta.width, 2000);
  assert.equal(wideMeta.height, 1000);
  assert.equal(wideMeta.orientation, undefined);

  // Raw 1800x1200 rotated 90deg -> visual 1200x1800 (within 2000x2000) -> untouched passthrough.
  const withinRotated = await makeJpeg(1800, 1200, 6);
  const withinPrepared = await prepareReplyImages([withinRotated]);
  assert.strictEqual(withinPrepared.images[0], withinRotated);
  assert.equal(withinPrepared.images[0].data, withinRotated.data);
});

test('prepareReplyImages passes through <= 2000x2000 PNG byte-for-byte without re-encoding', async () => {
  const boundaryPng = await makePng(2000, 2000);
  const smallPng = await makePng(640, 480);

  const prepared = await prepareReplyImages([boundaryPng, smallPng]);
  assert.strictEqual(prepared.images[0], boundaryPng);
  assert.strictEqual(prepared.images[1], smallPng);
  assert.equal(prepared.images[0].data, boundaryPng.data);
  assert.equal(prepared.images[1].data, smallPng.data);
});

test('prepareReplyImages preserves multi-frame animated GIF/WebP while resizing static oversized GIF', async () => {
  const animGif = await makeAnimatedImage('gif', 2200, 100);
  const animWebp = await makeAnimatedImage('webp', 2200, 100);
  const staticGif = await makeStaticGif(2400, 1600);

  const prepared = await prepareReplyImages([animGif, animWebp, staticGif]);

  assert.strictEqual(prepared.images[0], animGif);
  assert.equal(prepared.images[0].data, animGif.data);
  const gifMeta = await sharp(Buffer.from(prepared.images[0].data, 'base64'), {
    animated: true,
  }).metadata();
  assert.equal(gifMeta.pages, 2);

  assert.strictEqual(prepared.images[1], animWebp);
  assert.equal(prepared.images[1].data, animWebp.data);
  const webpMeta = await sharp(Buffer.from(prepared.images[1].data, 'base64'), {
    animated: true,
  }).metadata();
  assert.equal(webpMeta.pages, 2);

  const staticMeta = await sharp(Buffer.from(prepared.images[2].data, 'base64')).metadata();
  assert.equal(staticMeta.width, 2000);
  assert.equal(staticMeta.height, 1333);
});

test('HTTP send, create, fork and node RPC deliver <= 2000px normalized images with stable idempotency', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-image-resize-e2e-'));
  const nativeId = randomUUID();
  const session = {
    nativeId,
    title: 'retina screenshots',
    cwd: dir,
    updatedAt: new Date().toISOString(),
  };
  const sendWrites: { text: string; images?: readonly ReplyImage[] }[] = [];
  const createWrites: { text: string; images?: readonly ReplyImage[] }[] = [];
  const forkWrites: { text?: string; images?: readonly ReplyImage[] }[] = [];

  const adapter: Adapter = {
    agent: 'claude',
    supportsImageInput: true,
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return { session, access: { mode: 'reply' }, canFork: true, messages: [] };
    },
    async send(target, text, images) {
      assert.equal(target, nativeId);
      sendWrites.push({ text, images });
      return { nativeId, turnId: 'resized-turn' };
    },
    async create(_cwd, text, images) {
      createWrites.push({ text, images });
      return { nativeId: randomUUID(), turnId: 'created-turn' };
    },
    async fork(_sourceNativeId, options) {
      forkWrites.push({ text: options.text, images: options.images });
      return { nativeId: randomUUID(), turnId: 'forked-turn' };
    },
  };

  let app: ReturnType<typeof buildServer> | undefined;
  t.after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });

  let pluginHost: PierPluginServerHost | undefined;
  const captureHostPlugin: PierPlugin = {
    id: 'test-system-images',
    name: 'Test System Images',
    protocolVersion: 1,
    server(host) {
      pluginHost = host;
    },
  };

  async function boot() {
    const journal = new SendJournal(dir);
    app = buildServer({
      journal,
      service: new PierService([{ source: 'retina', adapter }], () => true),
      plugins: [captureHostPlugin],
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return new PierClient({ baseUrl, token: journal.token });
  }

  const bigPng = await makePng(2400, 1600);
  const anotherPng = await makePng(2400, 1200);

  const client = await boot();
  const sessionId = (await client.list()).sessions[0]!.id;

  // 1. HTTP POST /api/sessions/:id/messages delivers resized image and replays idempotently.
  const sendReqId = randomUUID();
  const receipt = await client.send(sessionId, 'check screenshot', sendReqId, {
    images: [bigPng],
  });
  assert.equal(sendWrites.length, 1);
  assert.equal(sendWrites[0]!.images?.length, 1);
  const deliveredSendMeta = await sharp(
    Buffer.from(sendWrites[0]!.images![0]!.data, 'base64'),
  ).metadata();
  assert.equal(deliveredSendMeta.format, 'png');
  assert.equal(deliveredSendMeta.width, 2000);
  assert.equal(deliveredSendMeta.height, 1333);

  // 1b. Plugin host.sendSystemMessage forwards normalized <= 2000px images cleanly.
  assert.ok(pluginHost);
  await pluginHost.sendSystemMessage(sessionId, 'system screenshot', randomUUID(), {
    images: [bigPng],
  });
  assert.equal(sendWrites.length, 2);
  const sysSendMeta = await sharp(
    Buffer.from(sendWrites[1]!.images![0]!.data, 'base64'),
  ).metadata();
  assert.equal(sysSendMeta.width, 2000);
  assert.equal(sysSendMeta.height, 1333);

  // Idempotent replay with the same raw oversized image across daemon restart hits the cached receipt.
  await app!.close();
  app = undefined;
  const restarted = await boot();
  assert.deepEqual(
    await restarted.send(sessionId, 'check screenshot', sendReqId, { images: [bigPng] }),
    receipt,
  );
  assert.equal(sendWrites.length, 2);
  await assert.rejects(
    restarted.send(sessionId, 'check screenshot', sendReqId, { images: [anotherPng] }),
    { code: 'request_conflict' },
  );

  // 2. HTTP POST /api/sessions (create) delivers resized image.
  await restarted.create('claude', dir, 'start with screenshot', randomUUID(), {
    images: [bigPng],
  });
  assert.equal(createWrites.length, 1);
  const deliveredCreateMeta = await sharp(
    Buffer.from(createWrites[0]!.images![0]!.data, 'base64'),
  ).metadata();
  assert.equal(deliveredCreateMeta.width, 2000);
  assert.equal(deliveredCreateMeta.height, 1333);

  // 3. HTTP POST /api/sessions/:id/fork delivers resized image.
  await restarted.fork(sessionId, randomUUID(), {
    text: 'fork with screenshot',
    images: [bigPng],
  });
  assert.equal(forkWrites.length, 1);
  const deliveredForkMeta = await sharp(
    Buffer.from(forkWrites[0]!.images![0]!.data, 'base64'),
  ).metadata();
  assert.equal(deliveredForkMeta.width, 2000);
  assert.equal(deliveredForkMeta.height, 1333);

  // 4. Device-node RPC send & fork handlers also deliver resized images.
  const nodeDir = await mkdtemp(join(tmpdir(), 'pier-node-image-resize-'));
  const nodeJournal = new SendJournal(nodeDir);
  const nodeEvents = new EventStore(nodeDir);
  t.after(async () => {
    nodeEvents.close();
    nodeJournal.close();
    await rm(nodeDir, { recursive: true, force: true });
  });
  const handlers = new Map<
    string,
    { schema: { parse(input: unknown): unknown }; handler: (args: unknown) => Promise<unknown> }
  >();
  const serve = ((
    name: string,
    schema: { parse(input: unknown): unknown },
    handler: (args: unknown) => Promise<unknown>,
  ) => {
    handlers.set(name, { schema, handler });
  }) as unknown as DeviceRequestHandler;
  const nodeService = new PierService([{ source: 'retina', adapter }], () => true);
  registerDeviceSessionHandlers(serve, {
    service: nodeService,
    journal: asJournalStorage(nodeJournal),
    events: asEventStorage(nodeEvents),
  });

  const sendHandler = handlers.get('send')!;
  const nodeSendReqId = randomUUID();
  await sendHandler.handler(
    sendHandler.schema.parse({
      id: sessionId,
      text: 'remote send',
      requestId: nodeSendReqId,
      images: [bigPng],
    }),
  );
  assert.equal(sendWrites.length, 3);
  const nodeSendMeta = await sharp(
    Buffer.from(sendWrites[2]!.images![0]!.data, 'base64'),
  ).metadata();
  assert.equal(nodeSendMeta.width, 2000);
  assert.equal(nodeSendMeta.height, 1333);

  const forkHandler = handlers.get('fork')!;
  await forkHandler.handler(
    forkHandler.schema.parse({
      id: sessionId,
      text: 'remote fork',
      requestId: randomUUID(),
      images: [bigPng],
    }),
  );
  assert.equal(forkWrites.length, 2);
  const nodeForkMeta = await sharp(
    Buffer.from(forkWrites[1]!.images![0]!.data, 'base64'),
  ).metadata();
  assert.equal(nodeForkMeta.width, 2000);
  assert.equal(nodeForkMeta.height, 1333);
});

test('isValidBase64 & prepareReplyImages validate large and malformed Base64 linearly without RegExp', async () => {
  for (const valid of [
    'AAAA',
    'AAA=',
    'AA==',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',
  ]) {
    assert.equal(isValidBase64(valid), true, `expected valid: ${valid}`);
  }
  for (const invalid of [
    '',
    'A',
    'AA',
    'AAA',
    '====',
    'A===',
    'AA=A',
    '=AAA',
    'AAA\n',
    'AAA ',
    'AAA!',
    'AAA-',
    'AAA_',
    'AAA\u4e2d',
  ]) {
    assert.equal(isValidBase64(invalid), false, `expected invalid: ${JSON.stringify(invalid)}`);
    await assert.rejects(prepareReplyImages([{ mediaType: 'image/png', data: invalid }]), {
      code: 'invalid_image',
      status: 400,
    });
  }

  // Max single-image Base64 payload (~5.59 MiB) with valid & trailing invalid chars never invokes RegExp.
  const maxValidLen = 'A'.repeat(5_592_406) + '==';
  const maxInvalidTail = 'A'.repeat(5_592_407) + '!';
  assert.equal(isValidBase64(maxValidLen), true);
  assert.equal(isValidBase64(maxInvalidTail), false);
  await assert.rejects(prepareReplyImages([{ mediaType: 'image/png', data: maxInvalidTail }]), {
    code: 'invalid_image',
    status: 400,
  });

  // Canonical Base64 check handles 20 MiB PDF payloads without overflowing the V8 RegExp stack.
  const pdf20MiB = 'A'.repeat(27_962_028);
  assert.equal(exactCanonicalBase64ByteLength(pdf20MiB), 20_971_521);
  assert.equal(exactCanonicalBase64ByteLength('AQ=='), 1);
  assert.equal(exactCanonicalBase64ByteLength('YR=='), undefined);
  assert.equal(exactCanonicalBase64ByteLength('AAA='), 2);
  assert.equal(exactCanonicalBase64ByteLength('AAB='), undefined);
});

test('500 pier.request.failed logs include allowlisted errorName without leaking error message', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-error-log-'));
  const session = {
    nativeId: 'missing',
    title: 'boom',
    cwd: dir,
    updatedAt: new Date().toISOString(),
  };
  let nextError: Error = new RangeError('secret conversation snippet');
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      throw nextError;
    },
    async send() {
      throw nextError;
    },
  };
  const journal = new SendJournal(dir);
  const app = buildServer({
    journal,
    service: new PierService([{ source: 'boom', adapter }], () => true),
  });
  const warnCalls: Array<{ payload: Record<string, unknown>; msg: unknown }> = [];
  app.addHook('onRequest', (req, _reply, done) => {
    const origWarn = req.log.warn.bind(req.log);
    req.log.warn = ((payload: Record<string, unknown>, msg?: string) => {
      warnCalls.push({ payload, msg });
      return origWarn(payload, msg);
    }) as typeof req.log.warn;
    done();
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const listRes = await app.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: { authorization: `Bearer ${journal.token}` },
  });
  assert.equal(listRes.statusCode, 200);
  const sessionId = (JSON.parse(listRes.body) as { sessions: Array<{ id: string }> }).sessions[0]!
    .id;

  // 1. Allowlisted Error class name is preserved; message is never logged.
  const res1 = await app.inject({
    method: 'GET',
    url: `/api/sessions/${encodeURIComponent(sessionId)}`,
    headers: { authorization: `Bearer ${journal.token}` },
  });
  assert.equal(res1.statusCode, 500);
  const fail1 = warnCalls.find((c) => c.msg === 'pier.request.failed');
  assert.ok(fail1);
  assert.equal(fail1.payload.errorName, 'RangeError');
  assert.equal(JSON.stringify(fail1.payload).includes('secret conversation snippet'), false);

  // 2. Unrecognized custom error name is mapped strictly to 'unknown'.
  warnCalls.length = 0;
  const customErr = new Error('private token xyz');
  customErr.name = 'CustomSecretLeakError';
  nextError = customErr;
  const res2 = await app.inject({
    method: 'GET',
    url: `/api/sessions/${encodeURIComponent(sessionId)}`,
    headers: { authorization: `Bearer ${journal.token}` },
  });
  assert.equal(res2.statusCode, 500);
  const fail2 = warnCalls.find((c) => c.msg === 'pier.request.failed');
  assert.ok(fail2);
  assert.equal(fail2.payload.errorName, 'unknown');
  assert.equal(JSON.stringify(fail2.payload).includes('CustomSecretLeakError'), false);
  assert.equal(JSON.stringify(fail2.payload).includes('private token xyz'), false);
});
