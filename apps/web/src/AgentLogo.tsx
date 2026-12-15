import { agentName, type Agent } from '@ai-pier/core';
import { appBase } from './environment.ts';

export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <span className="brand-mark" aria-hidden="true" style={{ width: size, height: size }}>
      <svg viewBox="0 0 24 24" width={size * 0.66} height={size * 0.66} fill="none">
        <path
          d="M4.5 7.5 12 3.5l7.5 4v9L12 20.5l-7.5-4v-9Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="2.6" fill="currentColor" />
        <path
          d="M12 3.5v5.9M19.5 7.5l-5.2 3.1M4.5 16.5l5.2-3.1"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

function runtimeTone(agent: Agent): string {
  const key = agent.toLowerCase();
  if (key.includes('claude')) return 'tone-claude';
  if (key.includes('codex')) return 'tone-codex';
  if (key.includes('agy-app')) return 'tone-agy-app';
  if (key.includes('agy')) return 'tone-agy';
  if (key.includes('workflow')) return 'tone-workflow';
  return 'tone-custom';
}

function RuntimeGlyph({ agent, name }: { agent: Agent; name: string }) {
  const key = agent.toLowerCase();
  if (key.includes('agy-app')) {
    return (
      <svg viewBox="0 0 20 20" width="13" height="13" fill="none" aria-hidden="true">
        <path
          d="M10 2.2 12.1 7.9 17.8 10l-5.7 2.1L10 17.8l-2.1-5.7L2.2 10l5.7-2.1L10 2.2Z"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (key.includes('agy')) {
    return (
      <svg viewBox="0 0 20 20" width="13" height="13" fill="none" aria-hidden="true">
        <path
          d="m4.5 6.5 4 3.5-4 3.5M10.5 13.5h5"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (key.includes('workflow')) {
    return (
      <svg viewBox="0 0 20 20" width="13" height="13" fill="none" aria-hidden="true">
        <rect x="3" y="3.5" width="5" height="5" rx="1.4" stroke="currentColor" strokeWidth="1.6" />
        <rect
          x="12"
          y="3.5"
          width="5"
          height="5"
          rx="1.4"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        <rect
          x="7.5"
          y="12"
          width="5"
          height="5"
          rx="1.4"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        <path d="M5.5 8.5v1.5h9V8.5M10 10v2" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    );
  }
  return <>{Array.from(name)[0]?.toUpperCase() || 'A'}</>;
}

export function AgentLogo({
  agent,
  label,
  decorative = false,
  size = 'md',
}: {
  agent: Agent;
  label?: string;
  decorative?: boolean;
  size?: 'sm' | 'md' | 'lg';
}) {
  const name = agentName(agent, label);
  if (agent === 'codex' || agent === 'claude') {
    return (
      <span className={`runtime-badge ${runtimeTone(agent)} size-${size}`}>
        <img src={appBase() + 'brands/' + agent + '.svg'} alt={decorative ? '' : name} />
      </span>
    );
  }
  return (
    <span
      className={`runtime-badge ${runtimeTone(agent)} size-${size}`}
      aria-hidden={decorative}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : name}
      title={name}
    >
      <RuntimeGlyph agent={agent} name={name} />
    </span>
  );
}
