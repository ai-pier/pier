import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto';
import { Agent, request as httpsRequest } from 'node:https';
import { connect, type ConnectionOptions } from 'node:tls';
import type { Duplex } from 'node:stream';
import { PierError } from '@ai-pier/core';
import { hubUrl } from './device-wire.ts';

export function certificatePin(pem: string | Buffer) {
  const key = new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(key).digest('base64url');
}
/** The socket is given to HTTP only after its peer's public key matches the paired key. */
export function pinnedAgent(pin: string) {
  const expected = Buffer.from(pin, 'base64url');
  if (expected.length !== 32) throw new PierError('invalid_pin', '工作区证书指纹无效。', 400);
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = ((
    options: ConnectionOptions,
    callback: (error: Error | null, socket?: Duplex) => void,
  ) => {
    const socket = connect({ ...options, rejectUnauthorized: false });
    let done = false;
    const finish = (error: Error | null) => {
      if (done) return;
      done = true;
      if (error) {
        socket.destroy();
        callback(error);
      } else callback(null, socket);
    };
    socket.once('error', finish);
    socket.once('secureConnect', () => {
      try {
        const raw = socket.getPeerCertificate().raw;
        if (!raw) {
          throw Object.assign(new Error('Missing peer certificate'), {
            code: 'hub_missing_cert',
          });
        }
        const actual = Buffer.from(certificatePin(raw), 'base64url');
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          throw Object.assign(new Error('Hub certificate pin mismatch'), {
            code: 'hub_pin_mismatch',
          });
        }
        finish(null);
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Invalid hub certificate'));
      }
    });
    return undefined;
  }) as typeof agent.createConnection;
  return agent;
}
export async function hubPost(
  origin: string,
  path: string,
  body: unknown,
  options: { pin?: string; headers?: Record<string, string> } = {},
) {
  const target = hubUrl(origin, path).href;
  const headers = { 'content-type': 'application/json', ...options.headers };
  if (!options.pin)
    return fetch(target, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
  const agent = pinnedAgent(options.pin);
  try {
    return await new Promise<Response>((resolve, reject) => {
      const req = httpsRequest(
        target,
        { method: 'POST', agent, headers, timeout: 10000 },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 16384) {
              req.destroy(new Error('Hub response too large'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', reject);
          res.on('end', () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 502,
                headers: { 'content-type': 'application/json' },
              }),
            ),
          );
        },
      );
      req.on('timeout', () => req.destroy(new Error('Hub request timed out')));
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  } finally {
    agent.destroy();
  }
}
export async function pairRequest(origin: string, body: unknown, pin?: string) {
  return hubPost(origin, '/api/device-pair', body, { ...(pin && { pin }) });
}
