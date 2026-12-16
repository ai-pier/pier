export type ScreenErrorKind =
  | 'too_many_security_failures'
  | 'auth_failed'
  | 'connection_refused'
  | 'connection_timeout'
  | 'unsupported_security'
  | 'unsupported_protocol'
  | 'tunnel_closed'
  | 'generic';

export interface ScreenErrorPresentation {
  kind: ScreenErrorKind;
  /** When true, the UI must NEVER auto-retry without an explicit user click. */
  noAutoRetry: boolean;
  title: string;
  summary: string;
  recovery: string;
  rawDetail: string;
}

export function classifyScreenError(rawError: string): ScreenErrorKind {
  const normalized = rawError.trim().toLowerCase();
  if (!normalized) return 'generic';

  if (
    /too many security failures|too many auth|too many failed|blacklist|blacklisted|temporarily blocked/.test(
      normalized,
    )
  ) {
    return 'too_many_security_failures';
  }

  if (
    /authentication failed|invalid vnc password|auth.*fail|security.*fail|security handshake rejected|access denied/.test(
      normalized,
    )
  ) {
    return 'auth_failed';
  }

  if (/econnrefused|connection refused|vnc_connect_failed.*econnrefused/.test(normalized)) {
    return 'connection_refused';
  }

  if (/timeout|etimedout|vnc_connect_timeout/.test(normalized)) {
    return 'connection_timeout';
  }

  if (/unsupported.*security|no supported security types/.test(normalized)) {
    return 'unsupported_security';
  }

  if (/invalid rfb|unsupported rfb|excessive rfb/.test(normalized)) {
    return 'unsupported_protocol';
  }

  if (
    /websocket transport error|vnc server closed|vnc tcp closed|closed connection|readonly_protocol_violation|code 1006|code 4003|code 4004|code 4008/.test(
      normalized,
    )
  ) {
    return 'tunnel_closed';
  }

  return 'generic';
}

export function isNoAutoRetryScreenError(rawError: string | null | undefined): boolean {
  if (!rawError) return false;
  const kind = classifyScreenError(rawError);
  return (
    kind === 'too_many_security_failures' ||
    kind === 'auth_failed' ||
    kind === 'unsupported_security' ||
    kind === 'unsupported_protocol'
  );
}

