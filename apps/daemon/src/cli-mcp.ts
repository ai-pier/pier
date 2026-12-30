import { Option, type Command } from 'commander';
import {
  pierMcpAccessModes,
  pierMcpToolsModes,
  type PierMcpAccess,
  type PierMcpToolsMode,
} from '@ai-pier/core/mcp-contracts';
import type { PierClient } from '@ai-pier/sdk';

export interface McpCliContext {
  program: Command;
  base: string;
  client(): PierClient;
}

export function registerMcpCommand(cli: McpCliContext): void {
  const { program, base, client } = cli;
  program
    .command('mcp')
    .description('通过标准输入与输出为 Agent 提供工作区会话工具')
    .addOption(
      new Option('--access <mode>', '会话工具的访问模式')
        .choices([...pierMcpAccessModes])
        .default('read-write'),
    )
    .addOption(
      new Option(
        '--tools <mode>',
        'MCP 工具暴露模式（compact 仅展开热路径并按需发现，full 全部平铺）',
      )
        .choices([...pierMcpToolsModes])
        .default('compact'),
    )
    .addOption(new Option('--restricted').hideHelp())
    .action(
      async ({
        access,
        tools,
        restricted,
      }: {
        access: PierMcpAccess;
        tools: PierMcpToolsMode;
        restricted?: boolean;
      }) => {
        if (restricted && !process.env.PIER_MCP_SESSION_CREDENTIAL)
          throw new Error('Missing restricted MCP session credential');
        const { serveAgentMcp } = await import('./agent-mcp.ts');
        await serveAgentMcp(base, client, access, tools);
      },
    );
}
