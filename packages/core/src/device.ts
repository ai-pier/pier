export type SuggestedOriginSource = 'configured' | 'lan-https' | 'forwarded' | 'tailscale';

export interface LanExposureStatus {
  enabled: boolean;
  active: boolean;
  origin?: string;
  bindHost?: string;
  port?: number;
  pin?: string;
  detectedLanIp?: string;
  error?: string;
}

export interface EnableLanExposureInput {
  host?: string;
  port?: number;
}

export interface DeviceEnrollInput {
  origin: string;
  authToken: string;
  pin?: string;
  name?: string;
}

export interface DeviceEnrollResult {
  hubId: string;
  origin: string;
  ownerId?: string;
}

export interface DevicePairCodeResult {
  code: string;
  hubId: string;
  expiresIn: number;
  origin?: string;
  originSource?: SuggestedOriginSource;
  pin?: string;
  command?: string;
  warning?: 'loopback_origin';
}

export interface DevicePairRedeemInput {
  origin: string;
  code: string;
  pin?: string;
  name?: string;
}
