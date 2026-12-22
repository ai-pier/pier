import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  routingPolicyPackSchema,
  routingProtocolVersion,
  type RoutingPolicyPack,
} from '@ai-pier/core/routing';

const maxPolicyBytes = 256 * 1024;
const candidatePolicyFilenames = ['active.json', 'managed-policy.json'] as const;

export type LoadedRoutingPolicy =
  | {
      status: 'default';
      revision: string;
    }
  | {
      status: 'active';
      path: string;
      policy: RoutingPolicyPack;
      revision: string;
    }
  | {
      status: 'expired';
      path: string;
      policy: RoutingPolicyPack;
      error: string;
      revision: string;
    }
  | {
      status: 'invalid';
      path: string;
      error: string;
      revision: string;
    };

export function routingPolicyDir(stateDir: string): string {
  return join(stateDir, 'routing-policies');
}

export function resolvePolicyPackPath(stateDir: string): string | undefined {
  const dir = routingPolicyDir(stateDir);
  for (const name of candidatePolicyFilenames) {
    const file = join(dir, name);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/**
 * Load and strictly validate `<stateDir>/routing-policies/active.json` (or `managed-policy.json`).
 * Missing file falls back cleanly to neutral open-source defaults.
 * Corrupted JSON, schema failures, unsupported protocol versions, or expired packs
 * are reported explicitly rather than silently pretending to succeed.
 */
export function loadRoutingPolicyPack(
  stateDir: string,
  nowMs: number = Date.now(),
): LoadedRoutingPolicy {
  const path = resolvePolicyPackPath(stateDir);
  if (!path) {
    return { status: 'default', revision: 'default' };
  }
  let rawText: string;
  try {
    const info = statSync(path);
    if (!info.isFile()) {
      return {
        status: 'invalid',
        path,
        error: 'Routing policy pack path is not a regular file',
        revision: 'invalid',
      };
    }
    if (info.size > maxPolicyBytes) {
      return {
        status: 'invalid',
        path,
        error: `Routing policy pack exceeds ${maxPolicyBytes} bytes`,
        revision: 'invalid',
      };
    }
    rawText = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'default', revision: 'default' };
    return {
      status: 'invalid',
      path,
      error: `Failed to read routing policy pack: ${error instanceof Error ? error.message : String(error)}`,
      revision: 'invalid',
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    return {
      status: 'invalid',
      path,
      error: `Malformed JSON in routing policy pack: ${error instanceof Error ? error.message : String(error)}`,
      revision: 'invalid',
    };
  }

  const parsed = routingPolicyPackSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path?.length ? `${first.path.join('.')}: ` : '';
    return {
      status: 'invalid',
      path,
      error: `Invalid routing policy pack schema (${where}${first?.message ?? 'validation failed'})`,
      revision: 'invalid',
    };
  }

  const policy = parsed.data;
  if (policy.minProtocolVersion > routingProtocolVersion) {
    return {
      status: 'invalid',
      path,
      error: `Routing policy pack requires protocol v${policy.minProtocolVersion}, current runtime supports v${routingProtocolVersion}`,
      revision: 'invalid',
    };
  }

  const digest = createHash('sha256').update(rawText).digest('hex').slice(0, 8);
  const revision = `${policy.packId ?? 'policy'}@${policy.packVersion}:${digest}`;

  if (policy.expiresAt) {
    const expiresMs = Date.parse(policy.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      return {
        status: 'expired',
        path,
        policy,
        error: `Routing policy pack ${policy.packVersion} expired at ${policy.expiresAt}`,
        revision: `expired:${revision}`,
      };
    }
  }

  return {
    status: 'active',
    path,
    policy,
    revision,
  };
}
