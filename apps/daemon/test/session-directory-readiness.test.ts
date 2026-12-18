import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PierError, type Adapter, type NativeSession } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { EventStore } from '../src/event-store.ts';
import { SessionDirectory } from '../src/session-directory.ts';

function nativeSession(): NativeSession {
  return {
    nativeId: 'native-one',
    title: '已发布会话',
    cwd: '/project',
    updatedAt: '2026-05-01T00:00:00.000Z',
  };
}

function serviceWithOneSource() {
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [nativeSession()];
    },
    async lookup(id) {
      if (id !== 'native-one') throw new PierError('session_not_found', 'missing', 404);
      return nativeSession();
    },
    async read() {
      return {
        session: nativeSession(),
        access: { mode: 'read-only' as const, reason: '测试历史' },
        messages: [],
      };
    },
    async send() {
      throw new Error('unexpected send');
    },
  };
  return new PierService([{ adapter, source: '/project' }], () => true);
}

test('a missing fresh generation serves the durable snapshot as stale instead of 503', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-directory-stale-'));
  const events = new EventStore(dir);
  const service = serviceWithOneSource();
  try {
    const list = await service.localList('reconcile');
    events.catalog(list, (id, cwd) => service.visibleRecord(id, cwd), service.agents, {
      mode: 'reconcile',
      request: 1,
    });

    const directory = new SessionDirectory(
      events,
      service,
      new AbortController().signal,
      undefined,
      { readyTimeoutMs: 120, pollIntervalMs: 20 },
    );

    const started = Date.now();
    const local = await directory.local(99);
    assert.ok(Date.now() - started >= 100, 'the readiness gate must elapse before fallback');
    assert.equal(local.stale, true);
    assert.equal(local.list.sessions.length, 1);
    assert.equal(local.list.sessions[0].title, '已发布会话');

    const read = await directory.read(99);
    assert.equal(read.catalog.refreshState, 'stale');
    assert.equal(read.sessions.length, 1);
  } finally {
    events.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a completed requested generation is served fresh without the stale marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-directory-fresh-'));
  const events = new EventStore(dir);
  const service = serviceWithOneSource();
  try {
    const list = await service.localList('reconcile');
    events.catalog(list, (id, cwd) => service.visibleRecord(id, cwd), service.agents, {
      mode: 'reconcile',
      request: 7,
    });
    const directory = new SessionDirectory(
      events,
      service,
      new AbortController().signal,
      undefined,
      { readyTimeoutMs: 120, pollIntervalMs: 20 },
    );

    const read = await directory.read(7);
    assert.equal(read.catalog.refreshState, undefined);
    assert.equal(read.sessions.length, 1);
  } finally {
    events.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a never-published catalog still fails with catalog_unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-directory-empty-'));
  const events = new EventStore(dir);
  const service = serviceWithOneSource();
  try {
    const directory = new SessionDirectory(
      events,
      service,
      new AbortController().signal,
      undefined,
      { readyTimeoutMs: 60, pollIntervalMs: 20 },
    );
    await assert.rejects(
      directory.local(0),
      (error: unknown) =>
        error instanceof PierError && error.code === 'catalog_unavailable' && error.status === 503,
    );
  } finally {
    events.close();
    await rm(dir, { recursive: true, force: true });
  }
});
