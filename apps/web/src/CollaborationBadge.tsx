import { CollaborationBadge as Badge } from '@ai-pier/react/workbench';
import { useLocale } from './i18n.tsx';

export function CollaborationBadge(props: Omit<Parameters<typeof Badge>[0], 'locale'>) {
  return <Badge {...props} locale={useLocale().locale} />;
}
