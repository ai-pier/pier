import { DeviceBadge as Badge } from '@ai-pier/react/workbench';
import { useLocale } from './i18n.tsx';
export { centerDeviceName, centerDeviceLabel } from '@ai-pier/react/workbench';
export function DeviceBadge(props: Omit<Parameters<typeof Badge>[0], 'locale'>) {
  return <Badge {...props} locale={useLocale().locale} />;
}
