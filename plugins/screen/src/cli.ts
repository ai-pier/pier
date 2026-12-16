import type { Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { ScreenClient } from './client.ts';

export function registerCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new ScreenClient(ctx.client() as PierClient);

  const screenCommand = program
    .command('screen')
    .description('查看 AI Pier 本机或远端设备上的环回 VNC 桌面端点状态');

  screenCommand
    .command('status [sessionId]')
    .description('探测指定会话、指定设备或全部可见设备的环回 VNC 端点状态')
    .option('-d, --device <deviceId>', '按设备 ID 探测指定设备的环回 VNC 端点')
    .option('-r, --refresh', '忽略短时探测缓存，强制重新扫描环回端口')
    .action(async (sessionId: string | undefined, opts: { device?: string; refresh?: boolean }) => {
      const refresh = opts.refresh === true;
      if (sessionId) {
        output(await client().targets({ sessionId, refresh }));
        return;
      }
      if (opts.device) {
        output(await client().targets({ deviceId: opts.device, refresh }));
        return;
      }
      output(await client().status({ refresh }));
    });
}
