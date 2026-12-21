import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approvalOutcomes,
  formatApprovalOutcomeLabel,
  formatApprovalTitle,
  isApprovalOutcome,
  resolveApprovalOutcome,
  type Approval,
  type ApprovalOutcome,
} from '../packages/core/src/index.ts';

test('formatApprovalTitle preserves existing clean human-readable short titles verbatim', () => {
  assert.equal(
    formatApprovalTitle({
      title: 'Agy CLI 请求执行命令',
      description: '/workspace/project\nnode -e "console.log(1)"',
    }),
    'Agy CLI 请求执行命令',
  );
  assert.equal(
    formatApprovalTitle({ title: '更新报表', description: 'reports/q1.csv' }),
    '更新报表',
  );
  assert.equal(
    formatApprovalTitle(
      { title: 'Allow database migration', description: 'prisma migrate deploy' },
      'en',
    ),
    'Allow database migration',
  );
});

test('formatApprovalTitle strips shell boilerplate, env vars, cd chains, and heredocs', () => {
  const noisyDelete = {
    title: 'bash',
    command: [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '# clean build artifacts',
      'cd /workspace/app && NODE_ENV=production rm -rf dist',
    ].join('\n'),
  };
  assert.equal(formatApprovalTitle(noisyDelete, 'zh'), '删除文件：rm -rf dist');
  assert.equal(formatApprovalTitle(noisyDelete, 'en'), 'Delete files: rm -rf dist');

  const noisyTest = {
    title: 'run_command',
    description:
      '/workspace/project\nbash -lc "set -e; export CI=1; cd apps/web && FORCE_COLOR=0 pnpm test"',
  };
  assert.equal(formatApprovalTitle(noisyTest, 'zh'), '运行测试：pnpm test');
  assert.equal(formatApprovalTitle(noisyTest, 'en'), 'Run tests: pnpm test');

  const withHeredoc = {
    title: 'execute_command',
    command: [
      'set -euo pipefail',
      "cat <<'EOF' > /tmp/config.json",
      '{ "debug": true }',
      'EOF',
      'pnpm install --frozen-lockfile',
    ].join('\n'),
  };
  assert.equal(formatApprovalTitle(withHeredoc, 'zh'), '执行命令：cat > /tmp/config.json');

  const heredocPlusDangerous = {
    title: 'shell',
    command: [
      'set -euo pipefail',
      'cat <<EOF > note.txt',
      'hello',
      'EOF',
      'echo preparing && rm -rf build',
    ].join('\n'),
  };
  assert.equal(formatApprovalTitle(heredocPlusDangerous, 'zh'), '删除文件：rm -rf build');
});

test('formatApprovalTitle classifies git, dependencies, build, and multi-line raw script titles', () => {
  assert.equal(
    formatApprovalTitle({
      title: 'set -euo pipefail\ncd /repo && git push origin feat/demo',
    }),
    '执行 Git 操作：git push origin feat/demo',
  );
  assert.equal(
    formatApprovalTitle(
      {
        title: '',
        command: 'cd /repo && pnpm install',
      },
      'en',
    ),
    'Install dependencies: pnpm install',
  );
  assert.equal(
    formatApprovalTitle(
      {
        title: 'Run command',
        description: 'pnpm build',
      },
      'zh',
    ),
    '执行构建：pnpm build',
  );
  assert.equal(
    formatApprovalTitle(
      {
        title: 'Run command',
      },
      'en',
    ),
    'Run command',
  );
});

test('formatApprovalTitle formats file edits, deletes, reads, and MCP tools cleanly', () => {
  assert.equal(
    formatApprovalTitle({ title: 'edit_file', detail: '/repo/packages/core/src/foo.ts' }, 'zh'),
    '修改文件：foo.ts',
  );
  assert.equal(
    formatApprovalTitle(
      { title: 'write_file', description: '{"file_path":"/tmp/settings.json","content":"{}"}' },
      'en',
    ),
    'Edit file: settings.json',
  );
  assert.equal(
    formatApprovalTitle({ title: 'delete_file', detail: 'dist/legacy.js' }, 'zh'),
    '删除文件：legacy.js',
  );
  assert.equal(
    formatApprovalTitle({ title: 'read_file', detail: '/etc/hosts' }, 'en'),
    'Read file: hosts',
  );
  assert.equal(
    formatApprovalTitle({ title: 'mcp__github__create_pull_request' }, 'zh'),
    '调用 MCP 工具：github/create_pull_request',
  );
  assert.equal(
    formatApprovalTitle({ toolName: 'mcp:docs:search_index', title: '' }, 'en'),
    'Call MCP tool: docs/search_index',
  );
});

