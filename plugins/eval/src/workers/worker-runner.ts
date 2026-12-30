import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { WorkerTrackCode } from '../model.ts';
import { createIsolatedSandbox, type IsolationStrategy } from '../sandbox-isolation.ts';
import {
  checksToAssertions,
  type LeaderReviewFeedback,
  type WorkerFailureMode,
  type WorkerSandboxFileMap,
  type WorkerSandboxSpec,
  type WorkerVerificationResult,
} from './types.ts';
import { w1FrontendSandbox, w2BackendSandbox } from './w1-w2-sandboxes.ts';
import { w3ReviewSandbox, w4DebugSandbox } from './w3-w4-sandboxes.ts';

export const allWorkerSandboxes: readonly WorkerSandboxSpec[] = [
  w1FrontendSandbox,
  w2BackendSandbox,
  w3ReviewSandbox,
  w4DebugSandbox,
];

const sandboxMap = new Map<WorkerTrackCode, WorkerSandboxSpec>(
  allWorkerSandboxes.map((s) => [s.code, s]),
);

export function getWorkerSandbox(code: WorkerTrackCode): WorkerSandboxSpec | undefined {
  return sandboxMap.get(code);
}

function writeFileMap(
  ctx: ReturnType<typeof createIsolatedSandbox>,
  files: WorkerSandboxFileMap,
): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = ctx.resolveSafePath(relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
}

export interface WorkerClosedLoopResult {
  code: WorkerTrackCode;
  isolationStrategy: IsolationStrategy;
  round1: WorkerVerificationResult;
  leaderFeedback: LeaderReviewFeedback | null;
  round2: WorkerVerificationResult | null;
  finalPassed: boolean;
  finalScore: number;
  firstPassPassed: boolean;
  reworkConverged: boolean | null;
  regressedChecks: string[];
  failureModes: WorkerFailureMode[];
  assertions: ReturnType<typeof checksToAssertions>;
}

export function buildLeaderFeedbackFromVerification(
  result: WorkerVerificationResult,
): LeaderReviewFeedback {
  const failed = result.checks.filter((c) => !c.passed);
  return {
    rootCause: failed.map((f) => `${f.id}: ${f.detail}`).join('; '),
    defects: failed.map((f) => f.description),
    minimalFixInstruction: `Fix failing checks (${failed.map((f) => f.id).join(', ')}) without regressing passing checks.`,
  };
}

export async function runWorkerClosedLoop(options: {
  code: WorkerTrackCode;
  produceRound1Patch: (spec: WorkerSandboxSpec) => Promise<WorkerSandboxFileMap>;
  produceRound2Patch?: (
    spec: WorkerSandboxSpec,
    feedback: LeaderReviewFeedback,
  ) => Promise<WorkerSandboxFileMap>;
  preferBwrap?: boolean;
  signal?: AbortSignal;
}): Promise<WorkerClosedLoopResult> {
  const spec = getWorkerSandbox(options.code);
  if (!spec) {
    throw new Error(`Unknown worker sandbox track: ${options.code}`);
  }
  const sandbox = createIsolatedSandbox({
    prefix: `pier-eval-${options.code.toLowerCase()}-`,
    preferBwrap: options.preferBwrap ?? false,
  });
  try {
    mkdirSync(sandbox.homeDir, { recursive: true });
    mkdirSync(sandbox.workDir, { recursive: true });
    writeFileMap(sandbox, spec.initialFiles);

    const patch1 = await options.produceRound1Patch(spec);
    writeFileMap(sandbox, patch1);
    const round1 = await spec.verify(sandbox, options.signal);

    if (round1.passed || !options.produceRound2Patch) {
      return {
        code: spec.code,
        isolationStrategy: sandbox.strategy,
        round1,
        leaderFeedback: null,
        round2: null,
        finalPassed: round1.passed,
        finalScore: round1.score,
        firstPassPassed: round1.passed,
        reworkConverged: null,
        regressedChecks: [],
        failureModes: round1.failureModes,
        assertions: checksToAssertions(round1.checks),
      };
    }

    const feedback = buildLeaderFeedbackFromVerification(round1);
    const patch2 = await options.produceRound2Patch(spec, feedback);
    writeFileMap(sandbox, patch2);
    const round2 = await spec.verify(sandbox, options.signal);

    const r1PassedIds = new Set(round1.checks.filter((c) => c.passed).map((c) => c.id));
    const regressedChecks = round2.checks
      .filter((c) => !c.passed && r1PassedIds.has(c.id))
      .map((c) => c.id);
    const failureModes = Array.from(
      new Set<WorkerFailureMode>([
        ...round2.failureModes,
        ...(regressedChecks.length > 0 ? (['fix_a_break_b'] as const) : []),
      ]),
    );

    return {
      code: spec.code,
      isolationStrategy: sandbox.strategy,
      round1,
      leaderFeedback: feedback,
      round2,
      finalPassed: round2.passed,
      finalScore: round2.score,
      firstPassPassed: false,
      reworkConverged: round2.passed,
      regressedChecks,
      failureModes,
      assertions: checksToAssertions(round2.checks),
    };
  } finally {
    sandbox.cleanup();
  }
}
