import assert from 'node:assert/strict';
import test from 'node:test';
import { filterSidebarSearchCommands } from '../src/sidebar/search-index.ts';
import type { SidebarSearchCommand } from '../src/sidebar/types.ts';

const commands: readonly SidebarSearchCommand[] = [
  {
    key: 'usage:open-workspace-view:dashboard',
    id: 'open-workspace-view:dashboard',
    pluginId: 'usage',
    title: '用量 & 额度',
    subtitle: '查看 Token 消耗与模型配额',
    group: '工作区',
    run() {},
  },
  {
    key: 'cron:trigger-all',
    id: 'trigger-all',
    pluginId: 'cron',
    title: 'Run scheduled checks',
    subtitle: 'Execute due automations now',
    group: 'Automations',
    run() {},
  },
];

test('filterSidebarSearchCommands returns empty list for blank queries or missing commands', () => {
  assert.deepEqual(filterSidebarSearchCommands(commands, ''), []);
  assert.deepEqual(filterSidebarSearchCommands(commands, '   '), []);
  assert.deepEqual(filterSidebarSearchCommands(undefined, '用量'), []);
  assert.deepEqual(filterSidebarSearchCommands([], '用量'), []);
});

test('filterSidebarSearchCommands matches title, subtitle, group, id, and pluginId case-insensitively', () => {
  assert.deepEqual(
    filterSidebarSearchCommands(commands, '用量').map((c) => c.key),
    ['usage:open-workspace-view:dashboard'],
  );
  assert.deepEqual(
    filterSidebarSearchCommands(commands, 'TOKEN').map((c) => c.key),
    ['usage:open-workspace-view:dashboard'],
  );
  assert.deepEqual(
    filterSidebarSearchCommands(commands, 'automations').map((c) => c.key),
    ['cron:trigger-all'],
  );
  assert.deepEqual(
    filterSidebarSearchCommands(commands, 'trigger-all').map((c) => c.key),
    ['cron:trigger-all'],
  );
  assert.deepEqual(
    filterSidebarSearchCommands(commands, 'USAGE').map((c) => c.key),
    ['usage:open-workspace-view:dashboard'],
  );
  assert.deepEqual(filterSidebarSearchCommands(commands, 'no-such-command'), []);
});
