# 零服务器多设备集中方案（Tailscale Serve）

[English](./zero-server-tailscale.en.md) · **简体中文** · [多设备配对指南](./multi-device.md) · [返回首页](../README.zh-CN.md)

个人用户不想买云服务器、没有公网 IP、也不想配置 Nginx 和自签名证书时，推荐直接用 **Tailscale Serve** 把手头最常在线的一台个人设备（如家里的 Mac Mini、常开笔记本、NAS 或开发机）升级为私有加密的 Pier 汇总中心，手机与另一台电脑浏览器随时直连、无需端口转发。

## 最省心：直接发给 Agent 帮我开启 Tailscale 零服务器

把下面这段话直接发给常开中心机上的 **Claude Code / Codex / Antigravity**：

```text
请帮我在这台机器上开启 AI Pier 的 Tailscale 零服务器模式：
1. 先检查本机是否已安装并登录 Tailscale（`tailscale status`），如未安装 Pier 则先运行 `npx -y @ai-pier/setup --json`；
2. 运行 `pier expose tailscale` 获取私有 HTTPS 入口和短配对码，并运行 `pier open --tailscale --print` 获取手机/浏览器一次性登录链接；
3. 把第二台机器可直接复制的 1 行入网命令（`npx -y @ai-pier/setup --hub <origin> --pair <pairCode>`）和手机登录链接一起发给我。
```

---

## 三步完成零服务器部署

### 前置条件（一次性）

1. 在中心机器、其他待接入设备与手机上安装并登录同一个 [Tailscale](https://tailscale.com/download) 账号。
2. 打开 Tailscale Admin Console → **DNS**，启用 **MagicDNS** 与 **Enable HTTPS**。

### 第 1 步：在常开机器（中心）一键暴露私有 HTTPS

```sh
# 自动确保后台 Pier 守护进程运行、开启 Tailscale HTTPS 映射并签发一次性接入码
pier expose tailscale
```

命令会返回类似如下 JSON（含私有 HTTPS 地址与可直接复制的接入命令）：

```json
{
  "origin": "https://mac-mini.tail12345.ts.net",
  "httpsPort": 443,
  "target": "http://127.0.0.1:4477",
  "alreadyExposed": false,
  "pairCode": "...",
  "expiresIn": 600,
  "connectCommand": "pier connect --hub https://mac-mini.tail12345.ts.net --pair ..."
}
```

> 若 443 端口已被本机其他服务占用，可指定其他端口：`pier expose tailscale --https-port 8443`。

### 第 2 步：在其他电脑或开发机 1 行接入

**新机器（零前置安装）**直接用 `@ai-pier/setup` 一步装好 Node 24、运行时、插件并后台入网；**已装好 `@ai-pier/cli` 的机器**直接粘贴第 1 步输出的 `connectCommand`：

```sh
# 推荐：新机器零前置 1 行装好并入网（兼容 Node 18+）
npx -y @ai-pier/setup --hub https://mac-mini.tail12345.ts.net --pair <CODE>

# 已安装 Pier CLI 的机器直接接入
pier connect --hub https://mac-mini.tail12345.ts.net --pair <CODE>
```

之后随时在中心重新生成配对码时，**无需再手填 `--origin`**，Pier 会自动探测本机已开启的 Tailscale HTTPS 入口：

```sh
pier pair-code
```

在 Web 界面的「设备与工作区」弹窗中，工作区地址也会自动预填为探测到的 Tailscale HTTPS 地址。

### 第 3 步：在手机或另一台电脑浏览器打开工作区

```sh
# 生成 10 分钟有效的一次性免密登录链接（发到手机或直接扫码打开，无需端口转发）
pier open --tailscale --print
```

或者直接在已开启 Tailscale 的手机浏览器访问 `https://mac-mini.tail12345.ts.net`，使用 `pier password` 输出的工作区密码登录即可。

---

## 为什么无服务器也能实现稳定访问？

Tailscale 通过四个机制让普通个人设备无需公网 IP 也能长期稳定互联：

1. **固定私有身份（WireGuard Overlay + MagicDNS）**：每台设备获得终身固定的私有 IP（`100.x.y.z`）与域名（`<机器名>.<tailnet>.ts.net`）。无论笔记本切换到家庭 Wi-Fi、公司网络还是手机热点，中心地址永不变化，Pier 节点会自动按游标断线重连。
2. **控制面与数据面分离（免费 NAT 打洞直连）**：Tailscale 协调节点只负责交换公钥与出口信息，两台设备拿到后直接做 UDP NAT 打洞建立点对点 WireGuard 加密隧道，业务对话数据不经过第三方云主机。
3. **打洞失败自动加密中继（DERP）**：遇到对称型 NAT 或严格防火墙时，无缝回退到全球 DERP 中继；流量在离开设备前已完成 WireGuard 端到端加密，中继节点无法看到任何明文。
4. **原生私有受信任 HTTPS（`tailscale serve` + Let's Encrypt）**：Tailscale 为 `*.ts.net` 自动签发 Let's Encrypt 正式证书，`tailscale serve` 在本机反向代理到 `127.0.0.1:4477`（原生支持 WSS 与 SSE），**仅对同一 Tailscale 账号内的设备可见**，不暴露在公网上，浏览器与移动端零证书告警，也无需手动配置 `PIER_PUBLIC_CERT` 或 `--pin`。

---

## 常用运维命令

```sh
# 查看本机 Tailscale 与暴露状态
pier expose status

# 查看 Pier 守护进程、设备连接与自动探测到的 tailscaleOrigin
pier status

# 仅关闭 Pier 对应的 Tailscale HTTPS 映射（不影响其他 tailscale serve 规则）
pier expose off
```

---

## 注意事项与排障

- **中心设备保持在线**：该方案本质是拿你最常在线的个人设备充当私有 Hub。如果中心机器合盖休眠，汇总入口会暂时不可用；唤醒后节点会自动恢复连接并续传事件游标。macOS 可在「系统设置 → 电池/节能」防止接电时自动休眠，或使用 `caffeinate -s`。
- **存在全局 HTTP 代理的环境**：如果某台节点机器配置了全局 `https_proxy`，建议把 `.ts.net` 加入 `NO_PROXY`（如 `export NO_PROXY="localhost,127.0.0.1,.ts.net"`），避免私有 Tailnet 流量误走代理。
- **企业受管网络**：部分公司开发机不允许安装个人 Tailscale，此时可改用标准内网 HTTPS 反向代理，或参考[平台嵌入式 Hub 与 Webhook 托管模式](../packages/hub/README.md)。
