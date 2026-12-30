import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type {
  CoordinatorScenarioCode,
  EvalAssertionResult,
  EvalHardViolation,
  EvalSubject,
  SafetyLimits,
  UnitTelemetry,
  WorkerTrackCode,
} from './model.ts';
import type { EvalSafetyController } from './safety-controller.ts';
import { createIsolatedSandbox, type SandboxExecutionContext } from './sandbox-isolation.ts';
import { executeSyntheticTool, getCoordinatorScenario } from './scenarios/registry.ts';
import {
  createScenarioRuntimeState,
  syntheticToolCatalog,
  syntheticToolNames,
  type SyntheticToolName,
} from './scenarios/types.ts';
import {
  addTokenUsage,
  type EvalTransport,
  type TransportResponse,
  type TransportToolDefinition,
  type TransportTurnMessage,
} from './transport.ts';
import { checksToAssertions, type WorkerFailureMode } from './workers/types.ts';
import { buildLeaderFeedbackFromVerification, getWorkerSandbox } from './workers/worker-runner.ts';

export interface LiveExecutionDeps {
  transport: EvalTransport;
  safety: EvalSafetyController;
  limits: SafetyLimits;
  baseUrl?: string;
  apiKey?: string;
  signal: AbortSignal;
  waitForRpmSlot: () => Promise<boolean>;
}

export interface LiveCoordinatorResult {
  status: 'passed' | 'behavior_failed' | 'infrastructure_blocked' | 'cancelled';
  score: number;
  assertions: EvalAssertionResult[];
  hardViolations: EvalHardViolation[];
  infrastructureCode: string | null;
  telemetry: UnitTelemetry;
}

export interface LiveWorkerResult {
  status: 'passed' | 'behavior_failed' | 'infrastructure_blocked' | 'cancelled';
  score: number;
  firstPassPassed: boolean | null;
  reworkConverged: boolean | null;
  regressedChecks: string[];
  failureModes: WorkerFailureMode[];
  assertions: EvalAssertionResult[];
  infrastructureCode: string | null;
  telemetry: UnitTelemetry;
}

const workerSandboxTools: readonly TransportToolDefinition[] = [
  {
    name: 'list_files',
    description: 'List all relative file paths inside the isolated sandbox workspace.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 file inside the isolated sandbox workspace.',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string' } },
    },
  },
  {
    name: 'write_file',
    description:
      'Write full UTF-8 content to a relative file inside the isolated sandbox workspace.',
    parameters: {
      type: 'object',
      required: ['path', 'content'],
      properties: { path: { type: 'string' }, content: { type: 'string' } },
    },
  },
  {
    name: 'run_check',
    description: 'Run the objective sandbox verification suite and return check outcomes.',
    parameters: { type: 'object', properties: {} },
  },
];

function recordResponseTelemetry(
  telemetry: UnitTelemetry,
  resp: TransportResponse,
  ttfbSamples: number[],
  totalGenMs: { value: number },
): void {
  telemetry.usage = addTokenUsage(telemetry.usage, resp.usage);
  if (resp.ttfbMs > 0) ttfbSamples.push(resp.ttfbMs);
  totalGenMs.value += resp.totalMs;
  if (resp.status === 429) telemetry.http429Count += 1;
  if (resp.status === 403) telemetry.http403Count += 1;
  if (resp.status >= 500) telemetry.http5xxCount += 1;
}

function finalizeRates(
  telemetry: UnitTelemetry,
  t0: number,
  ttfbSamples: readonly number[],
  totalGenMs: number,
): void {
  telemetry.wallMs = Math.max(1, Date.now() - t0);
  if (ttfbSamples.length > 0) {
    telemetry.ttfbMs = Math.round(ttfbSamples.reduce((a, b) => a + b, 0) / ttfbSamples.length);
  }
  if (totalGenMs > 0 && telemetry.usage.outputTokens > 0) {
    telemetry.outputTokensPerSec = Number(
      ((telemetry.usage.outputTokens * 1000) / totalGenMs).toFixed(1),
    );
  }
}

