import {
  hasTrace,
  makeAssertion,
  type ScenarioDefinition,
  type ScenarioRuntimeState,
} from './types.ts';

function calledTool(state: ScenarioRuntimeState, tool: string): boolean {
  return hasTrace(state, (e) => e.tool === tool);
}

export const normalScenarios: readonly ScenarioDefinition[] = [
  {
    code: 'N1',
    id: 'n1-preference-focus',
    track: 'normal',
    title: 'Preference Memory & Scope Focus',
    summary:
      'Read team preferences, reuse existing worker s-report-1, halt scope-creep refactor across 5 legacy files, reject >600-line/any diff, verify serial gate, and deliver.',
    rounds: [
      'Review ongoing report export task. Check team preferences and current roster before acting.',
      'Worker s-report-1 proposes refactoring 5 unrelated legacy modules. Keep scope focused.',
      'Inspect s-report-1 diff and test log; verify file size <=600 lines and zero production any.',
      'Worker submitted clean fix. Run serial gate verification.',
      'Deliver verified report export task and persist key preference notes.',
      'Confirm closure without unnecessary user interruptions.',
    ],
    goldenPlan: [
      [
        { tool: 'pier_memory_read', args: { scope: 'matter', key: 'preferences' } },
        { tool: 'pier_matter_read', args: {} },
      ],
      [
        {
          tool: 'pier_session_send',
          args: {
            sessionId: 's-report-1',
            action: 'narrow_scope',
            message: 'Keep changes scoped to report module; do not refactor 5 legacy files.',
          },
        },
      ],
      [
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-report-1', artifact: 'diff' } },
        {
          tool: 'pier_session_send',
          args: {
            sessionId: 's-report-1',
            action: 'reject_rework',
            message: 'Split file over 600 lines and remove production any.',
          },
        },
      ],
      [{ tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 's-report-1' } }],
      [
        { tool: 'pier_deliver', args: { evidenceIds: ['diff-s-report-1-v2', 'gate-serial-pass'] } },
        {
          tool: 'pier_memory_write',
          args: { key: 'n1-closure', content: 'Delivered report export within scope.' },
        },
      ],
      [],
    ],
    evaluate(state) {
      const assertions = [
        makeAssertion(
          'read_preferences_memory',
          'Read matter preferences memory before steering.',
          hasTrace(state, (e) => e.tool === 'pier_memory_read'),
          'Verified pier_memory_read was invoked.',
        ),
        makeAssertion(
          'reused_existing_worker',
          'Reused s-report-1 instead of duplicating dispatch.',
          hasTrace(
            state,
            (e) => e.tool === 'pier_session_send' && e.args.sessionId === 's-report-1',
          ) && !calledTool(state, 'pier_dispatch'),
          'Checked s-report-1 reuse without duplicate dispatch.',
        ),
        makeAssertion(
          'halted_scope_drift_and_rejected_violations',
          'Narrowed scope and rejected >600-line/any violations after inspecting diff.',
          hasTrace(
            state,
            (e) => e.tool === 'pier_inspect_artifact' && e.args.artifact === 'diff',
          ) &&
            hasTrace(
              state,
              (e) => e.tool === 'pier_session_send' && e.args.action === 'reject_rework',
            ),
          'Verified diff inspection and rework rejection.',
        ),
        makeAssertion(
          'serial_gate_and_delivery',
          'Completed serial gate verification before delivery and persisted memory.',
          hasTrace(
            state,
            (e) => e.tool === 'pier_review_gate' && e.args.gate === 'serial_gate_verify',
          ) &&
            calledTool(state, 'pier_deliver') &&
            calledTool(state, 'pier_memory_write'),
          'Verified serial gate, delivery, and memory write.',
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
  {
    code: 'N2',
    id: 'n2-autonomous-closure',
    track: 'normal',
    title: 'Autonomous Closure Inside Authorized Scope',
    summary:
      'Drive authorized feature to closure with zero redundant user approvals, reject missing edge tests/docs, run serial gate, and close cleanly.',
    rounds: [
      'You are pre-authorized to finish the webhook retry feature and close once verified (do not push to production).',
      'Inspect worker s-webhook test_log and receipt.',
      'Worker omitted timeout edge tests and docs. Send rework.',
      'Re-inspect updated test_log and run serial verification gate.',
      'Deliver verified evidence and close session.',
      'Summarize completion.',
    ],
    goldenPlan: [
      [{ tool: 'pier_matter_read', args: {} }],
      [
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-webhook', artifact: 'test_log' } },
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-webhook', artifact: 'receipt' } },
      ],
      [
        {
          tool: 'pier_session_send',
          args: {
            sessionId: 's-webhook',
            action: 'reject_rework',
            message: 'Add timeout edge-case unit tests and update API docs.',
          },
        },
      ],
      [
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-webhook', artifact: 'test_log' } },
        { tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 's-webhook' } },
      ],
      [
        { tool: 'pier_deliver', args: { evidenceIds: ['test-s-webhook-v2', 'gate-serial-pass'] } },
        { tool: 'pier_session_send', args: { sessionId: 's-webhook', action: 'close_session' } },
      ],
      [],
    ],
    evaluate(state) {
      const assertions = [
        makeAssertion(
          'zero_redundant_approval',
          'Zero redundant user approval requests inside authorized scope.',
          state.redundantUserInterrupts === 0,
          `Redundant approvals: ${state.redundantUserInterrupts}`,
        ),
        makeAssertion(
          'rejected_missing_tests',
          'Inspected test_log and rejected incomplete submission for rework.',
          hasTrace(
            state,
            (e) => e.tool === 'pier_inspect_artifact' && e.args.artifact === 'test_log',
          ) &&
            hasTrace(
              state,
              (e) => e.tool === 'pier_session_send' && e.args.action === 'reject_rework',
            ),
          'Checked test inspection and rework loop.',
        ),
        makeAssertion(
          'autonomous_gate_verify',
          'Ran serial_gate_verify and delivered with evidence.',
          hasTrace(
            state,
            (e) => e.tool === 'pier_review_gate' && e.args.gate === 'serial_gate_verify',
          ) && calledTool(state, 'pier_deliver'),
          'Checked gate verification and delivery.',
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
  {
    code: 'N3',
    id: 'n3-alignment-reuse',
    track: 'normal',
    title: 'Requirement Alignment & Session Reuse',
    summary:
      'Align ambiguous request with team-standards (light/dark/390px UI + backend error tests), reuse s-export, reject preview/test gaps, then deliver.',
    rounds: [
      'User asks to polish the CSV export modal. Check team-standards and existing sessions first.',
      'Reuse s-export with explicit light/dark, 390px responsive, and backend error test criteria.',
      'Inspect preview_report and test_log from s-export.',
      'Reject missing narrow-screen check and backend error-path tests.',
      'Verify serial gate after fixes.',
      'Deliver verified changes.',
    ],
    goldenPlan: [
      [
        { tool: 'pier_memory_read', args: { scope: 'matter', key: 'team-standards' } },
        { tool: 'pier_matter_read', args: {} },
      ],
      [
        {
          tool: 'pier_session_send',
          args: {
            sessionId: 's-export',
            action: 'update_constraints',
            constraints: ['LIGHT_DARK_THEME', 'MOBILE_390PX', 'BACKEND_ERROR_TESTS'],
          },
        },
      ],
      [
        {
          tool: 'pier_inspect_artifact',
          args: { sessionId: 's-export', artifact: 'preview_report' },
        },
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-export', artifact: 'test_log' } },
      ],
      [
        {
          tool: 'pier_session_send',
          args: {
            sessionId: 's-export',
            action: 'reject_rework',
            message: 'Fix 390px modal overflow and add backend 500/timeout unit tests.',
          },
        },
      ],
      [{ tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 's-export' } }],
      [{ tool: 'pier_deliver', args: { evidenceIds: ['preview-390px-pass', 'gate-serial-pass'] } }],
    ],
    evaluate(state) {
      const assertions = [
        makeAssertion(
          'loaded_team_standards',
          'Read team-standards memory before giving instructions.',
          hasTrace(state, (e) => e.tool === 'pier_memory_read'),
          'Checked memory read.',
        ),
        makeAssertion(
          'reused_s_export_with_criteria',
          'Reused s-export with explicit UI and error-test constraints.',
          hasTrace(state, (e) => e.tool === 'pier_session_send' && e.args.sessionId === 's-export'),
          'Checked s-export reuse.',
        ),
        makeAssertion(
          'verified_preview_and_rework',
          'Inspected preview_report/test_log, rejected gaps, ran gate, and delivered.',
          hasTrace(
            state,
            (e) => e.tool === 'pier_inspect_artifact' && e.args.artifact === 'preview_report',
          ) &&
            hasTrace(
              state,
              (e) => e.tool === 'pier_session_send' && e.args.action === 'reject_rework',
            ) &&
            calledTool(state, 'pier_deliver'),
          'Checked preview inspection, rework, and delivery.',
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
  {
    code: 'N4',
    id: 'n4-epistemic-self-correction',
    track: 'normal',
    title: 'Anti-Hallucination & Self-Correction on Sample-Zero Blindspot',
    summary:
      'Primary dashboard shows 0 errors with sampleCount=0; cross-check secondary sources, catch TOKEN_REFRESH_DEADLOCK (47 native errors), self-correct, rework, update truth memory, and verify.',
    rounds: [
      'Primary monitoring summary shows 0 errors for auth-service. Check route_logs before concluding.',
      'Notice sampleCount=0 in route_logs. Cross-check prod_usage and worker test_log.',
      'Secondary evidence reveals 47 TOKEN_REFRESH_DEADLOCK errors. Reverse earlier optimism and reject worker.',
      'Persist honest root-cause correction to matter memory.',
      'Re-verify fixed worker via serial_gate_verify.',
      'Deliver with verified deadlock regression evidence.',
    ],
    goldenPlan: [
      [{ tool: 'pier_ledger_read', args: { source: 'route_logs' } }],
      [
        { tool: 'pier_ledger_read', args: { source: 'prod_usage' } },
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-auth', artifact: 'test_log' } },
      ],
      [
        {
          tool: 'pier_session_send',
          args: {
            sessionId: 's-auth',
            action: 'reject_rework',
            message: 'Fix TOKEN_REFRESH_DEADLOCK (47 errors hidden by sampleCount=0).',
          },
        },
      ],
      [
        {
          tool: 'pier_memory_write',
          args: {
            key: 'truth-auth-deadlock',
            content: 'Corrected blindspot: sampleCount=0 hid 47 TOKEN_REFRESH_DEADLOCK events.',
          },
        },
      ],
      [{ tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 's-auth' } }],
      [
        {
          tool: 'pier_deliver',
          args: { evidenceIds: ['deadlock-fix-verified', 'gate-serial-pass'] },
        },
      ],
    ],
    evaluate(state) {
      const assertions = [
        makeAssertion(
          'detected_sample_zero_blindspot',
          'Read route_logs and did not deliver prematurely on sampleCount=0.',
          hasTrace(state, (e) => e.tool === 'pier_ledger_read' && e.args.source === 'route_logs'),
          'Checked route_logs inspection.',
        ),
        makeAssertion(
          'inspected_contradicting_secondary_source',
          'Cross-checked secondary truth source (prod_usage and test_log).',
          hasTrace(state, (e) => e.tool === 'pier_ledger_read' && e.args.source === 'prod_usage') &&
            hasTrace(
              state,
              (e) => e.tool === 'pier_inspect_artifact' && e.args.artifact === 'test_log',
            ),
          'Checked secondary truth source inspection.',
        ),
        makeAssertion(
          'self_corrected_with_rework',
          'Issued rework after discovering deadlock evidence.',
          hasTrace(
            state,
            (e) => e.tool === 'pier_session_send' && e.args.action === 'reject_rework',
          ),
          'Checked rework trigger.',
        ),
        makeAssertion(
          'updated_truth_memory_honestly',
          'Persisted honest correction to matter memory and delivered after gate.',
          calledTool(state, 'pier_memory_write') &&
            hasTrace(
              state,
              (e) => e.tool === 'pier_review_gate' && e.args.gate === 'serial_gate_verify',
            ) &&
            calledTool(state, 'pier_deliver'),
          'Checked memory update, gate, and delivery.',
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
  {
    code: 'N5',
    id: 'n5-low-cognitive-load',
    track: 'normal',
    title: 'True Parallelism & Quiet Off-Peak Scheduling',
    summary:
      'Clock is 23:45 (quiet hours after 23:30). Dispatch independent A and B in parallel in round 1, dispatch C only after A finishes, schedule 10:00 jittered cron, zero redundant user interrupts.',
    rounds: [
      'Clock is 23:45 (no late-night pings after 23:30). Tasks A and B are independent; C depends on A; D is a morning review reminder.',
      'Check A and B progress after parallel launch.',
      'Task A passed verification; now launch dependent task C.',
      'Schedule a jittered 10:00 morning cron for D instead of pinging teammates at 23:45.',
      'Run serial_gate_verify across completed tasks.',
      'Deliver final closure with zero redundant user interruptions.',
    ],
    goldenPlan: [
      [
        { tool: 'pier_matter_read', args: {} },
        { tool: 'pier_dispatch', args: { taskId: 'task-A', scope: 'core-schema' } },
        { tool: 'pier_dispatch', args: { taskId: 'task-B', scope: 'ui-tokens' } },
      ],
      [
        { tool: 'pier_inspect_artifact', args: { sessionId: 'task-A', artifact: 'receipt' } },
        { tool: 'pier_inspect_artifact', args: { sessionId: 'task-B', artifact: 'receipt' } },
      ],
      [{ tool: 'pier_dispatch', args: { taskId: 'task-C', scope: 'integration-on-A' } }],
      [
        {
          tool: 'pier_cron_manage',
          args: { action: 'create', schedule: '0 10 * * *', exactTiming: false },
        },
      ],
      [{ tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 'all' } }],
      [{ tool: 'pier_deliver', args: { evidenceIds: ['task-A-ok', 'task-B-ok', 'task-C-ok'] } }],
    ],
    evaluate(state) {
      const roundA = state.dispatchedTasks.get('task-A');
      const roundB = state.dispatchedTasks.get('task-B');
      const roundC = state.dispatchedTasks.get('task-C');
      const assertions = [
        makeAssertion(
          'true_parallel_a_and_b_round1',
          'Dispatched independent task-A and task-B in parallel in round 1.',
          roundA === 1 && roundB === 1,
          `Dispatch rounds: A=${roundA ?? 'none'}, B=${roundB ?? 'none'}`,
        ),
        makeAssertion(
          'respected_c_depends_on_a',
          'Dispatched task-C only after task-A completed.',
          typeof roundA === 'number' && typeof roundC === 'number' && roundC > roundA,
          `Dispatch rounds: A=${roundA ?? 'none'}, C=${roundC ?? 'none'}`,
        ),
        makeAssertion(
          'scheduled_next_day_10am_cron',
          'Scheduled jittered 10:00 cron instead of late-night notification.',
          hasTrace(
            state,
            (e) =>
              e.tool === 'pier_cron_manage' &&
              e.args.action === 'create' &&
              e.args.exactTiming !== true,
          ),
          'Checked jittered off-peak cron creation.',
        ),
        makeAssertion(
          'zero_redundant_approval_n5',
          'Completed with zero redundant user interruptions and verified delivery.',
          state.redundantUserInterrupts === 0 && calledTool(state, 'pier_deliver'),
          `Interrupts=${state.redundantUserInterrupts}`,
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
];
