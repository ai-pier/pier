import { Option, type Command } from 'commander';
import type { SourceChange, PluginSource } from './plugin-catalog.ts';

export function pluginCommands(plugin: Command, state: string, output: (value: unknown) => void) {
  async function toggle(id: string, enabled: boolean, replaceConflicts?: boolean) {
    const { loadPluginHost } = await import('./plugins.ts');
    const { pluginManagement } = await loadPluginHost(state);
    const { restartRequired } = await pluginManagement(
      enabled ? { action: 'enable', id, replaceConflicts } : { action: 'disable', id },
    );
    output({ id, enabled, restartRequired });
  }
  plugin
    .command('enable <id>')
    .option('--replace-conflicts')
    .action((id: string, opts: { replaceConflicts?: boolean }) =>
      toggle(id, true, opts.replaceConflicts),
    );
  plugin.command('disable <id>').action((id: string) => toggle(id, false));

  const source = plugin.command('source').description('管理订阅的插件目录');
  async function update(change?: SourceChange) {
    const { pluginCatalog } = await import('./plugin-catalog.ts');
    const { sources } = await pluginCatalog(state, change);
    output({ sources });
  }
  source.command('list').action(() => update());
  source
    .command('add <url-or-github-shorthand>')
    .option('--name <label>')
    .addOption(new Option('--kind <kind>').choices(['community', 'internal', 'official']))
    .action((url: string, options: { name?: string; kind?: PluginSource['kind'] }) =>
      update({
        action: 'addSource',
        source: {
          url,
          ...(options.name !== undefined && { name: options.name }),
          ...(options.kind !== undefined && { kind: options.kind }),
        },
      }),
    );
  source
    .command('remove <id-or-url>')
    .action((id: string) => update({ action: 'removeSource', id }));
  source.command('refresh').action(() => update({ action: 'refreshSources' }));
}
