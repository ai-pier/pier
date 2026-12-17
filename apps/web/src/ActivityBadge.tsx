import { ActivityBadge as Badge } from '@ai-pier/react/workbench';
import { useLocale } from './i18n.tsx';
export { activityNames, activityNamesEn, activityLabel } from '@ai-pier/react/workbench';
export function ActivityBadge(props: Omit<Parameters<typeof Badge>[0], 'locale'>) {
  return <Badge {...props} locale={useLocale().locale} />;
}
