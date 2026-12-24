import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { InvalidArgumentError, type Command } from 'commander';
import { isLocalDaemonReachable } from './daemon-probe.ts';
import type { CliContext } from './cli.ts';
import { countOption } from './cli-options.ts';

function isHumanTty(jsonFlag?: boolean): boolean {
  return Boolean(process.stdout.isTTY) && !jsonFlag;
}

export function registerExposeAndPairingCommands(cli: CliContext): void {
  const { program, config, client, output, daemonOptions } = cli;

  program
    .command('pair-code')
    .description(
      '生成一次性短配对码及一键接入命令（省略 --origin 时由服务端按统一规则自动解析 HTTPS 入口）',
    )
    .option('--origin <url>', '汇总中心访问地址，用于自动拼接 pier connect 命令')
    .option('--json', '始终以结构化 JSON 输出')
    .option(
      '--command',
      '仅输出一行可直接执行的 pier connect 命令（无可达非回环 HTTPS 入口时报错退出）',
    )
    .action(async (opts: { origin?: string; json?: boolean; command?: boolean }) => {
      const result = await client().createDevicePairCode({
        ...(opts.origin && { origin: opts.origin }),
      });

      if (opts.command) {
        if (result.command && result.warning !== 'loopback_origin') {
          console.log(result.command);
          return;
        }
        console.error(
          '当前未检测到其他设备可访问的 HTTPS 入口。请先执行 `pier expose lan`（局域网开发机）或 `pier expose tailscale`，或通过 `--origin https://...` 指定地址。',
        );
        process.exitCode = 1;
        return;
      }

      if (!isHumanTty(opts.json)) {
        output(result);
        return;
      }

      const minutes = Math.max(1, Math.round(result.expiresIn / 60));
      if (result.command && result.warning !== 'loopback_origin') {
        console.log(`一次性设备接入命令（${minutes} 分钟内有效）：\n`);
        console.log(`  ${result.command}\n`);
        console.log(`配对码：${result.code}`);
        return;
      }

      console.log(
        '当前仅本机回环监听，请先执行 `pier expose lan`（局域网开发机）或 `pier expose tailscale` 或传 `--origin https://...`。',
      );
      console.log(`一次性短配对码（${minutes} 分钟内有效）：${result.code}`);
    });

  program
    .command('invite-device')
    .description('创建一次性设备配对链接（省略 --origin 时自动复用服务端解析的 HTTPS 入口）')
    .option('--origin <https-url>', '其他设备可访问的工作区 HTTPS 地址')
    .action(async (opts: { origin?: string }) => {
      const local = client();
      const origin = opts.origin ?? (await local.devices()).suggestedOrigin;
      if (!origin) {
        throw new InvalidArgumentError(
          '请通过 --origin <https-url> 指定其他设备可访问的 HTTPS 地址，或先运行 pier expose lan 或 pier expose tailscale。',
        );
      }
      output(await local.deviceInvitation(origin));
    });

  const exposeCommand = program
    .command('expose')
    .description('零服务器暴露本机 Pier 汇总中心（支持内置局域网 HTTPS 与 Tailscale Serve）');

  const lanCommand = exposeCommand
    .command('lan')
    .description('开启内置局域网 HTTPS 入口（自动签发本机 SAN 自签证书并附带 --pin 校验）')
    .option('--host <ip>', '显式指定绑定的本机局域网 IP 地址')
    .option('--port <port>', '监听端口（默认与本机 Pier 端口一致，无冲突）', countOption(65535))
    .option('--no-start', '不自动启动本机后台 Pier 守护进程')
    .option('--no-pair-code', '不自动签发一次性短配对码')
    .option('--json', '始终以结构化 JSON 输出')
    .action(
      async (opts: {
        host?: string;
        port?: number;
        start?: boolean;
        pairCode?: boolean;
        json?: boolean;
      }) => {
        const daemon =
          opts.start !== false
            ? await (
                await import('./daemon-control.ts')
              ).ensureBackgroundDaemon(process.argv[1], daemonOptions)
            : undefined;
        const local = client();
        const exposed = await local.enableLanExposure({
          ...(opts.host && { host: opts.host }),
          ...(opts.port !== undefined && { port: opts.port }),
        });
        let pair:
          | Awaited<ReturnType<ReturnType<typeof client>['createDevicePairCode']>>
          | undefined;
        if (opts.pairCode !== false && exposed.origin) {
          const workspace = await local.devices();
          if (workspace.role === 'hub') {
            pair = await local.createDevicePairCode({ origin: exposed.origin });
          }
        }
        const payload = {
          ...exposed,
          ...(daemon && { daemon: { running: true, ...daemon } }),
          ...(pair && {
            pairCode: pair.code,
            expiresIn: pair.expiresIn,
            ...(pair.pin && { pin: pair.pin }),
            ...(pair.command && { connectCommand: pair.command }),
          }),
        };
        if (!isHumanTty(opts.json)) {
          output(payload);
          return;
        }
        console.log(`局域网 HTTPS 入口已开启：${exposed.origin ?? ''}`);
        if (exposed.pin) {
          console.log(`证书指纹（SPKI SHA-256）：${exposed.pin}`);
        }
        if (exposed.caAvailable && exposed.caFingerprint) {
          console.log(`本地 Root CA 指纹（SHA-256）：${exposed.caFingerprint}`);
          console.log(
            '浏览器信任与 PWA 安装：可在工作区「设备」或「设置 → 安装应用与证书」下载根证书，或执行 `pier expose lan ca --out ./ai-pier-root-ca.crt`。',
          );
        }
        if (pair?.command) {
          const minutes = Math.max(1, Math.round(pair.expiresIn / 60));
          console.log(`\n一次性设备接入命令（${minutes} 分钟内有效）：\n`);
          console.log(`  ${pair.command}`);
        }
      },
    );

  lanCommand
    .command('status')
    .description('查看内置局域网 HTTPS 暴露状态')
    .option('--json', '始终以结构化 JSON 输出')
    .action(async (_opts, command: Command) => {
      const opts = command.optsWithGlobals();
      const status = await client().lanExposure();
      if (!isHumanTty(opts.json)) {
        output(status);
        return;
      }
      if (status.active && status.origin) {
        console.log(`局域网 HTTPS 已开启：${status.origin}`);
        if (status.pin) console.log(`证书指纹：${status.pin}`);
        if (status.caAvailable && status.caFingerprint) {
          console.log(`本地 Root CA 指纹：${status.caFingerprint}`);
        }
      } else {
        console.log('局域网 HTTPS 未开启。');
        if (status.detectedLanIp) console.log(`探测到局域网 IP：${status.detectedLanIp}`);
        if (status.error) console.log(`最近错误：${status.error}`);
      }
    });

  lanCommand
    .command('ca')
    .description('查看或导出托管的本地局域网 Root CA 公钥证书（用于浏览器信任与 PWA 安装）')
    .option('--out <file>', '将根证书 PEM 保存到指定文件路径')
    .option('--pem', '直接向标准输出打印根证书 PEM 内容')
    .option('--json', '始终以结构化 JSON 输出')
    .action(async (_opts, command: Command) => {
      const opts = command.optsWithGlobals();
      const local = client();
      const [ca, status] = await Promise.all([
        local.downloadLanCaCertificate(),
        local.lanExposure().catch(() => undefined),
      ]);
      const subject = status?.caSubject;
      if (opts.out) {
        const savedTo = resolve(opts.out);
        await mkdir(dirname(savedTo), { recursive: true });
        await writeFile(savedTo, ca.pem, { encoding: 'utf8', mode: 0o644 });
        const result = {
          savedTo,
          filename: ca.filename,
          ...(subject && { subject }),
          ...(ca.fingerprint && { fingerprint: ca.fingerprint }),
          ...(ca.expiresAt && { expiresAt: ca.expiresAt }),
        };
        if (!isHumanTty(opts.json)) {
          output(result);
          return;
        }
        console.log(`已保存本地根证书至：${savedTo}`);
        if (subject) console.log(`证书名称：${subject}`);
        if (ca.fingerprint) console.log(`SHA-256 指纹：${ca.fingerprint}`);
        console.log(
          `\nmacOS 一键信任：\n  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${savedTo}`,
        );
        return;
      }
      if (opts.pem) {
        process.stdout.write(ca.pem);
        return;
      }
      const payload = {
        filename: ca.filename,
        ...(subject && { subject }),
        ...(ca.fingerprint && { fingerprint: ca.fingerprint }),
        ...(ca.expiresAt && { expiresAt: ca.expiresAt }),
        pem: ca.pem,
      };
      if (!isHumanTty(opts.json)) {
        output(payload);
        return;
      }
      if (subject) console.log(`本地根证书：${subject}`);
      if (ca.fingerprint) console.log(`SHA-256 指纹：${ca.fingerprint}`);
      if (ca.expiresAt) console.log(`有效期至：${ca.expiresAt}`);
      console.log('\n导出根证书文件：\n  pier expose lan ca --out ./ai-pier-root-ca.crt');
    });

  lanCommand
    .command('off')
    .description('关闭内置局域网 HTTPS 暴露并持久化禁用状态')
    .option('--json', '始终以结构化 JSON 输出')
    .action(async (_opts, command: Command) => {
      const opts = command.optsWithGlobals();
      const status = await client().disableLanExposure();
      if (!isHumanTty(opts.json)) {
        output(status);
        return;
      }
      console.log('已关闭局域网 HTTPS 入口。');
    });

  exposeCommand
    .command('tailscale')
    .description('通过 Tailscale Serve 将本机 Pier 暴露为私有 HTTPS 入口（零服务器、免自签证书）')
    .option(
      '--https-port <port>',
      'Tailscale HTTPS 监听端口（默认 443，如 8443）',
      countOption(65535),
    )
    .option('--force', '若目标 HTTPS 端口已指向其他本地服务，允许覆盖')
    .option('--no-start', '不自动启动本机后台 Pier 守护进程')
    .option('--no-pair-code', '不自动签发一次性短配对码')
    .action(
      async (opts: {
        httpsPort?: number;
        force?: boolean;
        start?: boolean;
        pairCode?: boolean;
      }) => {
        const [{ ensureBackgroundDaemon }, { enableTailscaleServe }] = await Promise.all([
          import('./daemon-control.ts'),
          import('./tailscale.ts'),
        ]);
        const daemon =
          opts.start !== false
            ? await ensureBackgroundDaemon(process.argv[1], daemonOptions)
            : undefined;
        const exposed = await enableTailscaleServe(config.port, {
          httpsPort: opts.httpsPort,
          force: opts.force,
        });
        let pair:
          | Awaited<ReturnType<ReturnType<typeof client>['createDevicePairCode']>>
          | undefined;
        if (opts.pairCode !== false && (await isLocalDaemonReachable(config.port))) {
          const local = client();
          const workspace = await local.devices();
          if (workspace.role === 'hub') {
            pair = await local.createDevicePairCode({ origin: exposed.origin });
          }
        }
        output({
          ...exposed,
          ...(daemon && { daemon: { running: true, ...daemon } }),
          ...(pair && {
            pairCode: pair.code,
            expiresIn: pair.expiresIn,
            connectCommand: pair.command,
          }),
        });
      },
    );

  exposeCommand
    .command('status')
    .description('查看本机 Tailscale 与远程 HTTPS 暴露状态')
    .action(async () => {
      const { inspectTailscale } = await import('./tailscale.ts');
      output(await inspectTailscale(config.port));
    });

  exposeCommand
    .command('off')
    .description('关闭本机 Pier 对应的 Tailscale Serve HTTPS 暴露')
    .option(
      '--https-port <port>',
      '指定要关闭的 HTTPS 端口（省略时自动匹配当前 Pier 端口）',
      countOption(65535),
    )
    .action(async (opts: { httpsPort?: number }) => {
      const { disableTailscaleServe } = await import('./tailscale.ts');
      output(await disableTailscaleServe(config.port, { httpsPort: opts.httpsPort }));
    });
}
