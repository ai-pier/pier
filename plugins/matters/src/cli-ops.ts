import { type Command, InvalidArgumentError, Option } from 'commander';
import type { MattersClient } from './client.ts';
import {
  dispatchModes,
  experimentalSettingsPatch,
  intakeDecisions,
  intakeRouteSchema,
} from './model.ts';

export function registerMatterOpsCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
  matterCommand
    .command('roots <matterId>')
    .description('查看、绑定或移除本机项目目录')
    .addOption(new Option('--add <path>', '绑定本机绝对路径').conflicts('remove'))
    .option('--remove <rootKey>', '移除目录关联')
    .action(async (id: string, opts: { add?: string; remove?: string }) => {
      if (opts.add) output(await client().addProjectRoot(id, opts.add));
      else if (opts.remove) output(await client().removeProjectRoot(id, opts.remove));
      else output(await client().listProjectRoots(id));
    });

  matterCommand
    .command('guidance')
    .description('查看领航模式的主控协作规范')
    .action(async () => output(await client().coordinatorGuidance()));
  const intake = matterCommand.command('intake').description('查询主控当前工作或按需求归组');
  intake
    .command('candidates [intakeId]')
    .option('--current', '使用 PIER_SESSION_ID 对应的主控会话')
    .option('--project-paths <paths...>', '目标项目目录')
    .action(
      async (id: string | undefined, opts: { current?: boolean; projectPaths?: string[] }) => {
        const ref = opts.current ? process.env.PIER_SESSION_ID?.trim() : id;
        if (!ref)
          throw new Error('请传入主控入口 ID，或在已有 PIER_SESSION_ID 的会话中使用 --current。');
        output(await client().intakeCandidates(ref, { projectPaths: opts.projectPaths }));
      },
    );
  intake
    .command('show <sessionId>')
    .action(async (id: string) => output(await client().getSessionIntake(id)));
  intake
    .command('undo <sessionId>')
    .option('--intake-id <id>', '只撤销指定的归组决定')
    .option('--expected-version <version>', '归组决定的更新时间')
    .action(async (id: string, opts: { intakeId?: string; expectedVersion?: string }) =>
      output(await client().undoIntake(id, opts)),
    );
  intake
    .command('route <intakeId>')
    .addOption(
      new Option('--decision <decision>').choices([...intakeDecisions]).makeOptionMandatory(),
    )
    .option('--item-key <key>', '同一条输入中独立需求的稳定序号')
    .option('--expected-version <version>', '待确认决定的版本')
    .option('--matter-id <id>', '目标事项')
    .option('--matter-ids <ids...>', '候选事项')
    .option('--parent-id <id>', '父项目事项')
    .option('--duplicate-session-id <id>', '重复任务的活跃会话')
    .option('--title <text>', '需求名称')
    .option('--goal <text>', '需求目标')
    .option('--reason <text>', '建议原因')
    .option('--project-paths <paths...>', '附加项目目录绝对路径')
    .action(async (id: string, opts: Record<string, unknown>) => {
      const { json: _json, ...routeOpts } = opts;
      output(await client().routeIntake(id, intakeRouteSchema.parse(routeOpts)));
    });

  const presets = matterCommand
    .command('preset')
    .description('查看和切换工作区协作模型搭配（管理员）');
  presets
    .command('list')
    .option('--device <id>', '校验目标设备')
    .action(async ({ device }) => output(await client().listDispatchPresets(device)));
  for (const op of ['preview', 'apply']) {
    const cmd = presets
      .command(op + ' [id]')
      .description('指定搭配 ID 或 undo 撤销。通过 --profiles 预览或应用评测推荐。')
      .option('--device <id>', '校验目标设备')
      .option('--providers <json>', '按运行时指定官方搭配的通道，如 {"codex":"team"}')
      .option('--profiles <json>', '角色配置')
      .option('--preserve-existing', '保留已配置的角色');
    if (op === 'apply')
      cmd
        .requiredOption('--token <token>', '预览返回的 token')
        .requiredOption('--confirm', '确认切换并开启岗位分工，已保存的领航模式也会生效');
    cmd.action(async (id, opts) => {
      const input = {
        id,
        deviceId: opts.device,
        providers: opts.providers ? JSON.parse(opts.providers) : undefined,
        profiles: opts.profiles ? JSON.parse(opts.profiles) : undefined,
        preserveExisting: opts.preserveExisting,
      };
      output(
        op === 'preview'
          ? await client().previewDispatchPreset(input)
          : await client().applyDispatchPreset({
              ...input,
              token: opts.token,
              confirm: opts.confirm,
            }),
      );
    });
  }
  for (const action of ['save', 'update', 'rename', 'delete'] as const) {
    const cmd = presets
      .command(action)
      .requiredOption('--version <version>', 'list 返回的配置版本');
    if (action !== 'save') cmd.argument('<id>');
    if (action !== 'delete') cmd.argument(action === 'update' ? '[name]' : '<name>');
    if (action === 'save' || action === 'update')
      cmd
        .option(
          '--profiles <json>',
          '完整角色快照，{} 为全自动。省略时新建保存当前设置，编辑保留原配置',
        )
        .option('--description <text>', '搭配备注，最多 200 字，空串清除');
    cmd.action(async (...args) => {
      const [first, second] = args;
      const { version, profiles, description } = cmd.opts();
      output(
        await client().editDispatchPreset({
          action,
          version,
          id: action === 'save' ? undefined : first,
          name: action === 'delete' ? undefined : action === 'save' ? first : second,
          profiles: profiles === undefined ? undefined : JSON.parse(profiles),
          description,
        }),
      );
    });
  }
  matterCommand
    .command('settings')
    .description('读取或更新事项实验设置（仅管理员）')
    .addOption(new Option('--experimental <mode>', '实验功能总开关').choices(['on', 'off']))
    .addOption(new Option('--auto-group <mode>', '领航模式').choices(['on', 'off']))
    .option('--set <json>', '部分更新实验设置，可传 rolePrompts 和 dispatchProfiles')
    .option(
      '--role-prompts <json>',
      `按角色更新 coordinator / ${dispatchModes.join(' / ')} 行为提示词，空串恢复默认`,
    )
    .action(
      async (opts: {
        experimental?: string;
        autoGroup?: string;
        set?: string;
        rolePrompts?: string;
      }) => {
        const patch = experimentalSettingsPatch.parse(
          opts.set === undefined ? {} : JSON.parse(opts.set),
        );
        if (opts.rolePrompts !== undefined) {
          const { rolePrompts } = experimentalSettingsPatch.parse({
            rolePrompts: JSON.parse(opts.rolePrompts),
          });
          patch.rolePrompts = { ...patch.rolePrompts, ...rolePrompts };
        }
        if (opts.experimental) patch.enabled = opts.experimental === 'on';
        if (opts.autoGroup) patch.autoGroupEnabled = opts.autoGroup === 'on';
        output(
          Object.keys(patch).length
            ? await client().updateExperimentalSettings(patch)
            : await client().getExperimentalSettings(),
        );
      },
    );

  matterCommand
    .command('delete <matterId>')
    .description('删除指定事项分组（不可逆，必须显式传入 --yes 确认）')
    .option('--yes', '确认删除该事项分组', false)
    .option('--json', '输出结构化 JSON', false)
    .action(async (matterId: string, opts: { yes?: boolean; json?: boolean }) => {
      if (!opts.yes) {
        throw new InvalidArgumentError(
          '删除事项为不可逆操作，为防误删请显式传入 --yes 确认（例如：pier matter delete <matterId> --yes）。',
        );
      }
      output(await client().deleteMatter(matterId));
    });

  matterCommand
    .command('session-context <sessionId>')
    .description('查询指定会话所属事项的完整上下文，或使用 --role-only 仅查询角色')
    .option('--role-only', '仅查询会话在事项中的角色（GET /api/matters/sessions/:id/role）', false)
    .option('--query <text>', '搜索会话花名册（配合完整上下文）')
    .option('--only-active', '仅返回活跃成员（配合完整上下文）')
    .option('--descendants', '包含后代事项成员（配合完整上下文）')
    .option('--json', '输出结构化 JSON', false)
    .action(
      async (
        sessionId: string,
        opts: {
          roleOnly?: boolean;
          query?: string;
          onlyActive?: boolean;
          descendants?: boolean;
          json?: boolean;
        },
      ) => {
        if (opts.roleOnly) {
          output(await client().sessionMatterRole(sessionId));
          return;
        }
        output(
          await client().sessionMatterContext(sessionId, {
            query: opts.query,
            onlyActive: opts.onlyActive,
            includeDescendants: opts.descendants,
          }),
        );
      },
    );
}