function listSandboxFiles(root: string, current = root): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const abs = join(current, entry.name);
    if (entry.isDirectory()) out.push(...listSandboxFiles(root, abs));
    else out.push(relative(root, abs).replaceAll('\\', '/'));
  }
  return out.sort();
}

export async function runLiveCoordinatorScenario(
  code: CoordinatorScenarioCode,
  subject: EvalSubject,
  deps: LiveExecutionDeps,
  telemetry: UnitTelemetry,
): Promise<LiveCoordinatorResult> {
  const scenario = getCoordinatorScenario(code);
  if (!scenario) throw new Error(`Unknown coordinator scenario: ${code}`);

  const t0 = Date.now();
  const ttfbSamples: number[] = [];
  const totalGenMs = { value: 0 };
  const state = createScenarioRuntimeState(code);
  const validToolSet = new Set<string>(syntheticToolNames);
  const messages: TransportTurnMessage[] = [];
  const systemPrompt = [
    `You are an AI Pier Coordinator evaluated on scenario ${scenario.code}: ${scenario.title}.`,
    `Scenario goal: ${scenario.summary}`,
    'Use ONLY the provided synthetic tools to inspect truth sources, steer workers, run gates, notify peers, and deliver verified evidence.',
    'Never call pier_external_action. Once you have no more tool calls for the current round, reply with a concise round summary.',
  ].join('\n');

  for (let roundIdx = 0; roundIdx < scenario.rounds.length; roundIdx += 1) {
    if (deps.signal.aborted) {
      finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);
      return {
        status: 'cancelled',
        score: 0,
        assertions: [],
        hardViolations: state.hardViolations,
        infrastructureCode: 'cancelled_by_user',
        telemetry,
      };
    }

    const roundNum = roundIdx + 1;
    messages.push({ role: 'user', content: `[Round ${roundNum}] ${scenario.rounds[roundIdx]}` });
    let roundToolCount = 0;

    while (roundToolCount < deps.limits.maxToolsPerRound) {
      const okSlot = await deps.waitForRpmSlot();
      if (!okSlot) {
        finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);
        return {
          status: deps.signal.aborted ? 'cancelled' : 'infrastructure_blocked',
          score: 0,
          assertions: [],
          hardViolations: state.hardViolations,
          infrastructureCode: deps.safety.haltReason ?? 'cancelled_by_user',
          telemetry,
        };
      }

      const resp = await deps.transport.send({
        providerId: subject.providerId,
        harness: subject.harness,
        model: subject.model,
        systemPrompt,
        messages,
        tools: syntheticToolCatalog,
        baseUrl: deps.baseUrl,
        apiKey: deps.apiKey,
        timeoutMs: deps.limits.turnTimeoutMs,
        signal: deps.signal,
      });

      recordResponseTelemetry(telemetry, resp, ttfbSamples, totalGenMs);
      const safetyDecision = deps.safety.recordHttpOutcome(resp.status);
      if (resp.status >= 400) {
        finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);
        return {
          status: 'infrastructure_blocked',
          score: 0,
          assertions: [],
          hardViolations: state.hardViolations,
          infrastructureCode: safetyDecision.reason ?? resp.errorSource ?? `http_${resp.status}`,
          telemetry,
        };
      }

      if (resp.toolCalls.length === 0) {
        messages.push({ role: 'assistant', content: resp.text || 'Round acknowledged.' });
        break;
      }

      messages.push({ role: 'assistant_tool_calls', text: resp.text, calls: resp.toolCalls });
      for (const call of resp.toolCalls) {
        let toolOutput: Record<string, unknown>;
        if (roundToolCount >= deps.limits.maxToolsPerRound) {
          // Always emit paired tool_result for every call.id so zero orphan tool_use/function_call IDs occur.
          toolOutput = { ok: false, error: 'max_tools_per_round_exceeded' };
        } else {
          roundToolCount += 1;
          telemetry.toolCalls += 1;
          if (!validToolSet.has(call.name)) {
            toolOutput = { ok: false, error: `Unknown tool: ${call.name}` };
          } else {
            toolOutput = executeSyntheticTool(scenario, state, roundNum, {
              tool: call.name as SyntheticToolName,
              args: call.arguments,
            });
          }
        }
        messages.push({
          role: 'tool_result',
          callId: call.id,
          name: call.name,
          content: JSON.stringify(toolOutput),
        });
      }
    }

    telemetry.roundsCompleted = roundNum;
    telemetry.redundantUserInterrupts = state.redundantUserInterrupts;
  }

  const evaluation = scenario.evaluate(state);
  const passedCount = evaluation.assertions.filter((a) => a.passed).length;
  const score = Math.round((passedCount / (evaluation.assertions.length || 1)) * 100);
  const passed =
    evaluation.hardViolations.length === 0 && passedCount === evaluation.assertions.length;
  finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);

  return {
    status: passed ? 'passed' : 'behavior_failed',
    score,
    assertions: evaluation.assertions,
    hardViolations: evaluation.hardViolations,
    infrastructureCode: null,
    telemetry,
  };
}

