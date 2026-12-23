import type { PluginLoadFailure } from './plugins.ts';
import { type Command, InvalidArgumentError } from 'commander';

export function attachIdempotentJsonOption(root: Command): void {
  const walk = (cmd: Command) => {
    if (!cmd.options.some((opt) => opt.long === '--json')) {
      cmd.option('--json', '以 JSON 格式输出');
    }
    for (const sub of cmd.commands) {
      walk(sub);
    }
  };
  walk(root);
  root.hook('preAction', (_thisCommand, actionCommand) => {
    if (actionCommand.optsWithGlobals().json && !actionCommand.opts().json) {
      actionCommand.setOptionValue('json', true);
    }
  });
}

export function countOption(maximum: number) {
  return (text: string) => {
    if (!/^[1-9]\d*$/.test(text) || Number(text) > maximum)
      throw new InvalidArgumentError('请指定 1 到 ' + maximum + ' 的整数');
    return Number(text);
  };
}

export function parseJsonOptions(raw?: string): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidArgumentError('--options 必须是有效的 JSON 对象');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidArgumentError('--options 必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}
export function warnPluginFailures(failures: readonly PluginLoadFailure[]) {
  for (const failure of failures) {
    const target = failure.id ?? failure.module;
    const suffix =
      failure.hint && !failure.error.includes('pier plugin remove') ? ` ${failure.hint}` : '';
    console.error(`[pier] Warning: skipping plugin "${target}": ${failure.error}${suffix}`);
  }
}
