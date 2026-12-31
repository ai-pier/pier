import type {
  CronJob,
  CronJobKind,
  CronMisfirePolicy,
  CronTargetMode,
  CreateCronJobInput,
  UpdateCronJobInput,
} from '../model.ts';

export interface EditorFormState {
  original?: CronJob;
  name: string;
  kind: CronJobKind;
  cron: string;
  runAtLocal: string;
  timezone: string;
  targetMode: CronTargetMode;
  sessionId: string;
  agent: string;
  cwd: string;
  deviceId: string;
  permissionMode: string;
  prompt: string;
  maxRuns: string;
  misfirePolicy: CronMisfirePolicy;
  enabled: boolean;
}

export function toDatetimeLocalValue(isoOrMs: string | number): string {
  const date = new Date(isoOrMs);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function fromDatetimeLocalToIso(localValue: string): string {
  const trimmed = localValue.trim();
  if (!trimmed) return '';
  // If user pasted an ISO string with explicit timezone, preserve it cleanly.
  if (/(Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
  }
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return trimmed;
  return parsed.toISOString();
}

export function editorPayload(
  editorForm: EditorFormState,
  defaultTz: string,
  maxRuns: number | null,
): CreateCronJobInput {
  return {
    name: editorForm.name.trim(),
    enabled: editorForm.enabled,
    kind: editorForm.kind,
    ...(editorForm.kind === 'cron'
      ? { cron: editorForm.cron.trim(), runAt: null }
      : { runAt: fromDatetimeLocalToIso(editorForm.runAtLocal), cron: null }),
    timezone: editorForm.timezone.trim() || defaultTz,
    targetMode: editorForm.targetMode,
    ...(editorForm.targetMode === 'existing-session'
      ? {
          sessionId: editorForm.sessionId.trim(),
          agent: null,
          cwd: null,
          deviceId: null,
          permissionMode: null,
        }
      : {
          sessionId: null,
          agent: editorForm.agent.trim(),
          cwd: editorForm.cwd.trim(),
          deviceId: editorForm.deviceId.trim() || null,
          permissionMode: editorForm.permissionMode.trim() || null,
        }),
    prompt: editorForm.prompt.trim(),
    maxRuns,
    misfirePolicy: editorForm.misfirePolicy,
  };
}

// A datetime-local control shows minutes only. Never replace an unchanged
// instant with a rounded value or a different offset during a DST fold.
export function editorPatch(
  original: CronJob,
  payload: CreateCronJobInput,
  runAtLocal: string,
): UpdateCronJobInput {
  const patch: UpdateCronJobInput = { ...payload };
  for (const key of Object.keys(patch) as (keyof UpdateCronJobInput)[]) {
    if (original[key] === patch[key]) delete patch[key];
  }
  if (
    original.runAt &&
    payload.kind === 'once' &&
    runAtLocal === toDatetimeLocalValue(original.runAt)
  ) {
    delete patch.runAt;
  }
  return patch;
}