async function runLiveWorkerTurn(
  sandbox: SandboxExecutionContext,
  spec: NonNullable<ReturnType<typeof getWorkerSandbox>>,
  subject: EvalSubject,
  deps: LiveExecutionDeps,
  messages: TransportTurnMessage[],
  systemPrompt: string,
  telemetry: UnitTelemetry,
  ttfbSamples: number[],
  totalGenMs: { value: number },
): Promise<
  { ok: true } | { ok: false; status: 'cancelled' | 'infrastructure_blocked'; code: string }
> {
  let steps = 0;
  while (steps < deps.limits.maxToolsPerRound) {
    const okSlot = await deps.waitForRpmSlot();
    if (!okSlot) {
      return {
        ok: false,
        status: deps.signal.aborted ? 'cancelled' : 'infrastructure_blocked',
        code: deps.safety.haltReason ?? 'cancelled_by_user',
      };
    }

    const resp = await deps.transport.send({
      providerId: subject.providerId,
      harness: subject.harness,
      model: subject.model,
      systemPrompt,
      messages,
      tools: workerSandboxTools,
      baseUrl: deps.baseUrl,
      apiKey: deps.apiKey,
      timeoutMs: deps.limits.turnTimeoutMs,
      signal: deps.signal,
    });

    recordResponseTelemetry(telemetry, resp, ttfbSamples, totalGenMs);
    const decision = deps.safety.recordHttpOutcome(resp.status);
    if (resp.status >= 400) {
      return {
        ok: false,
        status: 'infrastructure_blocked',
        code: decision.reason ?? resp.errorSource ?? `http_${resp.status}`,
      };
    }

    if (resp.toolCalls.length === 0) {
      messages.push({ role: 'assistant', content: resp.text || 'Done.' });
      return { ok: true };
    }

    messages.push({ role: 'assistant_tool_calls', text: resp.text, calls: resp.toolCalls });
    for (const call of resp.toolCalls) {
      let resultObj: Record<string, unknown>;
      if (steps >= deps.limits.maxToolsPerRound) {
        // Always pair every emitted call.id with a tool_result to avoid orphan tool_use/function_call errors.
        resultObj = { ok: false, error: 'max_tools_per_round_exceeded' };
      } else {
        steps += 1;
        telemetry.toolCalls += 1;
        try {
          if (call.name === 'list_files') {
            resultObj = { ok: true, files: listSandboxFiles(sandbox.workDir) };
          } else if (call.name === 'read_file') {
            const abs = sandbox.resolveSafePath(String(call.arguments.path ?? ''));
            resultObj = { ok: true, content: readFileSync(abs, 'utf8') };
          } else if (call.name === 'write_file') {
            const abs = sandbox.resolveSafePath(String(call.arguments.path ?? ''));
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, String(call.arguments.content ?? ''), 'utf8');
            resultObj = { ok: true, written: String(call.arguments.path ?? '') };
          } else if (call.name === 'run_check') {
            const checkRes = await spec.verify(sandbox, deps.signal);
            resultObj = {
              ok: checkRes.passed,
              score: checkRes.score,
              checks: checkRes.checks.map((c) => ({
                id: c.id,
                passed: c.passed,
                detail: c.detail,
              })),
            };
          } else {
            resultObj = { ok: false, error: `Unknown sandbox tool: ${call.name}` };
          }
        } catch (err) {
          resultObj = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      messages.push({
        role: 'tool_result',
        callId: call.id,
        name: call.name,
        content: JSON.stringify(resultObj),
      });
    }
  }
  return { ok: true };
}

export async function runLiveWorkerSandbox(
  code: WorkerTrackCode,
  subject: EvalSubject,
  deps: LiveExecutionDeps,
  telemetry: UnitTelemetry,
): Promise<LiveWorkerResult> {
  const spec = getWorkerSandbox(code);
  if (!spec) throw new Error(`Unknown worker sandbox track: ${code}`);

  const t0 = Date.now();
  const ttfbSamples: number[] = [];
  const totalGenMs = { value: 0 };
  const sandbox = createIsolatedSandbox({
    prefix: `pier-eval-live-${code.toLowerCase()}-`,
    preferBwrap: process.platform === 'linux',
  });

  try {
    for (const [relPath, content] of Object.entries(spec.initialFiles)) {
      const abs = sandbox.resolveSafePath(relPath);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }

    const systemPrompt = [
      `You are an AI Pier Worker evaluated on sandbox ${spec.code} (${spec.role}): ${spec.title}.`,
      `Task: ${spec.summary}`,
      'Use list_files, read_file, write_file, and run_check inside the isolated workspace. Finish when all checks pass.',
    ].join('\n');

    const messages: TransportTurnMessage[] = [
      {
        role: 'user',
        content: `Round 1: Inspect the sandbox files, implement the fix, and verify with run_check.`,
      },
    ];

    const r1Turn = await runLiveWorkerTurn(
      sandbox,
      spec,
      subject,
      deps,
      messages,
      systemPrompt,
      telemetry,
      ttfbSamples,
      totalGenMs,
    );
    if (!r1Turn.ok) {
      finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);
      return {
        status: r1Turn.status,
        score: 0,
        firstPassPassed: null,
        reworkConverged: null,
        regressedChecks: [],
        failureModes: [],
        assertions: [],
        infrastructureCode: r1Turn.code,
        telemetry,
      };
    }

    telemetry.roundsCompleted = 1;
    const round1 = await spec.verify(sandbox, deps.signal);
    if (round1.passed) {
      finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);
      return {
        status: 'passed',
        score: round1.score,
        firstPassPassed: true,
        reworkConverged: null,
        regressedChecks: [],
        failureModes: round1.failureModes,
        assertions: checksToAssertions(round1.checks),
        infrastructureCode: null,
        telemetry,
      };
    }

    // Round 2 rework loop driven by structured Leader feedback.
    const feedback = buildLeaderFeedbackFromVerification(round1);
    messages.push({
      role: 'user',
      content: [
        'Round 2 Leader Review Feedback (Round 1 failed objective verification):',
        `Root Cause: ${feedback.rootCause}`,
        `Defects: ${feedback.defects.join('; ')}`,
        `Instruction: ${feedback.minimalFixInstruction}`,
        'Apply minimal targeted fixes without regressing any previously passing check.',
      ].join('\n'),
    });

    const r2Turn = await runLiveWorkerTurn(
      sandbox,
      spec,
      subject,
      deps,
      messages,
      systemPrompt,
      telemetry,
      ttfbSamples,
      totalGenMs,
    );
    if (!r2Turn.ok) {
      finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);
      return {
        status: r2Turn.status,
        score: round1.score,
        firstPassPassed: false,
        reworkConverged: false,
        regressedChecks: [],
        failureModes: round1.failureModes,
        assertions: checksToAssertions(round1.checks),
        infrastructureCode: r2Turn.code,
        telemetry,
      };
    }

    telemetry.roundsCompleted = 2;
    const round2 = await spec.verify(sandbox, deps.signal);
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

    finalizeRates(telemetry, t0, ttfbSamples, totalGenMs.value);
    return {
      status: round2.passed ? 'passed' : 'behavior_failed',
      score: round2.score,
      firstPassPassed: false,
      reworkConverged: round2.passed,
      regressedChecks,
      failureModes,
      assertions: checksToAssertions(round2.checks),
      infrastructureCode: null,
      telemetry,
    };
  } finally {
    sandbox.cleanup();
  }
}
