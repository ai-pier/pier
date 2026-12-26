# 零服务器多设备集中方案（Tailscale Serve）

[English](./zero-server-tailscale.en.md) · **简体中文** · [多设备配对指南](./multi-device.md) · [工作台与 `@session`](./workspace.md) · [零入侵原理](./zero-intrusion.md)

**不用买云主机、不用域名、不用配 Nginx 或自签名证书**——用 **Tailscale Serve** 一条命令把常开个人设备（Mac Mini / 笔记本 / NAS / 开发机）变成私有受信任 HTTPS 汇总中心，电脑与手机随时免端口转发直连。

| 对比维度                   | 传统自建云主机方案                     | Tailscale Serve 零服务器方案                                      |
| -------------------------- | -------------------------------------- | ----------------------------------------------------------------- |
| **公网 IP / 域名 / Nginx** | 需租服务器、配域名与 WSS/SSE 反代      | **零服务器、零反代配置**，自动分配 `*.ts.net` 私有域名            |
| **HTTPS 证书与手机信任**   | 需申请续签证书或手机手工装 CA 描述文件 | 自动签发 Let's Encrypt 正式证书，手机浏览器零证书告警             |
| **数据链路与隐私**         | 流量经由公网入口                       | WireGuard 点对点加密直连（受限网络走端到端加密 DERP），不暴露公网 |

![多设备全会话网状协作 Mesh 实景](./images/showcase-mesh.png)

_图 1：通过 Tailscale 私有 HTTPS 连通家中 Mac、开发机与手机后，所有设备的原生会话在一屏内实时互通。_

---

## 1. 最省心：直接发给中心机 Agent 一键开启

把下面这段话发给常开中心机上的 **Claude Code / Codex / Antigravity**：

```text
请帮我在这台机器上开启 AI Pier 的 Tailscale 零服务器模式：
1. 先检查本机是否已安装并登录 Tailscale（`tailscale status`），如未安装 Pier 则先运行 `npx -y @ai-pier/setup --json`；
2. 运行 `pier expose tailscale` 获取私有 HTTPS 入口和短配对码，并运行 `pier open --tailscale --print` 获取手机/浏览器一次性登录链接；
3. 把第二台机器可直接复制的 1 行入网命令（`npx -y @ai-pier/setup --hub <origin> --pair <pairCode>`）和手机登录链接一起发给我。
```

---

## 2. 三步手动部署

**一次性前置**：在中心机、其他设备与手机安装登录同一 [Tailscale](https://tailscale.com/download) 账号，并在 Tailscale Admin Console → **DNS** 开启 **MagicDNS** 与 **Enable HTTPS**。

1. **中心机一键暴露私有 HTTPS**（443 被占用时加 `--https-port 8443`）：
   ```sh
   pier expose tailscale
   ```
   自动确保守护进程在线、映射 `https://<host>.<tailnet>.ts.net` → `127.0.0.1:4477`（原生支持 WSS 与 SSE），并输出 10 分钟有效的 `pairCode` 与 `connectCommand`。之后运行 `pier pair-code` 无需手填 `--origin`，Web「设备」弹窗也会自动预填该地址。
2. **第二台电脑或开发机 1 行入网**：
   ```sh
   # 新机器零前置 1 行装好并入网（兼容 Node 18+）
   npx -y @ai-pier/setup --hub https://mac-mini.tail12345.ts.net --pair <CODE>
   # 已装 CLI 时直接连
   pier connect --hub https://mac-mini.tail12345.ts.net --pair <CODE>
   ```
3. **手机或另一台电脑浏览器直开**：
   ```sh
   pier open --tailscale --print   # 10 分钟一次性登录链接；或直接打开 https://<host>.ts.net 用 pier password 登录
   ```

---

## 3. 工作原理、运维命令与排障

- **为什么切网络不掉线**：WireGuard Overlay + MagicDNS 赋予固定私有域名，切家庭 Wi-Fi / 热点后地址不变，Pier 节点按事件游标自动续连；优先 UDP 打洞直连，受限防火墙无缝回退端到端加密 DERP；`*.ts.net` 仅对同账号设备可见，无需 `PIER_PUBLIC_CERT` 或 `--pin`。
- **常用运维命令**：
  ```sh
  pier expose status   # 查看 Tailscale 登录、HTTPS 证书与暴露规则
  pier status          # 查看守护进程、设备连接与自动探测到的 tailscaleOrigin
  pier expose off      # 仅关闭 Pier 对应端口映射，不影响其他 serve 规则
  ```
- **常见排障**：
  - **中心机休眠**：中心机合盖休眠会暂停汇总（唤醒后节点自动续连）；macOS 可关闭接电休眠或用 `caffeinate -s`。
  - **存在全局 HTTP 代理**：将 `.ts.net` 加入 `NO_PROXY="localhost,127.0.0.1,.ts.net"` 避免私有流量误走代理。
  - **企业受管网络**：无法装个人 Tailscale 时，改用标准内网 HTTPS 反代（[多设备配对指南](./multi-device.md)）或 [嵌入式 Hub](../packages/hub/README.md)。
