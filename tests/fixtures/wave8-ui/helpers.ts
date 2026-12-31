import { randomUUID } from 'node:crypto';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeSession,
  type TurnSummary,
} from '../../../packages/core/src/index.ts';

export interface MutableWave8Session {
  session: NativeSession;
  messages: Message[];
  turns: TurnSummary[];
  readDelayMs?: number;
}

export function buildLongRichSessionMessages(
  exchangeCount: number,
  stepsPerExchange = 8,
): { messages: Message[]; turns: TurnSummary[] } {
  const messages: Message[] = [];
  const turns: TurnSummary[] = [];
  const baseMs = Date.UTC(2026, 11, 20, 8, 0, 0);
  let seq = 0;

  for (let ex = 0; ex < exchangeCount; ex += 1) {
    const round = ex + 1;
    const turnId = `w8-turn-${round}`;
    const startMs = baseMs + ex * 45_000;
    turns.push({
      id: turnId,
      status: 'completed',
      startedAt: new Date(startMs).toISOString(),
      durationMs: 9_000,
    });

    messages.push({
      id: `w8-u-${round}`,
      turnId,
      role: 'user',
      text: `Turn ${round}: Inspect incremental catalog sync and verify virtualized window marker W8_PROMPT_${round}.`,
      at: new Date(startMs).toISOString(),
    });

    for (let step = 0; step < stepsPerExchange; step += 1) {
      const stepMs = startMs + (step + 1) * 600;
      messages.push({
        id: `w8-m-${++seq}`,
        turnId,
        role: 'tool',
        text: `tool-step-${round}-${step}`,
        at: new Date(stepMs).toISOString(),
        completedAt: new Date(stepMs + 250).toISOString(),
        presentation: {
          kind: 'tool',
          name: step % 2 === 0 ? 'bash' : 'read',
          status: 'completed',
          command:
            step % 2 === 0 ? { text: `node scripts/verify-round-${round}-${step}.mjs` } : undefined,
          readPath: step % 2 === 1 ? `packages/react/src/flow-window/part-${step}.ts` : undefined,
        },
      });
    }

    messages.push({
      id: `w8-a-${round}`,
      turnId,
      role: 'assistant',
      phase: 'final_answer',
      text:
        `### Window Report · Round ${round}\n\n` +
        `Verified bounded exchange rendering for \`W8_EXCHANGE_${round}\`.\n\n` +
        `\`\`\`ts\nexport const round${round} = { anchorDriftPx: 0.2, virtualized: true };\n\`\`\``,
      at: new Date(startMs + 8_500).toISOString(),
    });
  }

  return { messages, turns };
}

export function createMutableWave8Adapter(initial: readonly MutableWave8Session[]) {
  const byId = new Map<string, MutableWave8Session>();
  for (const item of initial) {
    byId.set(item.session.nativeId, item);
  }
  const readCalls: string[] = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...byId.values()].map((item) => ({ ...item.session }));
    },
    async lookup(id) {
      const found = byId.get(id);
      if (!found) throw new PierError('session_not_found', 'Session not found', 404);
      return { ...found.session };
    },
    async read(id, options) {
      readCalls.push(id);
      const found = byId.get(id);
      if (!found) throw new PierError('session_not_found', 'Session not found', 404);
      if (found.readDelayMs && found.readDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, found.readDelayMs));
      }
      const recentTurns = options?.recentTurns;
      if (recentTurns && recentTurns > 0 && found.turns.length > recentTurns) {
        const keptTurns = found.turns.slice(-recentTurns);
        const keptIds = new Set(keptTurns.map((t) => t.id));
        const keptMessages = found.messages.filter((m) => !m.turnId || keptIds.has(m.turnId));
        return {
          session: { ...found.session },
          messages: keptMessages,
          turns: keptTurns,
          history: { before: keptMessages[0]?.id },
          access: { mode: 'reply' },
        };
      }
      return {
        session: { ...found.session },
        messages: found.messages,
        turns: found.turns,
        access: { mode: 'reply' },
      };
    },
    async readHistory(id, options) {
      const found = byId.get(id);
      if (!found) throw new PierError('session_not_found', 'Session not found', 404);
      const beforeIdx = options.before
        ? found.messages.findIndex((m) => m.id === options.before)
        : found.messages.length;
      const end = beforeIdx >= 0 ? beforeIdx : found.messages.length;
      const sliceTurns = options.turns ?? 24;
      const start = Math.max(0, end - sliceTurns * 10);
      const chunk = found.messages.slice(start, end);
      const keptTurnIds = new Set(
        chunk.map((m) => m.turnId).filter((t): t is string => Boolean(t)),
      );
      return {
        source: { nativeId: found.session.nativeId, cwd: found.session.cwd },
        messages: chunk,
        turns: found.turns.filter((t) => keptTurnIds.has(t.id)),
        history: start > 0 ? { before: chunk[0]?.id } : {},
      };
    },
    async send(id) {
      return { nativeId: id, turnId: randomUUID() };
    },
  };

  return {
    adapter,
    byId,
    readCalls,
    upsertSession(item: MutableWave8Session) {
      byId.set(item.session.nativeId, item);
    },
    removeSession(nativeId: string) {
      byId.delete(nativeId);
    },
    updateTitle(nativeId: string, title: string, updatedAt: string) {
      const item = byId.get(nativeId);
      if (!item) return;
      item.session = { ...item.session, title, updatedAt };
    },
  };
}

export interface RequestCounter {
  readonly counts: Map<string, number>;
  count(method: string, path: string): number;
  countByActor(actor: string, method: string, path: string): number;
  reset(): void;
}

interface HookableRequest {
  url: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

interface HookableServer {
  addHook(name: 'onRequest', fn: (req: HookableRequest) => Promise<void> | void): unknown;
}

export function attachRequestCounter(
  server: HookableServer,
  resolveActor?: (authHeader: string | undefined, cookieHeader: string | undefined) => string,
): RequestCounter {
  const counts = new Map<string, number>();
  const actorCounts = new Map<string, number>();
  server.addHook('onRequest', async (req) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const pathKey =
      parsed.pathname === '/api/sessions' && parsed.searchParams.has('sinceRevision')
        ? '/api/sessions?delta'
        : parsed.pathname;
    const key = `${req.method.toUpperCase()} ${pathKey}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const actor = resolveActor
      ? resolveActor(
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
        )
      : 'default';
    const actorKey = `${actor}|${key}`;
    actorCounts.set(actorKey, (actorCounts.get(actorKey) ?? 0) + 1);
  });
  return {
    counts,
    count(method: string, path: string) {
      return counts.get(`${method.toUpperCase()} ${path}`) ?? 0;
    },
    countByActor(actor: string, method: string, path: string) {
      return actorCounts.get(`${actor}|${method.toUpperCase()} ${path}`) ?? 0;
    },
    reset() {
      counts.clear();
      actorCounts.clear();
    },
  };
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 20,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}