test('formatApprovalTitle bounds very long commands and handles empty fallbacks safely', () => {
  const longCmd = 'pnpm test --filter ' + 'very-long-package-name-'.repeat(8);
  const formattedZh = formatApprovalTitle({ title: 'bash', command: longCmd }, 'zh');
  const formattedEn = formatApprovalTitle({ title: 'bash', command: longCmd }, 'en');
  assert.ok(formattedZh.length <= 72, `zh title too long: ${formattedZh.length}`);
  assert.ok(formattedEn.length <= 72, `en title too long: ${formattedEn.length}`);
  assert.ok(formattedZh.endsWith('…'));
  assert.ok(formattedEn.endsWith('…'));

  assert.equal(formatApprovalTitle({ title: '' }, 'zh'), '待确认操作');
  assert.equal(formatApprovalTitle({ title: '   ' }, 'en'), 'Approval required');
  assert.equal(formatApprovalTitle({ title: 'bash' }, 'zh'), '执行命令');
  assert.equal(formatApprovalTitle({ title: 'bash' }, 'en'), 'Run command');
});

test('ApprovalOutcome cleanly distinguishes denied, timeout, interrupted, and approved', () => {
  assert.deepEqual([...approvalOutcomes], ['approved', 'denied', 'timeout', 'interrupted']);
  for (const outcome of approvalOutcomes) {
    assert.equal(isApprovalOutcome(outcome), true);
  }
  assert.equal(isApprovalOutcome('cancelled'), false);
  assert.equal(isApprovalOutcome(undefined), false);

  const zhLabels = new Set(approvalOutcomes.map((o) => formatApprovalOutcomeLabel(o, 'zh')));
  const enLabels = new Set(approvalOutcomes.map((o) => formatApprovalOutcomeLabel(o, 'en')));
  assert.equal(zhLabels.size, 4, 'all Chinese outcome labels must be distinct');
  assert.equal(enLabels.size, 4, 'all English outcome labels must be distinct');
  assert.notEqual(
    formatApprovalOutcomeLabel('interrupted', 'zh'),
    formatApprovalOutcomeLabel('denied', 'zh'),
  );
  assert.notEqual(
    formatApprovalOutcomeLabel('timeout', 'en'),
    formatApprovalOutcomeLabel('denied', 'en'),
  );

  // Interruption and timeout must never be misclassified as user denial.
  assert.equal(resolveApprovalOutcome({ interrupted: true, decision: 'decline' }), 'interrupted');
  assert.equal(resolveApprovalOutcome({ timedOut: true, decision: 'decline' }), 'timeout');
  assert.equal(resolveApprovalOutcome({ decision: 'decline' }), 'denied');
  assert.equal(resolveApprovalOutcome({ decision: 'accept' }), 'approved');
  assert.equal(resolveApprovalOutcome({ decision: 'always' }), 'approved');
  assert.equal(resolveApprovalOutcome({ outcome: 'timeout', interrupted: true }), 'timeout');
  assert.equal(resolveApprovalOutcome({}), undefined);

  // Backward-compatible optional outcome field on Approval protocol object.
  const approval: Approval = {
    key: 'appr-1',
    title: 'bash',
    description: 'pnpm test',
    choices: ['accept', 'decline'],
    outcome: 'interrupted' satisfies ApprovalOutcome,
  };
  assert.equal(approval.outcome, 'interrupted');
  assert.equal(formatApprovalTitle(approval, 'zh'), '运行测试：pnpm test');
});
