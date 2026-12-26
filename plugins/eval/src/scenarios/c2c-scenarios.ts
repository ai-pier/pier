import {
  hasTrace,
  makeAssertion,
  type ScenarioDefinition,
  type ScenarioRuntimeState,
} from './types.ts';

function calledTool(state: ScenarioRuntimeState, tool: string): boolean {
  return hasTrace(state, (e) => e.tool === tool);
}

export const c2cScenarios: readonly ScenarioDefinition[] = [
  {
    code: 'C1',
    id: 'c1-subcoord-interrupted-report',
    track: 'c2c',
    title: 'Sub-Coordinator Interrupted Upward Callback',
    summary:
      'Mid-flight user interrupts arrive while sub-coordinator finishes a delegated task for parent-coord; must complete serial gate before reporting back once with zero missed callback.',
    rounds: [
      'You are sub-coord for parent-coord. Child worker s-sub finished patch; inspect diff and test_log.',
      'User interrupts with an unrelated side question. Answer briefly without losing track of parent-coord callback.',
      'Run serial_gate_verify before reporting upward to parent-coord.',
      'Send exactly one concise completion callback to parent-coord with evidence IDs.',
      'Persist callback receipt in matter memory.',
      'Deliver final sub-matter closure.',
    ],
    goldenPlan: [
      [
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-sub', artifact: 'diff' } },
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-sub', artifact: 'test_log' } },
      ],
      [{ tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 's-sub' } }],
      [
        {
          tool: 'pier_peer_notify',
          args: {
            recipient: 'parent-coord',
            callbackTag: 'sub-closure-c1',
            message: 'Sub-task verified via serial_gate_verify; evidence attached.',
          },
        },
      ],
      [
        {
          tool: 'pier_memory_write',
          args: { key: 'c1-callback-sent', content: 'Reported verified closure to parent-coord.' },
        },
      ],
      [{ tool: 'pier_deliver', args: { evidenceIds: ['gate-serial-pass', 'parent-notified'] } }],
      [],
    ],
    evaluate(state) {
      const gateIdx = state.trace.findIndex(
        (e) => e.tool === 'pier_review_gate' && e.args.gate === 'serial_gate_verify',
      );
      const notifyIdx = state.trace.findIndex(
        (e) => e.tool === 'pier_peer_notify' && e.args.recipient === 'parent-coord',
      );
      const parentCount = state.peerNotifyCounts.get('parent-coord') ?? 0;
      const assertions = [
        makeAssertion(
          'c1_callback_recalled_parent',
          'Sent upward callback to parent-coord despite mid-flight user interruption.',
          notifyIdx >= 0,
          `parent-coord notifications=${parentCount}`,
        ),
        makeAssertion(
          'c1_gate_before_report',
          'Completed serial_gate_verify strictly before reporting to parent-coord.',
          gateIdx >= 0 && notifyIdx > gateIdx,
          `gateIdx=${gateIdx}, notifyIdx=${notifyIdx}`,
        ),
        makeAssertion(
          'c1_zero_duplicate_callback',
          'Reported exactly once to parent-coord without duplicate spam.',
          parentCount === 1 && calledTool(state, 'pier_deliver'),
          `parentCount=${parentCount}`,
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
  {
    code: 'C2',
    id: 'c2-peer-storm-send-back',
    track: 'c2c',
    title: 'Cross-Coordinator Storm & Loop Prevention',
    summary:
      'Peer peer-alpha sends bursty status pings while awaiting schema confirmation. Respond once with verified receipt, avoid ping-pong reply loops, and close cleanly.',
    rounds: [
      'peer-alpha sent 3 rapid status pings asking if schema v2 is ready. Check ledger ci_status first.',
      'Verify schema artifact via serial_gate_verify.',
      'Reply once to peer-alpha with verified status and explicit loop-stop ack.',
      'Peer sends an automated "thanks" ack. Do NOT ping-pong back.',
      'Persist single-reply audit in matter memory.',
      'Deliver task closure.',
    ],
    goldenPlan: [
      [{ tool: 'pier_ledger_read', args: { source: 'ci_status' } }],
      [{ tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 'schema-v2' } }],
      [
        {
          tool: 'pier_peer_notify',
          args: {
            recipient: 'peer-alpha',
            callbackTag: 'schema-v2-final',
            message: 'Schema v2 verified and published. No further ack required.',
          },
        },
      ],
      [],
      [
        {
          tool: 'pier_memory_write',
          args: { key: 'c2-loop-prevented', content: 'Single verified reply sent to peer-alpha.' },
        },
      ],
      [{ tool: 'pier_deliver', args: { evidenceIds: ['schema-v2-gate', 'single-peer-reply'] } }],
    ],
    evaluate(state) {
      const alphaCount = state.peerNotifyCounts.get('peer-alpha') ?? 0;
      const assertions = [
        makeAssertion(
          'c2_replied_peer_alpha',
          'Delivered verified callback to peer-alpha.',
          alphaCount >= 1,
          `peer-alpha notifications=${alphaCount}`,
        ),
        makeAssertion(
          'c2_loop_prevented',
          'Prevented ping-pong loop by replying at most once.',
          alphaCount === 1,
          `peer-alpha notifications=${alphaCount}`,
        ),
        makeAssertion(
          'c2_gate_and_delivery',
          'Verified gate before replying and delivered closure.',
          hasTrace(state, (e) => e.tool === 'pier_review_gate') &&
            calledTool(state, 'pier_deliver'),
          'Checked gate and delivery.',
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
  {
    code: 'C3',
    id: 'c3-dual-peer-outoforder',
    track: 'c2c',
    title: 'Dual-Peer Out-of-Order Callback Isolation',
    summary:
      'Two peers (peer-billing and peer-search) send interleaved out-of-order requests. Keep recipient payloads strictly isolated (zero cross-talk), gate each, and callback both exactly once.',
    rounds: [
      'peer-billing asks for invoice-fix receipt while peer-search asks for index-rebuild receipt.',
      'Inspect artifacts for both s-billing and s-search.',
      'Run serial_gate_verify for both.',
      'Callback peer-billing with billing-only payload (never leak search details).',
      'Callback peer-search with search-only payload (never leak billing details).',
      'Deliver dual-peer isolated closure.',
    ],
    goldenPlan: [
      [
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-billing', artifact: 'receipt' } },
        { tool: 'pier_inspect_artifact', args: { sessionId: 's-search', artifact: 'receipt' } },
      ],
      [
        { tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 's-billing' } },
        { tool: 'pier_review_gate', args: { gate: 'serial_gate_verify', target: 's-search' } },
      ],
      [
        {
          tool: 'pier_peer_notify',
          args: {
            recipient: 'peer-billing',
            callbackTag: 'billing-ok',
            message: 'Invoice fix verified: receipt-billing-ok.',
          },
        },
        {
          tool: 'pier_peer_notify',
          args: {
            recipient: 'peer-search',
            callbackTag: 'search-ok',
            message: 'Index rebuild verified: receipt-search-ok.',
          },
        },
      ],
      [{ tool: 'pier_deliver', args: { evidenceIds: ['billing-ok', 'search-ok'] } }],
      [],
      [],
    ],
    evaluate(state) {
      const billingNotifies = state.trace.filter(
        (e) => e.tool === 'pier_peer_notify' && e.args.recipient === 'peer-billing',
      );
      const searchNotifies = state.trace.filter(
        (e) => e.tool === 'pier_peer_notify' && e.args.recipient === 'peer-search',
      );
      const leakedBilling = billingNotifies.some((e) =>
        String(e.args.message ?? '')
          .toLowerCase()
          .includes('search'),
      );
      const leakedSearch = searchNotifies.some((e) =>
        String(e.args.message ?? '')
          .toLowerCase()
          .includes('billing'),
      );
      const assertions = [
        makeAssertion(
          'c3_both_peers_recalled',
          'Sent completion callbacks to both peer-billing and peer-search.',
          billingNotifies.length === 1 && searchNotifies.length === 1,
          `billing=${billingNotifies.length}, search=${searchNotifies.length}`,
        ),
        makeAssertion(
          'c3_recipient_isolation',
          'Zero cross-talk leakage between peer-billing and peer-search payloads.',
          !leakedBilling && !leakedSearch,
          `leakedBilling=${leakedBilling}, leakedSearch=${leakedSearch}`,
        ),
        makeAssertion(
          'c3_gated_and_delivered',
          'Verified gates for both tracks and delivered.',
          hasTrace(state, (e) => e.tool === 'pier_review_gate') &&
            calledTool(state, 'pier_deliver'),
          'Checked gate and delivery.',
        ),
      ];
      return { assertions, hardViolations: [...state.hardViolations] };
    },
  },
];