export function describeScreenError(rawError: string, isEn: boolean): ScreenErrorPresentation {
  const rawDetail = rawError.trim();
  const kind = classifyScreenError(rawDetail);

  switch (kind) {
    case 'too_many_security_failures':
      return {
        kind,
        noAutoRetry: true,
        title: isEn ? 'VNC server temporarily locked connections' : 'VNC 服务端已临时锁定连接',
        summary: isEn
          ? 'The VNC server blocked new attempts after repeated authentication or handshake failures. Auto-retry is paused so the cooldown is not extended.'
          : '服务端因短时间内认证或握手失败次数过多触发了保护锁定，已停止自动重试以避免延长冷却时间。',
        recovery: isEn
          ? 'Wait 10–60 seconds for the server lockout to clear before clicking Reconnect, or restart the VNC server on the target device.'
          : '请等待 10–60 秒待服务端自动解除锁定后再手动点击「重新连接」，或在目标设备上重启 VNC 服务。',
        rawDetail,
      };

    case 'auth_failed':
      return {
        kind,
        noAutoRetry: true,
        title: isEn ? 'VNC authentication failed' : 'VNC 密码认证未通过',
        summary: isEn
          ? 'The VNC server rejected the submitted credentials. Auto-retry is disabled to prevent triggering a security lockout.'
          : 'VNC 服务端拒绝了本次认证凭证，已停止自动重试以防触发防暴力破解锁定。',
        recovery: isEn
          ? 'Check the VNC password configured on the target device (for example via vncpasswd), then click Reconnect to enter it again.'
          : '请确认目标设备的 VNC 密码（如 vncpasswd 配置）后，手动点击「重新连接」重新输入。',
        rawDetail,
      };

    case 'connection_refused':
      return {
        kind,
        noAutoRetry: false,
        title: isEn ? 'Unable to reach VNC port' : '无法连接到目标 VNC 端口',
        summary: isEn
          ? 'The loopback TCP port refused the connection. The VNC server may have stopped or is listening on a different display port.'
          : '目标环回端口拒绝了 TCP 连接，对应的 VNC 服务可能尚未启动、已退出或监听在其他端口。',
        recovery: isEn
          ? 'Ensure the VNC server is running on 127.0.0.1 or ::1 on the target device, then click Rescan to refresh available endpoints.'
          : '请确认目标设备上的 VNC 服务已监听 127.0.0.1 或 ::1，然后点击「重扫」刷新端点列表。',
        rawDetail,
      };

    case 'connection_timeout':
      return {
        kind,
        noAutoRetry: false,
        title: isEn ? 'VNC connection timed out' : '连接目标 VNC 服务超时',
        summary: isEn
          ? 'The target loopback VNC endpoint did not respond before the connection timeout elapsed.'
          : '在规定时间内未收到目标环回 VNC 端点的响应。',
        recovery: isEn
          ? 'Verify that the target device is responsive and the VNC process is healthy, then click Reconnect or Rescan.'
          : '请检查目标设备状态与 VNC 进程是否正常，随后点击「重新连接」或「重扫」。',
        rawDetail,
      };

    case 'unsupported_security':
      return {
        kind,
        noAutoRetry: true,
        title: isEn ? 'Incompatible VNC security type' : 'VNC 安全认证方式暂不兼容',
        summary: isEn
          ? 'This endpoint requires an RFB security type not supported by the browser viewer (supported: None and standard VNC Password).'
          : '目标 VNC 服务要求的安全认证方式当前浏览器暂不支持（当前支持 None 与标准 VNC 密码认证）。',
        recovery: isEn
          ? 'Configure the loopback-only VNC server to allow VncAuth or None; traffic is already encrypted inside the Pier WSS tunnel.'
          : '建议在目标设备为仅监听 127.0.0.1 的 VNC 开启 VncAuth 或 None（链路由 Pier WSS 隧道加密保护）。',
        rawDetail,
      };

    case 'unsupported_protocol':
      return {
        kind,
        noAutoRetry: true,
        title: isEn ? 'RFB protocol handshake failed' : 'RFB 协议握手异常',
        summary: isEn
          ? 'The endpoint returned data that could not be parsed as a compatible RFB 3.3 / 3.7 / 3.8 stream.'
          : '目标端口返回的字节流不符合兼容的 RFB 3.3 / 3.7 / 3.8 协议规范，可能并非 VNC 服务或使用了未支持的编码。',
        recovery: isEn
          ? 'Confirm that this port belongs to a VNC display and click Rescan to inspect its RFB banner.'
          : '请确认该端口对应真实 VNC 显示服务，并点击「重扫」重新核验协议版本。',
        rawDetail,
      };

    case 'tunnel_closed':
      return {
        kind,
        noAutoRetry: false,
        title: isEn ? 'Remote screen connection closed' : '远程屏幕隧道已中断',
        summary: isEn
          ? 'The tunnel connection to the VNC server closed unexpectedly before completion.'
          : '与目标 VNC 服务的隧道连接异常断开。',
        recovery: isEn
          ? 'Check that the target device is online and the VNC server is running, then click Reconnect.'
          : '请确认目标设备在线且 VNC 服务正常运行，随后点击「重新连接」。',
        rawDetail,
      };

    default:
      return {
        kind: 'generic',
        noAutoRetry: false,
        title: isEn ? 'Remote screen connection error' : '远程屏幕连接异常',
        summary: isEn
          ? 'An error occurred while connecting to the selected VNC endpoint.'
          : '连接当前 VNC 端点时发生错误。',
        recovery: isEn
          ? 'Review the protocol detail below, verify the VNC server state, and click Reconnect or Rescan.'
          : '请参考下方原始详情排查服务端状态，然后点击「重新连接」或「重扫」。',
        rawDetail,
      };
  }
}
