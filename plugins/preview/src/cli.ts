import { writeFile } from 'node:fs/promises';
import { type Command, Option } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { PreviewClient } from './client.ts';
import type { PreviewInteractInput, PreviewRequestedMode, PreviewViewportMode } from './model.ts';

const previewInteractTypes = [
  'click',
  'move',
  'wheel',
  'type',
  'key',
  'navigate',
  'back',
  'forward',
  'reload',
  'viewport',
  'clear-console',
] as const;

type PreviewInteractType = (typeof previewInteractTypes)[number];

function parseFiniteNumber(
  raw: string,
  flagName: string,
  bounds?: { min?: number; max?: number },
): number {
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new PierPluginCliError(
      'invalid_argument',
      `参数 ${flagName} 必须是有效数字，收到：${raw}`,
      {
        exitCode: 2,
        recoverable: true,
      },
    );
  }
  if (bounds?.min !== undefined && value < bounds.min) {
    throw new PierPluginCliError(
      'invalid_argument',
      `参数 ${flagName} 不能小于 ${bounds.min}，收到：${raw}`,
      { exitCode: 2, recoverable: true },
    );
  }
  if (bounds?.max !== undefined && value > bounds.max) {
    throw new PierPluginCliError(
      'invalid_argument',
      `参数 ${flagName} 不能大于 ${bounds.max}，收到：${raw}`,
      { exitCode: 2, recoverable: true },
    );
  }
  return value;
}

interface PreviewInteractCliOptions {
  type: PreviewInteractType;
  x?: string;
  y?: string;
  button?: 'left' | 'right' | 'middle';
  clickCount?: string;
  deltaX?: string;
  deltaY?: string;
  text?: string;
  key?: string;
  url?: string;
  host?: string;
  port?: string;
  path?: string;
  viewport?: PreviewViewportMode;
}

