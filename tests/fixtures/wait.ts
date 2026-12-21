import { setTimeout as delay } from 'node:timers/promises';

export async function until(check: () => boolean, label: string) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (check()) return;
    await delay(50);
  }
  throw new Error('Timeout: ' + label);
}
