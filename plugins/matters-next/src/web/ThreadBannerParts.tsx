import type { Delegation, ReviewFinding } from './api.ts';

export function FindingsList({
  findings,
  isEn,
  testId,
}: {
  findings: readonly ReviewFinding[];
  isEn: boolean;
  testId: string;
}) {
  if (!findings.length) return null;
  return (
    <ul className="mn-findings-list" data-testid={testId}>
      {findings.map((item, index) => (
        <li key={`${item.title}-${index}`} className="mn-finding-item">
          <div className="mn-finding-head">
            <strong>{item.title}</strong>
            {item.location && <code className="mn-mono">{item.location}</code>}
          </div>
          {item.triggerPath && (
            <p className="mn-finding-meta">
              <span>{isEn ? 'Trigger: ' : '触发场景：'}</span>
              {item.triggerPath}
            </p>
          )}
          {item.fix && (
            <p className="mn-finding-meta">
              <span>{isEn ? 'Fix: ' : '改法：'}</span>
              {item.fix}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

export function dispatchModeLabel(mode: Delegation['dispatchMode'], isEn: boolean): string | null {
  if (mode === 'review') return isEn ? 'Read-only review' : '只读审查';
  if (mode === 'plan') return isEn ? 'Independent plan' : '盲出方案';
  return null;
}
