import { type Command, InvalidArgumentError } from 'commander';
import type { MattersClient } from './client.ts';

export function registerMatterOpsCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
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
