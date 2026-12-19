import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';

/** Device lists shown by the new-session form and the Devices dialog. */
export function invalidateDeviceQueries(cache: QueryClient): void {
  void cache.invalidateQueries({ queryKey: ['new-session-devices'] });
  void cache.invalidateQueries({ queryKey: ['devices'] });
}

/** Re-read device lists whenever the published catalog revision advances. */
export function useCatalogRevisionDeviceRefresh(
  cache: QueryClient,
  catalogRevision: number | undefined,
): void {
  const previousRevision = useRef(catalogRevision);
  useEffect(() => {
    if (catalogRevision === undefined || previousRevision.current === catalogRevision) return;
    previousRevision.current = catalogRevision;
    invalidateDeviceQueries(cache);
  }, [cache, catalogRevision]);
}
