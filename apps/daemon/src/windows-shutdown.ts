import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { z } from 'zod';

export const windowsDaemon = z.object({
  pid: z.number().int().min(2).max(0x7fffffff),
  shutdownKey: z.uuid(),
});

// A PID can be reused. Only the server which issued the private key at readiness
// may accept shutdown, even when a completely new CLI reads the PID file.
function pipeName(key: string) {
  const id = createHash('sha256').update(key).digest('hex');
  return `\\\\.\\pipe\\ai-pier-${id}`;
}

export async function listenForWindowsShutdown(shutdown: () => void) {
  const shutdownKey = randomUUID();
  const server = createServer((socket) => {
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('error', (error) => console.error('Pier shutdown pipe:', error.message));
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (part: string) => {
      received += part;
      if (!shutdownKey.startsWith(received)) return socket.destroy();
      if (received === shutdownKey) {
        socket.end('ok');
        shutdown();
      }
    });
  });
  server.listen(pipeName(shutdownKey));
  await once(server, 'listening');
  server.unref();
  return { shutdownKey, close: () => server.close() };
}

export async function requestWindowsShutdown(key: string) {
  const socket = createConnection(pipeName(key));
  socket.setTimeout(2000, () => socket.destroy(new Error('Pier shutdown pipe timed out')));
  try {
    socket.write(key);
    let response = '';
    socket.setEncoding('utf8');
    for await (const part of socket) {
      response += part;
      if (response === 'ok' || !'ok'.startsWith(response)) break;
    }
    if (response !== 'ok') throw new Error('未收到 Pier 后台进程停止确认。');
  } finally {
    socket.destroy();
  }
}
