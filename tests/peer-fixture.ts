import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

export function peerAdapter(cwd: string) {
  const sessions: NativeSession[] = ['source', 'target', 'ref'].map((nativeId, i) => ({
    nativeId,
    title: ['Origin', 'Receiver', 'Reference'][i],
    cwd,
    updatedAt: '2026-01-01T00:00:00Z',
    activity: { state: 'idle' },
  }));
  const history: Record<string, Message[]> = {
    source: [{ id: 'source-answer', role: 'assistant', text: 'Source preview content' }],
    target: [],
    ref: [{ id: 'ref-answer', role: 'assistant', text: 'Reference preview content' }],
  };
  const lookup = async (id: string) => sessions.find((s) => s.nativeId === id)!;
  const adapter: Adapter = {
    agent: 'codex',
    list: async () => sessions,
    lookup,
    read: async (id) => ({
      session: await lookup(id),
      messages: history[id].slice(),
      access: { mode: 'reply' },
    }),
    send: async (id, text, _images, _settings, ctx) => {
      history[id].push({
        id: 'user-' + history[id].length,
        role: 'user',
        text,
        sourceMessageId: ctx?.requestId,
      });
      return { nativeId: id };
    },
  };
  return { adapter, history };
}
export async function peerFixture(t: TestContext, web = false, plugins: PierPlugin[] = []) {
  const stateDir = await mkdtemp(join(tmpdir(), 'peer-'));
  const { adapter, history } = peerAdapter(stateDir);
  const start = async () => {
    const hub = await createPierHub({
      stateDir,
      name: 'Center',
      plugins,
      env: {},
      bindings: [{ adapter, source: stateDir }],
      webRoot: web ? resolve('apps/web/dist') : undefined,
    });
    const baseUrl = await hub.listen({ port: 0 });
    const client = new PierClient({ baseUrl, token: hub.masterToken });
    return { client, hub, baseUrl };
  };
  let active = await start();
  t.after(async () => {
    await active.hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const catalog = await active.client.list();
  const id = (nativeId: string) => catalog.sessions.find((s) => s.nativeId === nativeId)!.id;
  return {
    ...active,
    source: id('source'),
    target: id('target'),
    ref: id('ref'),
    history,
    stateDir,
    env: { HOME: stateDir, PIER_PORT: new URL(active.baseUrl).port, PIER_STATE_DIR: stateDir },
    async restart() {
      await active.hub.close();
      active = await start();
      return active.client;
    },
  };
}
