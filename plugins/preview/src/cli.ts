import { writeFile } from 'node:fs/promises';
import { type Command, Option } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { PreviewClient } from './client.ts';
import type { PreviewRequestedMode, PreviewViewportMode } from './model.ts';

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new PreviewClient(ctx.client() as PierClient);

  const previewCommand = program
    .command('preview')
    .description('安全预览本机或远端配对设备的回环 Dev Server（无头浏览器远程视口与安全沙箱）');

  previewCommand
    .command('devices')
    .description('列出支持跨设备预览的本机与远端配对设备')
    .action(async () => {
      output(await client().devices());
    });

  previewCommand
    .command('targets')
    .description('探测本机或指定远端设备当前监听中的本地开发服务端口与活跃预览会话')
    .option('--device <deviceId>', '指定目标设备 ID（默认本机 Hub）')
    .action(async (opts: { device?: string }) => {
      output(await client().targets({ ...(opts.device ? { deviceId: opts.device } : {}) }));
    });

  previewCommand
    .command('open <target>')
    .description(
      '打开本机或远端设备回环预览会话（如 5173、localhost:3000 或 http://127.0.0.1:5173/app）',
    )
    .option('--device <deviceId>', '指定目标设备 ID（默认本机 Hub）')
    .option('--path <path>', '附加相对路径（仅在传纯端口时生效）')
    .addOption(
      new Option('--viewport <viewport>', '初始视口规格')
        .choices(['desktop', 'mobile'])
        .default('desktop'),
    )
    .addOption(
      new Option('--mode <mode>', '渲染模式')
        .choices(['auto', 'headless', 'sandbox'])
        .default('auto'),
    )
    .option('--snapshot <file>', '打开后立即截取 PNG 并保存到指定本地路径')
    .action(
      async (
        target: string,
        opts: {
          device?: string;
          path?: string;
          viewport: PreviewViewportMode;
          mode: PreviewRequestedMode;
          snapshot?: string;
        },
      ) => {
        const trimmed = target.trim();
        const purePort = /^:?(\d{1,5})$/.exec(trimmed);
        const session = await client().createSession({
          ...(opts.device ? { deviceId: opts.device } : {}),
          ...(purePort
            ? { port: Number(purePort[1]), ...(opts.path && { path: opts.path }) }
            : { url: trimmed }),
          viewport: opts.viewport,
          mode: opts.mode,
        });
        if (opts.snapshot) {
          const snap = await client().snapshot(session.id);
          if (snap.base64) {
            await writeFile(opts.snapshot, Buffer.from(snap.base64, 'base64'));
          }
          output({
            session,
            snapshot: {
              savedTo: snap.base64 ? opts.snapshot : null,
              mode: snap.mode,
              url: snap.url,
              title: snap.title,
              consoleErrorCount: snap.consoleErrorCount,
              contextSnippet: snap.contextSnippet,
            },
          });
          return;
        }
        output(session);
      },
    );

  previewCommand
    .command('sessions')
    .description('列出当前活跃的预览会话')
    .option('--device <deviceId>', '按设备 ID 过滤')
    .action(async (opts: { device?: string }) => {
      output(await client().listSessions({ ...(opts.device ? { deviceId: opts.device } : {}) }));
    });

  previewCommand
    .command('snapshot <sessionId>')
    .description('捕获预览会话当前页面 PNG 截图与上下文摘要')
    .option('--out <file>', '将 PNG 截图写入本地文件')
    .option('--full-page', '截取整页而非仅当前视口')
    .action(async (sessionId: string, opts: { out?: string; fullPage?: boolean }) => {
      const snap = await client().snapshot(sessionId, { fullPage: Boolean(opts.fullPage) });
      if (opts.out && snap.base64) {
        await writeFile(opts.out, Buffer.from(snap.base64, 'base64'));
        output({
          sessionId: snap.sessionId,
          deviceId: snap.deviceId,
          deviceName: snap.deviceName,
          mode: snap.mode,
          url: snap.url,
          title: snap.title,
          viewport: snap.viewport,
          width: snap.width,
          height: snap.height,
          consoleErrorCount: snap.consoleErrorCount,
          capturedAt: snap.capturedAt,
          contextSnippet: snap.contextSnippet,
          savedTo: opts.out,
        });
        return;
      }
      output(snap);
    });

  previewCommand
    .command('close [sessionId]')
    .description('关闭指定预览会话（或传 --all 关闭全部）')
    .option('--all', '关闭所有活跃预览会话')
    .action(async (sessionId: string | undefined, opts: { all?: boolean }) => {
      if (opts.all) {
        const { sessions } = await client().listSessions();
        const closed: string[] = [];
        for (const item of sessions) {
          await client().closeSession(item.id);
          closed.push(item.id);
        }
        output({ closed, count: closed.length });
        return;
      }
      if (!sessionId) {
        throw new Error('请指定要关闭的 sessionId，或传入 --all 关闭全部预览会话。');
      }
      output(await client().closeSession(sessionId));
    });
}