function buildInteractPayload(opts: PreviewInteractCliOptions): PreviewInteractInput {
  switch (opts.type) {
    case 'click': {
      if (opts.x === undefined || opts.y === undefined) {
        throw new PierPluginCliError('invalid_argument', 'type=click 必须提供 --x 和 --y。', {
          exitCode: 2,
          recoverable: true,
        });
      }
      const clickCount =
        opts.clickCount !== undefined
          ? parseFiniteNumber(opts.clickCount, '--click-count', { min: 1, max: 2 })
          : undefined;
      if (clickCount !== undefined && !Number.isInteger(clickCount)) {
        throw new PierPluginCliError('invalid_argument', '--click-count 必须是 1 或 2。', {
          exitCode: 2,
          recoverable: true,
        });
      }
      return {
        type: 'click',
        x: parseFiniteNumber(opts.x, '--x'),
        y: parseFiniteNumber(opts.y, '--y'),
        ...(opts.button && { button: opts.button }),
        ...(clickCount !== undefined && { clickCount }),
      };
    }
    case 'move': {
      if (opts.x === undefined || opts.y === undefined) {
        throw new PierPluginCliError('invalid_argument', 'type=move 必须提供 --x 和 --y。', {
          exitCode: 2,
          recoverable: true,
        });
      }
      return {
        type: 'move',
        x: parseFiniteNumber(opts.x, '--x'),
        y: parseFiniteNumber(opts.y, '--y'),
      };
    }
    case 'wheel': {
      if (opts.deltaX === undefined && opts.deltaY === undefined) {
        throw new PierPluginCliError(
          'invalid_argument',
          'type=wheel 至少需要提供 --delta-x 或 --delta-y 之一。',
          { exitCode: 2, recoverable: true },
        );
      }
      return {
        type: 'wheel',
        ...(opts.x !== undefined && { x: parseFiniteNumber(opts.x, '--x') }),
        ...(opts.y !== undefined && { y: parseFiniteNumber(opts.y, '--y') }),
        deltaX: opts.deltaX !== undefined ? parseFiniteNumber(opts.deltaX, '--delta-x') : 0,
        deltaY: opts.deltaY !== undefined ? parseFiniteNumber(opts.deltaY, '--delta-y') : 0,
      };
    }
    case 'type': {
      if (opts.text === undefined) {
        throw new PierPluginCliError('invalid_argument', 'type=type 必须提供 --text。', {
          exitCode: 2,
          recoverable: true,
        });
      }
      return { type: 'type', text: opts.text };
    }
    case 'key': {
      if (!opts.key) {
        throw new PierPluginCliError('invalid_argument', 'type=key 必须提供 --key。', {
          exitCode: 2,
          recoverable: true,
        });
      }
      return { type: 'key', key: opts.key };
    }
    case 'navigate': {
      const port =
        opts.port !== undefined
          ? parseFiniteNumber(opts.port, '--port', { min: 1024, max: 65535 })
          : undefined;
      if (!opts.url && port === undefined && !opts.host && !opts.path) {
        throw new PierPluginCliError(
          'invalid_argument',
          'type=navigate 必须提供 --url 或 --port（可选 --host/--path）。',
          { exitCode: 2, recoverable: true },
        );
      }
      return {
        type: 'navigate',
        ...(opts.url && { url: opts.url }),
        ...(opts.host && { host: opts.host }),
        ...(port !== undefined && { port }),
        ...(opts.path && { path: opts.path }),
      };
    }
    case 'viewport': {
      if (!opts.viewport) {
        throw new PierPluginCliError(
          'invalid_argument',
          'type=viewport 必须提供 --viewport desktop|mobile。',
          { exitCode: 2, recoverable: true },
        );
      }
      return { type: 'viewport', viewport: opts.viewport };
    }
    case 'back':
    case 'forward':
    case 'reload':
    case 'clear-console':
      return { type: opts.type };
  }
}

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
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      output(await client().devices());
    });

  previewCommand
    .command('targets')
    .description('探测本机或指定远端设备当前监听中的本地开发服务端口与活跃预览会话')
    .option('--device <deviceId>', '指定目标设备 ID（默认本机 Hub）')
    .option('--json', '输出结构化 JSON')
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
    .option('--json', '输出结构化 JSON')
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
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { device?: string }) => {
      output(await client().listSessions({ ...(opts.device ? { deviceId: opts.device } : {}) }));
    });

  previewCommand
    .command('show <sessionId>')
    .description(
      '查看指定预览会话的最新状态、URL、视口与控制台错误（GET /api/plugins/preview/sessions/:id）',
    )
    .option('--json', '输出结构化 JSON')
    .action(async (sessionId: string) => {
      output(await client().getSession(sessionId));
    });

  previewCommand
    .command('inspect <sessionId>')
    .description(
      '按视口归一化坐标（0..1）拾取页面元素与 CSS 选择器（POST /api/plugins/preview/sessions/:id/inspect）',
    )
    .requiredOption('--x <ratio>', '水平归一化坐标（0..1）')
    .requiredOption('--y <ratio>', '垂直归一化坐标（0..1）')
    .option('--json', '输出结构化 JSON')
    .action(async (sessionId: string, opts: { x: string; y: string }) => {
      const x = parseFiniteNumber(opts.x, '--x', { min: 0, max: 1 });
      const y = parseFiniteNumber(opts.y, '--y', { min: 0, max: 1 });
      output(await client().inspect(sessionId, { x, y }));
    });

  previewCommand
    .command('interact <sessionId>')
    .description(
      '向预览会话发送交互指令并返回最新帧元信息（POST /api/plugins/preview/sessions/:id/interact）',
    )
    .addOption(
      new Option('--type <action>', '交互动作类型')
        .choices([...previewInteractTypes])
        .makeOptionMandatory(),
    )
    .option('--x <num>', 'X 坐标（click / move 必填，wheel 可选）')
    .option('--y <num>', 'Y 坐标（click / move 必填，wheel 可选）')
    .addOption(
      new Option('--button <button>', '鼠标按键（click 可选）').choices([
        'left',
        'right',
        'middle',
      ]),
    )
    .option('--click-count <n>', '点击次数 1 或 2（click 可选）')
    .option('--delta-x <num>', '水平滚轮增量（wheel 使用）')
    .option('--delta-y <num>', '垂直滚轮增量（wheel 使用）')
    .option('--text <text>', '输入文本（type 必填）')
    .option('--key <key>', '按键名（key 必填，如 Enter、Escape、Tab）')
    .option('--url <url>', '目标回环 URL（navigate 使用）')
    .option('--host <host>', '目标回环主机（navigate 使用）')
    .option('--port <port>', '目标回环端口（navigate 使用）')
    .option('--path <path>', '目标路径（navigate 使用）')
    .addOption(
      new Option('--viewport <viewport>', '目标视口（viewport 必填）').choices([
        'desktop',
        'mobile',
      ]),
    )
    .option('--json', '输出结构化 JSON')
    .action(async (sessionId: string, opts: PreviewInteractCliOptions) => {
      const payload = buildInteractPayload(opts);
      output(await client().interact(sessionId, payload));
    });

  previewCommand
    .command('snapshot <sessionId>')
    .description('捕获预览会话当前页面 PNG 截图与上下文摘要')
    .option('--out <file>', '将 PNG 截图写入本地文件')
    .option('--full-page', '截取整页而非仅当前视口')
    .option('--json', '输出结构化 JSON')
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
    .option('--json', '输出结构化 JSON')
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
