import {
  agentIdPattern,
  agentName,
  normalizeTrustDomain,
  type Adapter,
  type Agent,
  type TrustDomain,
} from './index.ts';
import type { Binding } from './service.ts';

export interface ServiceBindingRoot {
  agent: Agent;
  label: string;
  sourcePrefix: string;
  rootDir: string;
  identityNamespace: Agent;
  readonly trustDomain?: TrustDomain;
}

export function validateServiceBindings(
  bindings: readonly Binding[],
  computePrefix: (identityNamespace: Agent, source: string) => string,
): {
  nextBindings: Map<string, Adapter>;
  nextRoots: Map<string, ServiceBindingRoot>;
  nextLabels: Map<Agent, string>;
} {
  const nextBindings = new Map<string, Adapter>();
  const nextRoots = new Map<string, ServiceBindingRoot>();
  const nextLabels = new Map<Agent, string>();
  for (const {
    adapter,
    source,
    label,
    identityNamespace = adapter.agent,
    trustDomain,
  } of bindings) {
    if (!source) throw new Error('a stable source identity is required');
    if (!agentIdPattern.test(adapter.agent) || !agentIdPattern.test(identityNamespace))
      throw new Error('invalid runtime identity');
    const resolvedTrustDomain = normalizeTrustDomain(trustDomain ?? adapter.trustDomain);
    if (label) {
      const previous = nextLabels.get(adapter.agent);
      if (previous && previous !== label)
        throw new Error('conflicting runtime labels: ' + adapter.agent);
      nextLabels.set(adapter.agent, label);
    }
    const key = computePrefix(identityNamespace, source);
    const existing = nextBindings.get(key);
    if (existing) {
      throw new Error(
        `duplicate source: ${key} (runtime "${adapter.agent}" conflicts with "${existing.agent}" on "${source}"; check runtimes.json or inherited environment variables such as CLAUDE_CONFIG_DIR)`,
      );
    }
    nextBindings.set(key, adapter);
    nextRoots.set(key, {
      agent: adapter.agent,
      label: agentName(adapter.agent, nextLabels.get(adapter.agent)),
      sourcePrefix: key,
      rootDir: source,
      identityNamespace,
      ...(resolvedTrustDomain && { trustDomain: resolvedTrustDomain }),
    });
  }
  return { nextBindings, nextRoots, nextLabels };
}
