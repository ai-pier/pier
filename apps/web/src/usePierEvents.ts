import { useEffect, useState } from 'react';
import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { maintenanceExpiry, duringMaintenance, type DeviceMaintenance } from '@ai-pier/core';

export function usePierEvents(lifecycle: Pick<ReturnType<typeof createPierLifecycle>, 'watch'>) {
  const [disconnected, setDisconnected] = useState(false);
  const [maintenance, setMaintenance] = useState<DeviceMaintenance>();
  useEffect(
    () =>
      lifecycle.watch({
        onMaintenance: setMaintenance,
        onConnection: ({ state }) => {
          setDisconnected(state === 'reconnecting' || state === 'closed');
          if (state === 'connected') setMaintenance(undefined);
        },
      }),
    [lifecycle],
  );
  useEffect(() => {
    if (!maintenance) return;
    const timer = setTimeout(
      () => setMaintenance(undefined),
      duringMaintenance(maintenance)
        ? Math.max(0, maintenanceExpiry(maintenance) - Date.now())
        : 15000,
    );
    return () => clearTimeout(timer);
  }, [maintenance]);
  return { disconnected, maintenance };
}
