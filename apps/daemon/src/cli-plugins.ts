import { pluginCommands } from './plugin-commands.ts';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Option } from 'commander';
import { isLocalDaemonReachable } from './daemon-probe.ts';

import type { CliContext } from './cli.ts';
import { parseJsonOptions, warnPluginFailures } from './cli-options.ts';
import type { SkippedSkillConflict, SkillTargetName } from './cli-skill-files.ts';
export function registerPluginsCommands(cli: CliContext) {
  const { program, config, output } = cli;
  const loadSkillTools = async () => {
    const [{ skillFiles }, skillDisk] = await Promise.all([
      import('./cli-skill-files.ts'),
      import('./skill-disk.ts'),
    ]);
    return { ...skillFiles(cli), ...skillDisk };
  };
  const pluginCommand = program.command('plugin').description('管理全栈插件（plugins.json）');
  pluginCommands(pluginCommand, config.state, output);
  pluginCommand.command('list').action(async () => {
    const { listPluginEntries } = await import('./plugins.ts');
    output(await listPluginEntries(config.state));
  });
  async function syncSkillsAfterPluginChange(opts: {
    mode: 'add' | 'remove';
    addedPluginIds?: readonly string[];
    removedPluginId?: string;
  }): Promise<{
    refreshed: string[];
    removed: string[];
    skipped: SkippedSkillConflict[];
  }> {
    const refreshed: string[] = [];
    const removed: string[] = [];
    const skipped: SkippedSkillConflict[] = [];
    const [
      { loadPluginsIsolated },
      {
        skillTargets,
        syncInstalledSkills,
        removeManagedPluginSkills,
        composedSkill,
        writeSkillFile,
      },
    ] = await Promise.all([import('./plugins.ts'), loadSkillTools()]);
    const { plugins: loaded, failures } = await loadPluginsIsolated(config.state, process.env);
    warnPluginFailures(failures);

    if (opts.mode === 'add') {
      const activeIds = new Set<string>([
        ...loaded.map((p) => p.id),
        ...(opts.addedPluginIds ?? []),
      ]);
      const synced = await syncInstalledSkills(loaded, { activePluginIds: activeIds });
      refreshed.push(...synced.refreshed);
      removed.push(...synced.removed);
      skipped.push(...synced.skipped);
      for (const item of synced.errors) {
        console.error(
          `本地 Skill 同步失败（${item.path}，可执行 pier skill install --target all 手动刷新）：${item.error}`,
        );
      }
      return { refreshed, removed, skipped };
    }

    const allTargets = skillTargets('all');
    const existingCore = allTargets.filter(({ path }) => existsSync(path));
    if (existingCore.length) {
      const content = await composedSkill(loaded);
      for (const { path } of existingCore) {
        await writeSkillFile(path, content);
        refreshed.push(path);
      }
    }

    if (opts.removedPluginId) {
      removed.push(...(await removeManagedPluginSkills(opts.removedPluginId)));
    }

    return { refreshed, removed, skipped };
  }
  async function reportChange<T extends { restartRequired?: boolean } & Record<string, unknown>>(
    result: T,
    syncOpts: {
      mode: 'add' | 'remove';
      addedPluginIds?: readonly string[];
      removedPluginId?: string;
    },
  ) {
    let skillsRefreshed: string[] = [];
    let skillsRemoved: string[] = [];
    let skillsSkipped: SkippedSkillConflict[] = [];
    try {
      const synced = await syncSkillsAfterPluginChange(syncOpts);
      skillsRefreshed = synced.refreshed;
      skillsRemoved = synced.removed;
      skillsSkipped = synced.skipped;
    } catch (error) {
      console.error(
        '本地 Skill 自动同步失败（可执行 pier skill install --target all 手动刷新）：' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    output({
      ...result,
      skillsRefreshed,
      ...(skillsRemoved.length > 0 && { skillsRemoved }),
      ...(skillsSkipped.length > 0 && { skillsSkipped }),
    });
    if (skillsRefreshed.length) {
      console.error('已自动同步本地 Skill：' + skillsRefreshed.join(', '));
    }
    if (skillsRemoved.length) {
      console.error('已清理托管插件 Skill：' + skillsRemoved.join(', '));
    }
    for (const item of skillsSkipped) {
      console.error(
        `提示：已跳过插件 "${item.pluginId}" 的 Skill "${item.name}"（${item.path} 存在非托管或归属其他插件的 Skill，未覆盖）。`,
      );
    }
    if (result.restartRequired && (await isLocalDaemonReachable(config.port)))
      console.error('检测到正在运行的 Pier 服务。执行 pier connect --restart 使插件变更生效。');
  }
  pluginCommand
    .command('add <targets...>')
    .option('--options <json>')
    .option('--registry <url>')
    .option('--upgrade')
    .action(
      async (
        targets: string[],
        opts: { options?: string; registry?: string; upgrade?: boolean },
      ) => {
        const { addPluginEntries } = await import('./plugins.ts');
        const result = await addPluginEntries(config.state, targets, {
          registry: opts.registry,
          upgrade: opts.upgrade,
          options: parseJsonOptions(opts.options),
        });
        await reportChange(result, {
          mode: 'add',
          addedPluginIds: result.added.map((item) => item.id),
        });
      },
    );
  pluginCommand.command('remove <target>').action(async (target: string) => {
    const { removePluginEntry } = await import('./plugins.ts');
    const result = await removePluginEntry(config.state, target);
    await reportChange(result, { mode: 'remove', removedPluginId: result.id });
  });
  pluginCommand
    .command('init <dir>')
    .description('初始化纯前端 WorkspaceView ADE 插件脚手架')
    .option('--template <template>', '插件模板（当前支持 workspace-view）', 'workspace-view')
    .option('--id <id>', '插件 ID（kebab-case，默认由目标目录名推导）')
    .option('--title <title>', '工作区视图标题（默认由插件 ID 推导）')
    .option('--force', '允许写入非空目标目录并覆盖同名脚手架文件')
    .option('--json', '以 JSON 格式输出结构化回执')
    .action(
      async (
        dir: string,
        opts: {
          template?: string;
          id?: string;
          title?: string;
          force?: boolean;
          json?: boolean;
        },
      ) => {
        const { formatPluginInitSummary, initPluginScaffold } = await import('./plugin-init.ts');
        const result = await initPluginScaffold({
          dir,
          template: opts.template,
          id: opts.id,
          title: opts.title,
          force: opts.force,
          cliVersion: cli.cliVersion,
        });
        if (opts.json) {
          output(result);
        } else {
          console.log(formatPluginInitSummary(result));
        }
      },
    );
  const skillCommand = program
    .command('skill')
    .description('输出或安装内置的 ai-pier Agent Skill（帮助其他 Agent 零摸索掌握 pier CLI）');
  skillCommand
    .command('print')
    .description('输出核心 Skill 和所有已安装插件贡献的章节')
    .action(async () => {
      const { composedSkill } = await loadSkillTools();
      const content = await composedSkill();
      process.stdout.write(content);
    });
  skillCommand
    .command('path')
    .description('输出内置 ai-pier SKILL.md 绝对路径')
    .action(async () => {
      const { resolveBundledSkillPath } = await loadSkillTools();
      output({ path: resolveBundledSkillPath() });
    });
  skillCommand
    .command('status')
    .description(
      '检查本机已安装的 ai-pier Skill 及插件独立 Skill 是否与当前 CLI 版本和插件组合同步',
    )
    .action(async () => {
      const {
        skillTargets,
        currentSkillFingerprint,
        parseSkillFingerprint,
        inspectManagedSkillOwner,
        collectPluginSkillBundles,
        composedSkill,
        compareReferences,
        inspectSkillFile,
        skillText,
      } = await loadSkillTools();
      const currentFp = currentSkillFingerprint();
      const expectedCore = await composedSkill();
      const ownedBundles = await collectPluginSkillBundles(cli.plugins);
      const current = {
        ...currentFp,
        pluginSkills: ownedBundles.map((item) => ({
          name: item.bundle.name,
          pluginId: item.pluginId,
          version: item.version,
          references: Object.keys(item.bundle.references).sort(),
        })),
      };
      const targets = await Promise.all(
        skillTargets('all').map(async ({ target, path, skillRoot }) => {
          const state = inspectSkillFile(path);
          const coreInstalled = state !== 'missing';
          const core = state === 'regular' ? skillText(await readFile(path, 'utf8')) : undefined;
          const found = core ? parseSkillFingerprint(core) : undefined;
          const coreUpToDate = core === expectedCore;

          const pluginSkills = await Promise.all(
            ownedBundles.map(async (item) => {
              const skillDir = join(skillRoot, item.bundle.name);
              const skillMdPath = join(skillDir, 'SKILL.md');
              const owner = await inspectManagedSkillOwner(skillDir);
              if (owner.state === 'missing') {
                return {
                  name: item.bundle.name,
                  pluginId: item.pluginId,
                  path: skillMdPath,
                  installed: false,
                  managed: false,
                  upToDate: false,
                };
              }
              if (owner.state === 'unmanaged') {
                return {
                  name: item.bundle.name,
                  pluginId: item.pluginId,
                  path: skillMdPath,
                  installed: true,
                  managed: false,
                  upToDate: false,
                  conflict: 'unmanaged',
                };
              }
              if (owner.pluginId !== item.pluginId) {
                return {
                  name: item.bundle.name,
                  pluginId: item.pluginId,
                  path: skillMdPath,
                  installed: true,
                  managed: false,
                  upToDate: false,
                  conflict: 'owned_by_other_plugin',
                  ownerPluginId: owner.pluginId,
                };
              }
              const driftedFiles: string[] = [];
              if (skillText(owner.content) !== skillText(item.renderedSkillMd)) {
                driftedFiles.push('SKILL.md');
              }
              driftedFiles.push(...(await compareReferences(skillDir, item.bundle.references)));
              return {
                name: item.bundle.name,
                pluginId: item.pluginId,
                path: skillMdPath,
                installed: true,
                managed: true,
                version: owner.version,
                upToDate: driftedFiles.length === 0,
                ...(driftedFiles.length > 0 && { driftedFiles }),
              };
            }),
          );

          const anyPluginInstalled = pluginSkills.some((item) => item.installed);
          const allPluginUpToDate = pluginSkills.every((item) => item.upToDate);
          const targetUpToDate = coreInstalled
            ? coreUpToDate && allPluginUpToDate
            : anyPluginInstalled
              ? allPluginUpToDate
              : false;

          return {
            target,
            path,
            installed: coreInstalled,
            upToDate: targetUpToDate,
            ...(found && { cli: found.cli, plugins: found.plugins, marker: found.marker }),
            ...(pluginSkills.length > 0 && { pluginSkills }),
          };
        }),
      );
      const activeTargets = targets.filter(
        (item) => item.installed || (item.pluginSkills?.some((skill) => skill.installed) ?? false),
      );
      const upToDate = activeTargets.length > 0 && activeTargets.every((item) => item.upToDate);
      output({ upToDate, targets, current });
    });
  skillCommand
    .command('install')
    .description('将 ai-pier Skill 及插件独立 Skill 安装到本机 Agent Skill 目录')
    .addOption(
      new Option('--target <target>', '安装目标目录集合')
        .choices(['agents', 'claude', 'codex', 'all'])
        .default('agents'),
    )
    .action(async (opts: { target: SkillTargetName | 'all' }) => {
      const {
        skillTargets,
        collectPluginSkillBundles,
        syncPluginSkillsInRoot,
        composedSkill,
        resolveBundledSkillPath,
        writeSkillFile,
      } = await loadSkillTools();
      const src = resolveBundledSkillPath();
      const content = await composedSkill();
      const ownedBundles = await collectPluginSkillBundles(cli.plugins);
      const activeIds = new Set(cli.plugins.map((p) => p.id));
      const resolvedTargets = skillTargets(opts.target);
      const installed: string[] = [];
      const pluginSkills: string[] = [];
      const skipped: SkippedSkillConflict[] = [];
      for (const target of resolvedTargets) {
        await writeSkillFile(target.path, content);
        installed.push(target.path);
        if (ownedBundles.length > 0 || existsSync(target.skillRoot)) {
          const res = await syncPluginSkillsInRoot(target.skillRoot, ownedBundles, activeIds);
          pluginSkills.push(...res.written);
          skipped.push(...res.skipped);
        }
      }
      output({
        installed,
        ...(pluginSkills.length > 0 && { pluginSkills }),
        ...(skipped.length > 0 && { skipped }),
        source: src,
      });
      for (const item of skipped) {
        console.error(
          `提示：已跳过插件 "${item.pluginId}" 的 Skill "${item.name}"（${item.path} 存在非托管或归属其他插件的 Skill，未覆盖）。`,
        );
      }
    });
  skillCommand
    .command('sync')
    .description(
      '仅刷新已存在的 ai-pier Skill 及已检测宿主目录中的插件独立 Skill（不创建不存在的宿主目录，不覆盖用户手写 Skill）',
    )
    .action(async () => {
      const { syncInstalledSkills } = await loadSkillTools();
      const result = await syncInstalledSkills(cli.plugins);
      output({
        refreshed: result.refreshed,
        ...(result.removed.length > 0 && { removed: result.removed }),
        ...(result.unchanged.length > 0 && { unchanged: result.unchanged }),
        ...(result.skipped.length > 0 && { skipped: result.skipped }),
        ...(result.errors.length > 0 && { errors: result.errors }),
      });
      for (const item of result.skipped) {
        console.error(
          `提示：已跳过插件 "${item.pluginId}" 的 Skill "${item.name}"（${item.path} 存在非托管或归属其他插件的 Skill，未覆盖）。`,
        );
      }
      if (result.errors.length > 0) {
        for (const item of result.errors) {
          console.error(`Skill 同步失败（${item.path}）：${item.error}`);
        }
        process.exitCode = 1;
      }
    });
}
