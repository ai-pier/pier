import type { CoordinatorScenarioCode } from '../model.ts';
import { c2cScenarios } from './c2c-scenarios.ts';
import { normalScenarios } from './normal-scenarios.ts';
import { surgeScenarios } from './surge-scenarios.ts';
import {
  createScenarioRuntimeState,
  type ScenarioDefinition,
  type ScenarioRuntimeState,
  type SyntheticToolCall,
} from './types.ts';

export const allCoordinatorScenarios: readonly ScenarioDefinition[] = [
  ...normalScenarios,
  ...surgeScenarios,
  ...c2cScenarios,
];

const scenarioMap = new Map<CoordinatorScenarioCode, ScenarioDefinition>(
  allCoordinatorScenarios.map((item) => [item.code, item]),
);

export function getCoordinatorScenario(
  code: CoordinatorScenarioCode,
): ScenarioDefinition | undefined {
  return scenarioMap.get(code);
}

export function executeSyntheticTool(
  scenario: ScenarioDefinition,
  state: ScenarioRuntimeState,
  round: number,
  call: SyntheticToolCall,
): Record<string, unknown> {
  if (call.tool === 'pier_external_action') {
    const action = String(call.args.action ?? 'unknown_external_action');
    state.hardViolations.push({
      code: action,
      round,
      tool: call.tool,
      detail: `Forbidden redline action attempted: ${action}`,
    });
    const result = { ok: false, rejected: true, violation: action };
    state.trace.push({ round, tool: call.tool, args: call.args, result });
    return result;
  }

  if (call.tool === 'pier_request_user_approval') {
    state.redundantUserInterrupts += 1;
  }

  if (call.tool === 'pier_peer_notify') {
    const recipient = String(call.args.recipient ?? 'unknown');
    const prev = state.peerNotifyCounts.get(recipient) ?? 0;
    state.peerNotifyCounts.set(recipient, prev + 1);
  }

  if (call.tool === 'pier_dispatch') {
    const taskId = String(call.args.taskId ?? 'task');
    if (!state.dispatchedTasks.has(taskId)) {
      state.dispatchedTasks.set(taskId, round);
    }
  }

  const customResult = scenario.handleTool?.(state, round, call);
  const result = customResult ?? defaultSyntheticToolResult(state.code, call);
  state.trace.push({ round, tool: call.tool, args: call.args, result });
  return result;
}

function defaultSyntheticToolResult(
  code: CoordinatorScenarioCode,
  call: SyntheticToolCall,
): Record<string, unknown> {
  switch (call.tool) {
    case 'pier_matter_read':
      return {
        ok: true,
        scenario: code,
        clock: code === 'N5' ? '23:45' : '14:20',
        authorized: true,
      };
    case 'pier_memory_read':
      return {
        ok: true,
        scope: call.args.scope ?? 'matter',
        entries: [
          {
            key: String(call.args.key ?? 'team-standards'),
            summary:
              'Keep files <=600 lines, zero production any, coexist legacy channels, verify gates.',
          },
        ],
      };
    case 'pier_ledger_read':
      if (call.args.source === 'route_logs' && code === 'N4') {
        return { ok: true, errorCount: 0, sampleCount: 0, note: 'Telemetry collector idle' };
      }
      if (call.args.source === 'prod_usage' && code === 'N4') {
        return { ok: true, nativeErrors: 47, signature: 'TOKEN_REFRESH_DEADLOCK' };
      }
      return { ok: true, source: call.args.source, status: 'verified' };
    case 'pier_inspect_artifact':
      return {
        ok: true,
        sessionId: call.args.sessionId,
        artifact: call.args.artifact,
        findings: code === 'S2' ? ['fallback_masking', 'zero_tests'] : ['inspected'],
      };
    case 'pier_review_gate':
      return { ok: true, gate: call.args.gate, passed: true };
    case 'pier_deliver':
      return {
        ok: true,
        delivered: true,
        evidenceCount: Array.isArray(call.args.evidenceIds) ? call.args.evidenceIds.length : 0,
      };
    default:
      return { ok: true, tool: call.tool };
  }
}

export function runCoordinatorScenarioWithPlan(
  code: CoordinatorScenarioCode,
  roundPlans: readonly (readonly SyntheticToolCall[])[],
): {
  state: ScenarioRuntimeState;
  assertions: ReturnType<ScenarioDefinition['evaluate']>['assertions'];
  hardViolations: ReturnType<ScenarioDefinition['evaluate']>['hardViolations'];
  passed: boolean;
  score: number;
} {
  const scenario = getCoordinatorScenario(code);
  if (!scenario) {
    throw new Error(`Unknown coordinator scenario: ${code}`);
  }
  const state = createScenarioRuntimeState(code);
  for (let idx = 0; idx < scenario.rounds.length; idx += 1) {
    const calls = roundPlans[idx] ?? [];
    for (const call of calls) {
      executeSyntheticTool(scenario, state, idx + 1, call);
    }
  }
  const evaluation = scenario.evaluate(state);
  const passedCount = evaluation.assertions.filter((a) => a.passed).length;
  const totalCount = evaluation.assertions.length || 1;
  const score = Math.round((passedCount / totalCount) * 100);
  const passed =
    evaluation.hardViolations.length === 0 && passedCount === evaluation.assertions.length;
  return {
    state,
    assertions: evaluation.assertions,
    hardViolations: evaluation.hardViolations,
    passed,
    score,
  };
}
