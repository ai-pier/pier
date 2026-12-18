import assert from 'node:assert/strict';
import test from 'node:test';
import { doctorHasBlockingFailure } from '../apps/daemon/src/doctor-health.ts';

test('doctor exit condition ignores warning-only source issues', () => {
  assert.equal(
    doctorHasBlockingFailure(
      [{ agent: 'agy', code: 'cli_not_installed', message: 'missing', severity: 'warning' }],
      [],
      [],
    ),
    false,
  );
  assert.equal(
    doctorHasBlockingFailure(
      [{ agent: 'custom', code: 'custom_optional_source', message: 'notice', severity: 'warning' }],
      [],
      [],
    ),
    false,
  );
  assert.equal(
    doctorHasBlockingFailure(
      [{ agent: 'agy', code: 'cli_not_installed', message: 'missing' }],
      [],
      [],
    ),
    false,
  );
});

test('doctor exit condition fails on normalized errors and concrete load failures', () => {
  assert.equal(
    doctorHasBlockingFailure(
      [{ agent: 'codex', code: 'source_timeout', message: 'timeout', severity: 'error' }],
      [],
      [],
    ),
    true,
  );
  assert.equal(
    doctorHasBlockingFailure(
      [{ agent: 'codex', code: 'duplicate_session', message: 'dup' }],
      [],
      [],
    ),
    true,
  );
  assert.equal(doctorHasBlockingFailure([], [{ id: 'broken-plugin' }], []), true);
  assert.equal(doctorHasBlockingFailure([], [], [{ module: 'broken-runtime' }]), true);
});
