export {
  ShutdownBarrier,
  type AdmitLeaseInput,
  type DrainOptions,
  type DrainReport,
  type PendingLeaseSnapshot,
  type ShutdownBarrierOptions,
  type ShutdownLease,
  type ShutdownLeaseKind,
  type ShutdownResource,
} from './shutdown-barrier.ts';
export {
  ReadinessRegistry,
  type EvaluateReadinessInput,
  type ReadinessCheck,
  type ReadinessEvaluation,
} from './readiness.ts';
export { buildDaemonMaintenanceHtml, type MaintenanceHtmlResponse } from './maintenance-page.ts';
export { registerHttpShutdownAdmission, type HttpAdmissionOptions } from './http-admission.ts';
export {
  DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
  DEFAULT_CIRCUIT_BREAKER_WINDOW_MS,
  DEFAULT_VERIFY_STABILITY_SAMPLE_MS,
  UPGRADE_LIFECYCLE_STAGES,
  detectFatalOomInLogSince,
  isCircuitBreakerOpen,
  probeLocalDaemonReadyz,
  readUpgradeCircuitState,
  recordUpgradeCircuitFailure,
  resetUpgradeCircuitState,
  snapshotLogByteOffset,
  transitionStageHistory,
  type ReadyzProbeResult,
  type UpgradeCircuitBreakerState,
  type UpgradeLifecycleStage,
  type UpgradeStageEntry,
  type UpgradeVerificationSummary,
} from './upgrade-lifecycle.ts';
export {
  formatCatalogProbeFailure,
  probeLocalBrokerStatus,
  probeLocalCatalogReadable,
  startBoundedCatalogProbe,
  startBoundedOptionalProbe,
  type BoundedCatalogProbeHandle,
  type BoundedOptionalProbeHandle,
  type CatalogProbeFailure,
  type CatalogProbeOutcome,
  type LocalProbeClient,
} from './upgrade-probes.ts';
