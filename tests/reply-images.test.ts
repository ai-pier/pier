import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import type { Adapter, ReplyImage } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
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
