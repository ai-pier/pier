import { useEffect, useState } from 'react';
import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';

export function usePierEvents(lifecycle: Pick<ReturnType<typeof createPierLifecycle>, 'watch'>) {
  const [disconnected, setDisconnected] = useState(false);
  useEffect(
    () =>
      lifecycle.watch({
        onConnection: ({ state }) =>
          setDisconnected(state === 'reconnecting' || state === 'closed'),
      }),
    [lifecycle],
  );
  return disconnected;
}
