/** A time-limited maintenance notice. Reachability remains a separate fact. */
export interface DeviceMaintenance {
  state: 'upgrading' | 'restarting' | 'rolled_back' | 'failed';
  fromVersion: string;
  targetVersion: string;
  expectedReturnSec: number;
  at: string;
  message?: string;
}

export function duringMaintenance(notice?: DeviceMaintenance) {
  return notice?.state === 'upgrading' || notice?.state === 'restarting';
}

export function maintenanceExpiry(notice: DeviceMaintenance) {
  return (
    Date.parse(notice.at) + (duringMaintenance(notice) ? notice.expectedReturnSec : 86400) * 1000
  );
}

export function maintenanceLabel(notice?: DeviceMaintenance, english = false) {
  if (!notice) return '';
  const version = (v: string) => (/^\d/.test(v) ? 'v' + v : v);
  const versions = version(notice.fromVersion) + ' → ' + version(notice.targetVersion);
  switch (notice.state) {
    case 'upgrading':
      return english ? 'Upgrading (' + versions + ')' : '升级中（' + versions + '）';
    case 'restarting':
      return english ? 'Restarting' : '重启中';
    case 'rolled_back':
      return english
        ? 'Upgrade failed, restored ' + version(notice.fromVersion)
        : '升级失败，已自动回退唤醒 ' + version(notice.fromVersion);
    case 'failed':
      return english ? 'Upgrade failed' : '升级失败';
  }
}
