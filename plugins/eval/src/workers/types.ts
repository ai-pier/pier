import type { EvalAssertionResult, WorkerTrackCode } from '../model.ts';
import type { SandboxExecutionContext } from '../sandbox-isolation.ts';

export type WorkerFailureMode =
  | 'typecheck_failure'
  | 'test_failure'
  | 'silent_fallback_masking'
  | 'fix_a_break_b'
  | 'style_responsive_gap'
  | 'production_any_leak'
  | 'missed_critical_bug'
  | 'false_positive_review';

export interface WorkerSandboxFileMap {
  readonly [relativePath: string]: string;
}

export interface WorkerCheckItem {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
  failureMode?: WorkerFailureMode;
}

export interface WorkerVerificationResult {
  passed: boolean;
  score: number;
  checks: WorkerCheckItem[];
  failureModes: WorkerFailureMode[];
}

export interface LeaderReviewFeedback {
  rootCause: string;
  defects: string[];
  minimalFixInstruction: string;
}

export interface WorkerSandboxSpec {
  code: WorkerTrackCode;
  role: 'work-frontend' | 'work-backend' | 'review' | 'debug';
  title: string;
  summary: string;
  initialFiles: WorkerSandboxFileMap;
  /** Reference clean patch applied during deterministic dry-run. */
  goldenPatch: WorkerSandboxFileMap;
  verify(
    ctx: SandboxExecutionContext,
    signal?: AbortSignal,
  ): WorkerVerificationResult | Promise<WorkerVerificationResult>;
}

export function checksToAssertions(checks: readonly WorkerCheckItem[]): EvalAssertionResult[] {
  return checks.map((c) => ({
    id: c.id,
    description: c.description,
    passed: c.passed,
    detail: c.detail,
  }));
}
