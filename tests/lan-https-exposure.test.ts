import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  X509Certificate,
} from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createConnection, createServer as createNetServer } from 'node:net';
import os, { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { pairWithCode } from '../apps/daemon/src/device-pairing.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { certificatePin, pinnedAgent } from '../apps/daemon/src/device-tls.ts';
import { hubOrigin } from '../apps/daemon/src/device-wire.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import {
  createHubOriginResolver,
  createHubPublicPinResolver,
  isLoopbackOriginUrl,
  resolveForwardedHttpsOrigin,
} from '../apps/daemon/src/hub-origin-suggest.ts';
import {
  buildLanCaMobileConfig,
  renderLanCaMobileGuideHtml,
} from '../apps/daemon/src/lan-ca-mobile-guide.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  detectLanIpv4,
  ensureLanCa,
  ensureLanCertificate,
  LanTlsManager,
  normalizeLanBindHost,
  readExistingLanCaInfo,
} from '../apps/daemon/src/lan-tls.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

async function selfSignedCertificate(
  host: string,
  days: number,
  key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
) {
  const { X509CertificateGenerator, SubjectAlternativeNameExtension } =
    createRequire(cliEntry)('@peculiar/x509');
  const signingAlgorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const now = Date.now();
  const cert = await X509CertificateGenerator.createSelfSigned({
    name: `CN=${host}`,
    notBefore: new Date(now),
    notAfter: new Date(now + days * 86_400_000),
    signingAlgorithm,
    keys: {
      privateKey: key.toCryptoKey(signingAlgorithm, false, ['sign']),
      publicKey: createPublicKey(key).toCryptoKey(signingAlgorithm, true, ['verify']),
    },
    extensions: [new SubjectAlternativeNameExtension([{ type: 'ip', value: host }])],
  });
  return {
    certPem: cert.toString('pem') as string,
    keyPem: key.export({ type: 'pkcs1', format: 'pem' }).toString(),
  };
}

function makeIfInfo(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal,
    cidr: `${address}/24`,
  };
}

async function freePort(host = '127.0.0.1'): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, host, () => resolve());
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const { port } = addr;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function until(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function pinnedGetText(
  url: string,
  pin: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const agent = pinnedAgent(pin);
  try {
    return await new Promise((resolve, reject) => {
      const req = httpsRequest(url, { method: 'GET', agent, headers, timeout: 8000 }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  } finally {
    agent.destroy();
  }
}

async function pinnedSseFirstEvent(
  url: string,
  pin: string,
  token: string,
): Promise<{ status: number; chunk: string }> {
  const agent = pinnedAgent(pin);
  try {
    return await new Promise((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          method: 'GET',
          agent,
          headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
        },
        (res) => {
          let buf = '';
          const timer = setTimeout(() => {
            req.destroy();
            reject(new Error(`Timed out waiting for SSE frame; received: ${buf}`));
          }, 8000);
          res.setEncoding('utf8');
          res.on('data', (part: string) => {
            buf += part;
            if (buf.includes('event: ready') || buf.includes('\n\n')) {
              clearTimeout(timer);
              const status = res.statusCode ?? 0;
              req.destroy();
              resolve({ status, chunk: buf });
            }
          });
          res.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return;
        reject(err);
      });
      req.end();
    });
  } finally {
    agent.destroy();
  }
}

test('detectLanIpv4 filters loopback/link-local/CGNAT/virtual bridges and prefers RFC1918 physical NICs', () => {
  const picked = detectLanIpv4({
    lo: [makeIfInfo('127.0.0.1', true)],
    docker0: [makeIfInfo('172.17.0.1')],
    'br-abc123': [makeIfInfo('172.18.0.1')],
    veth99: [makeIfInfo('10.200.0.1')],
    virbr0: [makeIfInfo('192.168.122.1')],
    utun3: [makeIfInfo('100.88.1.2')],
    tailscale0: [makeIfInfo('100.100.10.1')],
    eth9: [makeIfInfo('169.254.12.34')],
    pub0: [makeIfInfo('203.0.113.55')],
    en0: [makeIfInfo('192.168.50.12')],
  });
  assert.equal(picked, '192.168.50.12');

  // Prefers RFC1918 10.x / 172.16-31.x over public IPv4
  assert.equal(
    detectLanIpv4({
      eth0: [makeIfInfo('198.51.100.7')],
      ens3: [makeIfInfo('10.42.8.15')],
    }),
    '10.42.8.15',
  );
  assert.equal(
    detectLanIpv4({
      eth0: [makeIfInfo('172.20.1.9')],
    }),
    '172.20.1.9',
  );

  // Only loopback/virtual/CGNAT/public returns undefined (RFC1918-only auto-detect)
  assert.equal(
    detectLanIpv4({
      lo: [makeIfInfo('127.0.0.1', true)],
      docker0: [makeIfInfo('172.17.0.1')],
      tailscale0: [makeIfInfo('100.64.0.5')],
      eth0: [makeIfInfo('169.254.1.1')],
      eth1: [makeIfInfo('203.0.113.55')],
    }),
    undefined,
  );
});

test('normalizeLanBindHost rejects all IPv4/IPv6 unspecified, multicast, broadcast, and IPv4-mapped wildcard forms', () => {
  const disallowed = [
    '0.0.0.0',
    '0.1.2.3',
    '224.0.0.1',
    '239.255.255.250',
    '255.255.255.255',
    '::',
    '::0',
    '0:0:0:0:0:0:0:0',
    '0000:0000:0000:0000:0000:0000:0000:0000',
    '::ffff:0.0.0.0',
    '0:0:0:0:0:ffff:0.0.0.0',
    '0:0:0:0:0:ffff:0:0',
    '0000:0000:0000:0000:0000:ffff:0000:0000',
    '::ffff:224.0.0.1',
    '::ffff:255.255.255.255',
    'ff02::1',
    'ff00::',
    'fe80::1%eth0',
    'not-an-ip',
  ];
  for (const bad of disallowed) {
    assert.throws(
      () => normalizeLanBindHost(bad),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_lan_host',
      `expected normalizeLanBindHost(${JSON.stringify(bad)}) to reject`,
    );
  }
  assert.equal(normalizeLanBindHost('192.168.1.50'), '192.168.1.50');
  assert.equal(normalizeLanBindHost('203.0.113.55'), '203.0.113.55');
  assert.equal(normalizeLanBindHost('[fd00::1]'), 'fd00::1');
  assert.equal(normalizeLanBindHost('::1'), '::1');
});

test('ensureLanCertificate generates persistent Local Root CA + 395-day CA-signed SAN leaf cert with strict X.509 extensions, reuses CA across IP changes, and preserves custom certs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-lan-cert-'));
  const managedDir = join(dir, 'lan-tls');
  const externalDir = join(dir, 'custom-certs');
  await mkdir(managedDir, { mode: 0o755 });
  await chmod(managedDir, 0o755);
  await mkdir(externalDir, { mode: 0o755 });
  await chmod(externalDir, 0o755);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = await ensureLanCertificate(managedDir, '192.168.10.25');
  assert.equal(first.regenerated, true);
  assert.match(first.pin, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(first.ca, 'managed cert must include Local Root CA info');
  assert.match(first.ca.subject, /^AI Pier Local Root CA/);
  assert.match(first.ca.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(first.ca.filename, 'ai-pier-root-ca.crt');

  if (process.platform !== 'win32') {
    const dirStat = await stat(managedDir);
    assert.equal(dirStat.mode & 0o777, 0o700);
    const keyStat = await stat(first.keyPath);
    assert.equal(keyStat.mode & 0o777, 0o600);
    const caKeyStat = await stat(join(managedDir, 'ca.key'));
    assert.equal(caKeyStat.mode & 0o777, 0o600);
  }

  const caCert = new X509Certificate(first.ca.certPem);
  const cert = new X509Certificate(first.certPem);
  assert.equal(caCert.ca, true);
  assert.equal(cert.ca, false);
  assert.equal(cert.checkIssued(caCert), true);
  assert.equal(cert.verify(caCert.publicKey), true);
  assert.equal(cert.checkIP('192.168.10.25'), '192.168.10.25');
  assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(cert.checkIP('10.0.0.42'), undefined);
  const validityDays = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86_400_000;
  assert.ok(
    validityDays >= 394 && validityDays <= 397,
    `leaf cert validity must stay <= 398 days for Apple/Chrome compliance (got ${validityDays})`,
  );
  // Chain PEM serves leaf followed by Root CA
  assert.ok(first.chainPem.includes(first.certPem.trim()));
  assert.ok(first.chainPem.includes(first.ca.certPem.trim()));

  // Strict RFC 5280 validation (checks SKI, AKI, BasicConstraints, KeyUsage, EKU)
  try {
    const { stdout: verifyOut } = await execFileAsync('openssl', [
      'verify',
      '-x509_strict',
      '-purpose',
      'sslserver',
      '-CAfile',
      first.ca.certPath,
      first.certPath,
    ]);
    assert.match(verifyOut, /: OK\b/);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  // Same IP reuses existing leaf + CA without regenerating
  if (process.platform !== 'win32') {
    await chmod(first.keyPath, 0o644);
    await chmod(join(managedDir, 'ca.key'), 0o644);
  }
  const reused = await ensureLanCertificate(managedDir, '192.168.10.25', {
    certPath: first.certPath,
    keyPath: first.keyPath,
  });
  assert.equal(reused.regenerated, false);
  assert.equal(reused.pin, first.pin);
  assert.equal(reused.ca?.fingerprint, first.ca.fingerprint);
  if (process.platform !== 'win32') {
    assert.equal((await stat(first.keyPath)).mode & 0o777, 0o600);
    assert.equal((await stat(join(managedDir, 'ca.key'))).mode & 0o777, 0o600);
  }

  // Changed IP reissues leaf cert for the new SAN IP while reusing the valid managed tls.key
  // (keeping SPKI pin stable so paired nodes are not broken) and the SAME Local Root CA
  const rotated = await ensureLanCertificate(managedDir, '10.0.0.42', {
    certPath: first.certPath,
    keyPath: first.keyPath,
  });
  assert.equal(rotated.regenerated, true);
  assert.notEqual(rotated.certPem, first.certPem);
  assert.equal(rotated.pin, first.pin);
  assert.equal(rotated.ca?.fingerprint, first.ca.fingerprint);
  const rotatedLeaf = new X509Certificate(rotated.certPem);
  assert.equal(rotatedLeaf.checkIP('10.0.0.42'), '10.0.0.42');
  assert.equal(rotatedLeaf.verify(caCert.publicKey), true);

  // Custom user-provided cert/key files outside defaults are preserved untouched without managed CA
  const customCert = join(externalDir, 'custom.crt');
  const customKey = join(externalDir, 'custom.key');
  await writeFile(customCert, first.certPem);
  await writeFile(customKey, first.keyPem);
  const matchingCustom = await ensureLanCertificate(managedDir, '192.168.10.25', {
    certPath: customCert,
    keyPath: customKey,
  });
  assert.equal(matchingCustom.regenerated, false);
  assert.equal(matchingCustom.ca, undefined);
  assert.equal(matchingCustom.certPath, customCert);

  // Mismatched custom cert falls back to managed paths without overwriting external files
  const afterCustom = await ensureLanCertificate(managedDir, '172.16.4.9', {
    certPath: customCert,
    keyPath: customKey,
  });
  assert.equal(afterCustom.regenerated, true);
  assert.ok(afterCustom.ca, 'fallback to managed paths uses Local Root CA');
  assert.equal(await readFile(customCert, 'utf8'), first.certPem);
  assert.equal(await readFile(customKey, 'utf8'), first.keyPem);
  if (process.platform !== 'win32') {
    const extDirStat = await stat(externalDir);
    assert.equal(extDirStat.mode & 0o777, 0o755);
  }
});

test('managed CA reserves the CN suffix for the SPKI ID and exports only the parsed certificate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-lan-ca-'));
  const hostname = t.mock.method(os, 'hostname', () => 'a'.repeat(80));
  syncBuiltinESMExports();
  t.after(async () => {
    hostname.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  });
  const ca = await ensureLanCa(dir);
  const cert = new X509Certificate(ca.certPem);
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
  const id = createHash('sha256').update(spki).digest('hex').slice(0, 8).toUpperCase();
  assert.equal(ca.subject, `AI Pier Local Root CA (${'a'.repeat(31)}) ${id}`);
  assert.equal(ca.subject.length, 64);
  assert.equal(ca.fingerprint, cert.fingerprint256);
  await writeFile(ca.certPath, ca.certPem + '# local note\n');
  const expected = `${cert.toString().trimEnd()}\n`;
  assert.equal(readExistingLanCaInfo(dir)?.certPem, expected);
  assert.equal((await ensureLanCa(dir)).certPem, expected);
});

test('a real legacy root without a key ID keeps its certificate, signing key and existing leaf pin', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-legacy-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const {
    X509CertificateGenerator,
    BasicConstraintsExtension,
    KeyUsagesExtension,
    KeyUsageFlags,
    SubjectKeyIdentifierExtension,
    AuthorityKeyIdentifierExtension,
  } = createRequire(cliEntry)('@peculiar/x509');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signingAlgorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const keys = {
    privateKey: privateKey.toCryptoKey(signingAlgorithm, false, ['sign']),
    publicKey: publicKey.toCryptoKey(signingAlgorithm, true, ['verify']),
  };
  const subject = 'AI Pier Local Root CA (old-host)';
  const legacy = await X509CertificateGenerator.createSelfSigned({
    name: `O=AI Pier Local, CN=${subject}`,
    notBefore: new Date(Date.now() - 300_000),
    notAfter: new Date(Date.now() + 3650 * 86_400_000),
    signingAlgorithm,
    keys,
    extensions: [
      new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
      await SubjectKeyIdentifierExtension.create(keys.publicKey),
      await AuthorityKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  const certPem = `${legacy.toString('pem').trimEnd()}\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  await writeFile(join(dir, 'ca.crt'), certPem);
  await writeFile(join(dir, 'ca.key'), keyPem, { mode: 0o600 });

  const ca = await ensureLanCa(dir);
  assert.equal(ca.regenerated, false);
  assert.equal(ca.subject, subject);
  assert.equal(ca.fingerprint, new X509Certificate(certPem).fingerprint256);
  const first = await ensureLanCertificate(dir, '192.168.1.10');
  assert.ok(new X509Certificate(first.certPem).verify(publicKey));
  const reused = await ensureLanCertificate(dir, '192.168.1.10');
  assert.equal(reused.regenerated, false);
  assert.equal(reused.pin, first.pin);
  assert.equal(await readFile(ca.certPath, 'utf8'), certPem);
  assert.equal(await readFile(ca.keyPath, 'utf8'), keyPem);
});

test('legacy 825-day upgrade and active same-IP renewal preserve the paired HTTPS pin', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-lan-upgrade-'));
  const dir = join(stateDir, 'lan-tls');
  const host = '127.0.0.1';
  const backend = createHttpServer((_req, res) => res.end('paired'));
  await new Promise<void>((resolve, reject) => {
    backend.once('error', reject);
    backend.listen(0, host, () => resolve());
  });
  const addr = backend.address();
  assert.ok(addr && typeof addr === 'object');
  const manager = new LanTlsManager({
    stateDir,
    defaultPort: await freePort(),
    getTargetPort: () => addr.port,
  });
  t.after(async () => {
    await manager.close();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });

  await mkdir(dir);
  const legacy = await selfSignedCertificate(host, 825);
  const oldPin = certificatePin(legacy.certPem);
  await writeFile(join(dir, 'tls.crt'), legacy.certPem);
  await writeFile(join(dir, 'tls.key'), legacy.keyPem);
  const upgraded = await ensureLanCertificate(dir, host);
  assert.equal(upgraded.regenerated, true);
  assert.ok(upgraded.ca);
  const ca = new X509Certificate(upgraded.ca.certPem);
  const leaf = new X509Certificate(upgraded.certPem);
  assert.ok(leaf.checkIssued(ca) && leaf.verify(ca.publicKey));
  assert.ok(leaf.validToDate.getTime() - leaf.validFromDate.getTime() <= 398 * 86_400_000);
  assert.equal(upgraded.pin, oldPin);
  assert.equal(await readFile(upgraded.keyPath, 'utf8'), legacy.keyPem);
  if (process.platform !== 'win32') {
    assert.equal((await stat(upgraded.keyPath)).mode & 0o777, 0o600);
  }
  const active = await manager.enable({ host });
  assert.equal(active.pin, oldPin);
  assert.equal(active.caDownloadAvailable, false);
  await assert.rejects(manager.createLanCaDownload(), { code: 'lan_ca_download_unavailable' });
  assert.deepEqual(await pinnedGetText(`${active.origin}/`, oldPin), {
    status: 200,
    body: 'paired',
  });

  const renewAt = leaf.validToDate.getTime() - 14 * 86_400_000;
  let now = renewAt - 1;
  t.mock.method(Date, 'now', () => now);
  await manager.enable({ host, port: active.port });
  assert.equal(await readFile(upgraded.certPath, 'utf8'), upgraded.certPem);
  now = renewAt;
  const renewed = await manager.enable({ host, port: active.port });
  const nextLeaf = new X509Certificate(await readFile(upgraded.certPath));
  assert.ok(nextLeaf.validToDate > leaf.validToDate);
  assert.ok(nextLeaf.verify(ca.publicKey));
  assert.equal(renewed.pin, oldPin);
  assert.equal((await pinnedGetText(`${renewed.origin}/`, oldPin)).status, 200);
});

test('managed reissuance rejects weak RSA keys and the root signing key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-lan-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ca = await ensureLanCa(dir);
  const host = '127.0.0.1';
  for (const key of [
    generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey,
    createPrivateKey(ca.keyPem),
  ]) {
    const old = await selfSignedCertificate(host, 825, key);
    await writeFile(join(dir, 'tls.crt'), old.certPem);
    await writeFile(join(dir, 'tls.key'), old.keyPem);
    const issued = await ensureLanCertificate(dir, host);
    assert.notEqual(issued.pin, certificatePin(old.certPem));
    assert.equal(issued.ca?.fingerprint, ca.fingerprint);
    assert.equal(
      new X509Certificate(issued.certPem).publicKey.asymmetricKeyDetails?.modulusLength,
      2048,
    );
  }
});

test('LAN preserves custom paths through IP mismatch and the one-day cutoff, then uses a seven-day cert', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-lan-custom-'));
  const dir = join(stateDir, 'lan-tls');
  const configPath = join(dir, 'config.json');
  const bindHost = '127.0.0.1';
  const port = await freePort();
  const paths = { certPath: '../custom.crt', keyPath: join(stateDir, 'custom.key') };
  const ca = await ensureLanCa(dir);
  await writeFile(configPath, JSON.stringify({ enabled: true, bindHost, port, ...paths }));
  const manager = new LanTlsManager({ stateDir, defaultPort: port, getTargetPort: () => 0 });
  t.after(async () => {
    await manager.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  assert.equal(manager.status().caAvailable, false);
  for (const [host, days, useCustom] of [
    ['192.168.1.42', 7, false],
    [bindHost, 1, false],
    [bindHost, 7, true],
  ] as const) {
    const custom = await selfSignedCertificate(host, days);
    await writeFile(join(stateDir, 'custom.crt'), custom.certPem);
    await writeFile(paths.keyPath, custom.keyPem);
    if (process.platform !== 'win32') await chmod(paths.keyPath, 0o644);
    await manager.startIfEnabled();
    const status = manager.status();
    assert.equal(status.active, true);
    assert.equal(status.caAvailable, !useCustom);
    if (useCustom) {
      assert.equal(status.pin, certificatePin(custom.certPem));
      assert.equal(status.caDownloadAvailable, false);
      await assert.rejects(manager.createLanCaDownload(), { code: 'lan_ca_download_unavailable' });
    } else {
      assert.notEqual(status.pin, certificatePin(custom.certPem));
      assert.equal(status.caFingerprint, ca.fingerprint);
    }
    const stored = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(stored.certPath, paths.certPath);
    assert.equal(stored.keyPath, paths.keyPath);
    if (process.platform !== 'win32') {
      assert.equal((await stat(paths.keyPath)).mode & 0o777, 0o644);
    }
    await manager.close();
    assert.equal(manager.status().caAvailable, false);
  }
});

test('only an admin on a hub can issue a LAN CA QR download, while authenticated CA access stays available', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-lan-ca-qr-'));
  const ca = await ensureLanCa(join(stateDir, 'lan-tls'));
  await writeFile(ca.certPath, ca.certPem + '# extra local content\n');
  const journal = new SendJournal(stateDir);
  const store = new DevicesStore(stateDir);
  const hub = new DeviceHub(store);
  const lanTls = new LanTlsManager({ stateDir, defaultPort: 4477, getTargetPort: () => 0 });
  const app = buildServer({
    service: new FederatedService([], () => true, hub, journal),
    journal,
    hub,
    lanTls,
    policy: {
      resolvePrincipal: (req) =>
        req.headers.authorization === 'Bearer member' ? { role: 'user', id: 'member' } : undefined,
    },
  });
  t.after(async () => {
    await app.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const admin = new PierClient({ baseUrl, token: journal.token });
  const member = new PierClient({ baseUrl, token: 'member' });
  await assert.rejects(new PierClient({ baseUrl }).createLanCaDownload(), { status: 401 });
  await assert.rejects(member.createLanCaDownload(), { status: 403 });
  assert.equal((await member.downloadLanCaCertificate()).pem, ca.certPem);
  assert.equal((await admin.lanExposure()).caDownloadAvailable, false);
  await assert.rejects(admin.createLanCaDownload(), { code: 'lan_ca_download_unavailable' });
  await t.test(
    'browser tickets grant only bounded public CA downloads without a Bearer',
    async (t) => {
      const prefix = '/api/devices/lan-exposure/';
      const cert = new X509Certificate(ca.certPem);
      const profile = buildLanCaMobileConfig(ca);
      assert.match(profile, /<string>com.apple.security.root<\/string>/);
      assert.match(
        profile,
        /<key>PayloadCertificateFileName<\/key>\s*<string>ai-pier-root-ca.cer<\/string>/,
      );
      const uuids = [
        ...profile.matchAll(/<key>PayloadUUID<\/key>\s*<string>([a-f0-9-]{36})<\/string>/gi),
      ];
      assert.equal(new Set(uuids.map((m) => m[1])).size, 2);
      const lines = /<data>([^<]+)<\/data>/.exec(profile)![1].trim().split('\n');
      assert.ok(lines.slice(0, -1).every((line) => line.length === 76));
      assert.deepEqual(Buffer.from(lines.join(''), 'base64'), cert.raw);
      const escaped = { ...ca, subject: '<script>&"\'' };
      assert.match(buildLanCaMobileConfig(escaped), /&lt;script&gt;&amp;&quot;&apos;/);
      const html = renderLanCaMobileGuideHtml({
        path: '/test',
        workspaceOrigin: 'javascript:alert(1)',
      });
      assert.doesNotMatch(html, /javascript:|<script>&|PRIVATE KEY|<a id="workspace"/);
      await assert.rejects(new PierClient({ baseUrl }).createLanCaBrowserTicket(), { status: 401 });
      for (const ext of ['mobileconfig', 'cer', 'crt']) {
        const url = baseUrl + prefix + 'ca.' + ext;
        assert.equal((await fetch(url)).status, 401);
        const direct = await fetch(url, { headers: { authorization: 'Bearer member' } });
        assert.equal(direct.status, 200);
        assert.equal(direct.headers.get('cache-control'), 'no-store');
        assert.equal(direct.headers.get('x-content-type-options'), 'nosniff');
        if (ext === 'mobileconfig') assert.equal(await direct.text(), profile);
      }
      assert.deepEqual(Buffer.from(await member.downloadLanCaCer()), cert.raw);
      const ticket = await member.createLanCaBrowserTicket();
      assert.equal(ticket.expiresIn, 60);
      assert.match(ticket.token, /^[\w-]{32}$/);
      const path = prefix + 'ca-ticket/' + ticket.token + '/';
      assert.equal(ticket.mobileConfigUrl, path + 'ai-pier-root-ca.mobileconfig');
      assert.equal((await fetch(baseUrl + path + 'ca.key')).status, 404);
      assert.equal(
        (await fetch(baseUrl + ticket.crtUrl.replace(ticket.token, 'unknown'))).status,
        404,
      );
      assert.equal((await fetch(baseUrl + ticket.crtUrl + '?extra')).status, 404);
      assert.equal((await fetch(baseUrl + ticket.crtUrl, { method: 'HEAD' })).status, 401);
      assert.equal((await fetch(baseUrl + '/api/devices')).status, 401);
      for (const [path, mime, body] of [
        [ticket.mobileConfigUrl, 'application/x-apple-aspen-config', Buffer.from(profile)],
        [ticket.cerUrl, 'application/pkix-cert', cert.raw],
        [ticket.crtUrl, 'application/x-x509-ca-cert', Buffer.from(ca.certPem)],
      ] as const) {
        const res = await fetch(baseUrl + path);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), mime);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), body);
      }
      assert.equal((await fetch(baseUrl + ticket.crtUrl)).status, 410);
      const expiring = await admin.createLanCaBrowserTicket();
      const now = Date.now();
      const clock = t.mock.method(Date, 'now', () => now + 60_000);
      assert.equal((await fetch(baseUrl + expiring.cerUrl)).status, 410);
      clock.mock.restore();
      const oldest = await admin.createLanCaBrowserTicket();
      for (let i = 0; i < 64; i++) await admin.createLanCaBrowserTicket();
      assert.equal((await fetch(baseUrl + oldest.crtUrl)).status, 404);
    },
  );
  store.join({ id: 'other-hub', origin: 'https://hub.example.test', token: 'test' });
  await assert.rejects(admin.createLanCaDownload(), { code: 'node_not_hub' });
  await assert.rejects(member.createLanCaBrowserTicket(), { code: 'node_not_hub' });
  await assert.rejects(member.downloadLanCaCer(), { code: 'node_not_hub' });
  store.leave();

  await t.test(
    'the private HTTP port separates guide and file quotas and rejects other requests',
    async (t) => {
      const host = detectLanIpv4();
      if (!host) return t.skip('No RFC1918 IPv4 interface');
      const status = await admin.enableLanExposure({ host, port: await freePort(host) });
      assert.equal(status.caDownloadAvailable, true);
      const ticket = await admin.createLanCaDownload();
      const url = new URL(ticket.url);
      assert.equal(url.protocol, 'http:');
      assert.equal(url.hostname, host);
      assert.ok(url.port && Number(url.port) !== status.port);
      assert.match(url.pathname, /^\/[\w-]{32}$/);
      assert.equal(ticket.expiresIn, 180);
      assert.equal(ticket.fingerprint, new X509Certificate(ca.certPem).fingerprint256);

      const local = httpRequest(url, {
        signal: AbortSignal.timeout(3_000),
        localAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': host },
      });
      local.end();
      await assert.rejects(once(local, 'response'));
      const upgrade = httpRequest(url, {
        headers: { connection: 'Upgrade', upgrade: 'websocket' },
      });
      upgrade.end();
      await assert.rejects(once(upgrade, 'response'));
      for (const [method, path] of [
        ['HEAD', url.pathname],
        ['POST', url.pathname],
        ['GET', '/healthz'],
        ['GET', '/api/devices/lan-exposure/ca.crt'],
        ['GET', url.pathname + '?extra=1'],
      ]) {
        const denied = await fetch(url.origin + path, { method });
        assert.equal(denied.status, 404);
        assert.equal(await denied.text(), '');
      }

      const guide = await fetch(url);
      assert.equal(guide.headers.get('content-type'), 'text/html; charset=utf-8');
      const html = await guide.text();
      const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
      assert.ok(script);
      const hash = createHash('sha256').update(script).digest('base64');
      assert.equal(
        guide.headers.get('content-security-policy'),
        `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      );
      assert.equal(guide.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(guide.headers.get('x-frame-options'), 'DENY');
      assert.equal(guide.headers.get('cache-control'), 'no-store');
      assert.equal(guide.headers.get('x-content-type-options'), 'nosniff');
      for (const text of [
        `<a id="workspace" href="${status.origin}/?install=1">`,
        '3 步完成授权并添加到主屏幕',
        '必做 · 容易漏',
        '证书信任设置',
        '从存储设备安装',
        '仍然安装',
      ])
        assert.ok(html.includes(text), text);
      assert.doesNotMatch(html, /SHA-256|指纹|短标识|Local Root CA|pier expose lan ca/i);
      for (const value of [
        ca.subject,
        ca.subject.slice(-8),
        ca.fingerprint,
        ca.fingerprint.replaceAll(':', '').slice(0, 8),
      ]) {
        assert.ok(!html.includes(value));
      }
      assert.doesNotMatch(html, /PRIVATE KEY|extra local content|<a [^>]*\bdownload\b/);
      assert.equal((await fetch(ticket.url + '/')).status, 200);
      for (const [path, mime, body] of [
        [
          ticket.mobileConfigUrl,
          'application/x-apple-aspen-config',
          Buffer.from(buildLanCaMobileConfig(ca)),
        ],
        [ticket.cerUrl, 'application/pkix-cert', new X509Certificate(ca.certPem).raw],
        [ticket.certUrl, 'application/x-x509-ca-cert', Buffer.from(ca.certPem)],
      ] as const) {
        assert.ok(path && path.startsWith(ticket.url + '/'));
        const res = await fetch(path);
        assert.equal(res.headers.get('content-type'), mime);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.ok(res.headers.get('content-disposition')?.includes(path.split('/').at(-1)!));
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), body);
      }
      for (let i = 0; i < 3; i++) assert.equal((await fetch(ticket.certUrl!)).status, 200);
      assert.equal((await fetch(ticket.cerUrl!)).status, 410);
      assert.equal((await fetch(ticket.mobileConfigUrl!)).status, 410);
      assert.equal((await fetch(url)).status, 200);
      const fresh = await admin.createLanCaDownload();
      for (let i = 0; i < 20; i++) assert.equal((await fetch(fresh.url)).status, 200);
      assert.equal((await fetch(fresh.url)).status, 410);
      assert.equal((await fetch(fresh.certUrl!)).status, 200);
      for (let i = 0; i < 10; i++) assert.equal((await fetch(fresh.url + '?extra')).status, 404);
      await assert.rejects(fetch(fresh.url));
      assert.equal((await member.downloadLanCaCertificate()).pem, ca.certPem);
    },
  );
});

test(
  'LAN CA reissue, expiry, disable and close release the port and pending connections',
  { timeout: 15_000 },
  async (t) => {
    const host = detectLanIpv4();
    if (!host) return t.skip('No RFC1918 IPv4 interface');
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-lan-ca-lifecycle-'));
    const manager = new LanTlsManager({
      stateDir,
      defaultPort: await freePort(host),
      getTargetPort: () => 0,
    });
    t.after(async () => {
      await manager.close();
      await rm(stateDir, { recursive: true, force: true });
    });
    await manager.enable({ host });
    const [first, second] = await Promise.all([
      manager.createLanCaDownload(),
      manager.createLanCaDownload(),
    ]);
    const previous = new URL(first.url);
    const current = new URL(second.url);
    assert.notEqual(previous.pathname, current.pathname);
    if (previous.port !== current.port) await assert.rejects(fetch(previous));
    const stale = await fetch(current.origin + previous.pathname);
    assert.equal(stale.status, 404);
    assert.equal(await stale.text(), '');

    // The deadline must hold even before the expiry timer gets its turn.
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now + 180_000);
    await assert.rejects(fetch(current));
    clock.mock.restore();

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const expiring = new URL((await manager.createLanCaDownload()).url);
    t.mock.timers.tick(179_999);
    const pending = createConnection(Number(expiring.port), host);
    await once(pending, 'connect');
    const closed = once(pending, 'close').catch((err) => assert.equal(err.code, 'ECONNRESET'));
    pending.write('GET / HTTP/1.1\r\n');
    t.mock.timers.tick(1);
    t.mock.timers.reset();
    await closed;
    await assert.rejects(fetch(expiring));

    const disabled = await manager.createLanCaDownload();
    assert.equal((await manager.disable()).caDownloadAvailable, false);
    await assert.rejects(fetch(disabled.url));
    await manager.enable({ host });
    const beforeClose = await manager.createLanCaDownload();
    await manager.close();
    await assert.rejects(fetch(beforeClose.url));
  },
);

test('hubOrigin HTTPS redline, PIER_PUBLIC_ORIGIN, 4-tier origin priority, and pair-code loopback warning', async () => {
  // Security redline: plaintext non-loopback HTTP remains strictly rejected!
  assert.throws(
    () => hubOrigin('http://192.168.1.50:4477'),
    (err: unknown) => err instanceof PierError && err.code === 'invalid_hub',
  );
  assert.equal(hubOrigin('https://192.168.1.50:4477'), 'https://192.168.1.50:4477');
  assert.equal(hubOrigin('http://127.0.0.1:4477'), 'http://127.0.0.1:4477');
  assert.equal(isLoopbackOriginUrl('http://127.0.0.1:4477'), true);
  assert.equal(isLoopbackOriginUrl('https://127.0.0.1:4477'), true);
  assert.equal(isLoopbackOriginUrl('https://192.168.1.50:4477'), false);

  // PIER_PUBLIC_ORIGIN + PIER_PUBLIC_BASE_PATH config parsing
  const cfg = configuration({
    PIER_PUBLIC_ORIGIN: 'https://hub.example.test',
    PIER_PUBLIC_BASE_PATH: '/pier-hub',
  });
  assert.equal(cfg.publicOrigin, 'https://hub.example.test/pier-hub');

  type ForwardedReq = Parameters<typeof resolveForwardedHttpsOrigin>[0];
  const fakeForwardedReq = {
    protocol: 'http',
    headers: {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'proxy.example.test:8443',
      host: '127.0.0.1:4477',
    },
    raw: { socket: { remoteAddress: '127.0.0.1' } },
  } as unknown as ForwardedReq;

  const untrustedReq = {
    protocol: 'http',
    headers: {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'spoofed.example.test',
      host: '127.0.0.1:4477',
    },
    raw: { socket: { remoteAddress: '198.51.100.22' } },
  } as unknown as ForwardedReq;

  const injectedHostReq = {
    protocol: 'http',
    headers: {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'evil.example.test/inject',
    },
    raw: { socket: { remoteAddress: '127.0.0.1' } },
  } as unknown as ForwardedReq;

  assert.equal(resolveForwardedHttpsOrigin(fakeForwardedReq), 'https://proxy.example.test:8443');
  assert.equal(resolveForwardedHttpsOrigin(untrustedReq), undefined);
  assert.equal(
    resolveForwardedHttpsOrigin(untrustedReq, { trustForwardedPrefix: true }),
    'https://spoofed.example.test',
  );
  assert.equal(resolveForwardedHttpsOrigin(injectedHostReq), undefined);

  // 4-tier priority: configured > lan-https > forwarded > tailscale
  let lanOrigin: string | undefined = 'https://192.168.1.50:4477';
  const tailscaleOrigin = 'https://box.tail99.ts.net';

  const r1 = createHubOriginResolver({
    publicOrigin: 'https://configured.example.test',
    lanHttpsOrigin: () => lanOrigin,
    fallbackSuggest: async () => tailscaleOrigin,
  });
  assert.deepEqual(await r1(fakeForwardedReq), {
    origin: 'https://configured.example.test',
    source: 'configured',
  });

  const r2 = createHubOriginResolver({
    lanHttpsOrigin: () => lanOrigin,
    fallbackSuggest: async () => tailscaleOrigin,
  });
  assert.deepEqual(await r2(fakeForwardedReq), {
    origin: 'https://192.168.1.50:4477',
    source: 'lan-https',
  });

  lanOrigin = undefined;
  assert.deepEqual(await r2(fakeForwardedReq), {
    origin: 'https://proxy.example.test:8443',
    source: 'forwarded',
  });
  assert.deepEqual(await r2(undefined), {
    origin: 'https://box.tail99.ts.net',
    source: 'tailscale',
  });
});

test('origin-bound SPKI pin matrix prevents cross-origin pin leakage across pair-code and invitation routes', async (t) => {
  const lanPin = 'L'.repeat(43);
  const staticPin = 'S'.repeat(43);
  const activeLan = {
    origin: () => 'https://192.168.1.50:4477',
    publicPin: () => lanPin,
  };

  // Matrix A: LAN active, no PIER_PUBLIC_CERT -> LAN gets lanPin; Tailscale & external get no pin
  const pinA = createHubPublicPinResolver({ lanTls: activeLan });
  assert.equal(pinA('https://192.168.1.50:4477', 'lan-https'), lanPin);
  assert.equal(pinA('https://box.tail42.ts.net', 'tailscale'), undefined);
  assert.equal(pinA('https://box.tail42.ts.net'), undefined);
  assert.equal(pinA('https://hub.example.test'), undefined);
  assert.equal(pinA('http://127.0.0.1:4477'), undefined);

  // Matrix B: PIER_PUBLIC_CERT + PIER_PUBLIC_ORIGIN + LAN active -> each origin gets ONLY its own pin
  const pinB = createHubPublicPinResolver({
    staticPublicPin: staticPin,
    publicOrigin: 'https://hub.example.test/pier',
    lanTls: activeLan,
  });
  assert.equal(pinB('https://192.168.1.50:4477'), lanPin);
  assert.equal(pinB('https://hub.example.test/pier'), staticPin);
  assert.equal(pinB('https://other.example.test'), undefined);
  assert.equal(pinB('https://box.tail42.ts.net'), undefined);

  // Matrix C: PIER_PUBLIC_CERT without PIER_PUBLIC_ORIGIN + LAN active -> LAN gets lanPin, custom proxy gets staticPin, Tailscale gets no pin
  const pinC = createHubPublicPinResolver({
    staticPublicPin: staticPin,
    lanTls: activeLan,
  });
  assert.equal(pinC('https://192.168.1.50:4477'), lanPin);
  assert.equal(pinC('https://custom-proxy.example.test:8443'), staticPin);
  assert.equal(pinC('https://box.tail42.ts.net'), undefined);

  // Matrix D: Explicit PIER_PUBLIC_ORIGIN pointing to a .ts.net host with PIER_PUBLIC_CERT honors staticPin
  const pinD = createHubPublicPinResolver({
    staticPublicPin: staticPin,
    publicOrigin: 'https://box.tail42.ts.net',
  });
  assert.equal(pinD('https://box.tail42.ts.net'), staticPin);

  // Live HTTP verification of both POST /api/devices/pair-code and POST /api/devices/invitation
  const dir = await mkdtemp(join(tmpdir(), 'pier-pin-matrix-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { mode: 0o700 });
  const journal = new SendJournal(stateDir);
  const store = new DevicesStore(stateDir, 'pin-matrix-hub');
  const hub = new DeviceHub(store, pinB);
  const service = new FederatedService([], () => true, hub, journal);
  const app = buildServer({ service, journal, hub });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl, token: journal.token });

  const lanPair = await client.createDevicePairCode({ origin: 'https://192.168.1.50:4477' });
  assert.equal(lanPair.pin, lanPin);
  assert.ok(lanPair.command?.includes(`--pin ${lanPin}`));
  const lanInv = await client.deviceInvitation('https://192.168.1.50:4477');
  assert.equal(new URL(lanInv.link).searchParams.get('pin'), lanPin);

  const cfgPair = await client.createDevicePairCode({ origin: 'https://hub.example.test/pier' });
  assert.equal(cfgPair.pin, staticPin);
  assert.ok(cfgPair.command?.includes(`--pin ${staticPin}`));
  const cfgInv = await client.deviceInvitation('https://hub.example.test/pier');
  assert.equal(new URL(cfgInv.link).searchParams.get('pin'), staticPin);

  const tsPair = await client.createDevicePairCode({ origin: 'https://box.tail42.ts.net' });
  assert.equal(tsPair.pin, undefined);
  assert.equal(tsPair.command?.includes('--pin'), false);
  const tsInv = await client.deviceInvitation('https://box.tail42.ts.net');
  assert.equal(new URL(tsInv.link).searchParams.get('pin'), null);
});

test(
  'LanTlsManager hot-enables HTTPS/SSE/WSS, updates dynamic DeviceHub pin, pairs real DeviceNode with --pin, and handles EADDRINUSE cleanly',
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-lan-e2e-'));
    const hubState = join(root, 'hub');
    const nodeState = join(root, 'node');
    await Promise.all([mkdir(hubState, { mode: 0o700 }), mkdir(nodeState, { mode: 0o700 })]);

    const bindIp = detectLanIpv4() ?? '127.0.0.1';
    const tlsPort = await freePort(bindIp);

    let hubListenPort = 0;
    const lanTls = new LanTlsManager({
      stateDir: hubState,
      defaultPort: tlsPort,
      getTargetPort: () => hubListenPort,
      detectIp: () => bindIp,
    });
    const hubJournal = new SendJournal(hubState);
    const hubStore = new DevicesStore(hubState, 'lan-hub');
    const hub = new DeviceHub(hubStore, createHubPublicPinResolver({ lanTls }));
    const hubService = new FederatedService([], () => true, hub, hubJournal);

    const app = buildServer({
      service: hubService,
      journal: hubJournal,
      hub,
      lanTls,
      policy: { allowedOrigins: ['https://workspace.example.test'] },
    });
    const hubUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === 'object');
    hubListenPort = addr.port;

    const nodeJournal = new SendJournal(nodeState);
    const nodeStore = new DevicesStore(nodeState, 'lan-node');
    const nodeService = new PierService([], () => true);
    const node = new DeviceNode(nodeStore, nodeService, nodeJournal);
    const nodeApp = buildServer({ service: nodeService, journal: nodeJournal, node });
    await nodeApp.ready();

    t.after(async () => {
      await nodeApp.close();
      await nodeStore.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });

    // Explicit loopback origin still works for localhost tests and surfaces loopback_origin warning
    const loopbackPair = await client.createDevicePairCode({ origin: hubUrl });
    assert.equal(loopbackPair.warning, 'loopback_origin');
    assert.ok(loopbackPair.command?.includes(hubUrl));

    // EADDRINUSE returns structured 409 error and never crashes the Hub
    const busyServer = createNetServer();
    await new Promise<void>((resolve, reject) => {
      busyServer.once('error', reject);
      busyServer.listen(0, bindIp, () => resolve());
    });
    const busyAddr = busyServer.address();
    assert.ok(busyAddr && typeof busyAddr === 'object');
    t.after(() => new Promise<void>((resolve) => busyServer.close(() => resolve())));

    await assert.rejects(
      () => client.enableLanExposure({ host: bindIp, port: busyAddr.port }),
      (err: unknown) => err instanceof Error && /已被占用/.test(err.message),
    );
    assert.equal((await client.health()).ok, true);

    // Hot-enable LAN HTTPS without restarting Hub
    const enabled = await client.enableLanExposure({ host: bindIp, port: tlsPort });
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.active, true);
    assert.equal(enabled.origin, `https://${bindIp}:${tlsPort}`);
    assert.match(enabled.pin ?? '', /^[A-Za-z0-9_-]{43}$/);
    assert.equal(enabled.caAvailable, true);
    assert.match(enabled.caFingerprint ?? '', /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.match(enabled.caSubject ?? '', /^AI Pier Local Root CA/);

    // Authenticated CA download works; unauthenticated request returns 401
    const unauthCaRes = await fetch(`${hubUrl}/api/devices/lan-exposure/ca.crt`);
    assert.equal(unauthCaRes.status, 401);
    const corsCa = await app.inject({
      url: '/api/devices/lan-exposure/ca.crt',
      headers: {
        origin: 'https://workspace.example.test',
        authorization: `Bearer ${hubJournal.token}`,
      },
    });
    assert.equal(corsCa.statusCode, 200);
    const exposed = String(corsCa.headers['access-control-expose-headers'])
      .toLowerCase()
      .split(/,\s*/);
    for (const name of ['content-disposition', 'x-pier-ca-fingerprint', 'x-pier-ca-expires-at']) {
      assert.ok(exposed.includes(name));
      assert.ok(corsCa.headers[name]);
    }
    const downloadedCa = await client.downloadLanCaCertificate();
    assert.equal(downloadedCa.filename, 'ai-pier-root-ca.crt');
    assert.equal(downloadedCa.fingerprint, enabled.caFingerprint);
    const parsedCa = new X509Certificate(downloadedCa.pem);
    assert.equal(parsedCa.ca, true);
    assert.equal(parsedCa.fingerprint256, enabled.caFingerprint);

    // Real standard TLS verification trusting ONLY the downloaded Root CA (rejectUnauthorized: true)
    const caTrustedHealth = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = httpsRequest(
          `${enabled.origin}/healthz`,
          { method: 'GET', ca: downloadedCa.pem, rejectUnauthorized: true, timeout: 8000 },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
      },
    );
    assert.equal(caTrustedHealth.status, 200);
    assert.equal(JSON.parse(caTrustedHealth.body).ok, true);

    // GET /api/devices immediately reports lan-https suggestedOrigin + lanExposure
    const workspace = await client.devices();
    assert.equal(workspace.suggestedOrigin, enabled.origin);
    assert.equal(workspace.suggestedOriginSource, 'lan-https');
    assert.equal(workspace.lanExposure?.active, true);

    // POST /api/devices/pair-code without origin auto-fills LAN HTTPS origin + dynamic SPKI pin
    const pair = await client.createDevicePairCode();
    assert.equal(pair.origin, enabled.origin);
    assert.equal(pair.originSource, 'lan-https');
    assert.equal(pair.pin, enabled.pin);
    assert.equal(
      pair.command,
      `pier connect --hub ${enabled.origin} --pair ${pair.code} --pin ${enabled.pin}`,
    );

    // Verify HTTPS HTTP forwarding + unbuffered SSE forwarding over pinned TLS
    const healthOverTls = await pinnedGetText(`${enabled.origin}/healthz`, enabled.pin!);
    assert.equal(healthOverTls.status, 200);
    assert.equal(JSON.parse(healthOverTls.body).ok, true);

    const sseOverTls = await pinnedSseFirstEvent(
      `${enabled.origin}/api/events`,
      enabled.pin!,
      hubJournal.token,
    );
    assert.equal(sseOverTls.status, 200);
    assert.ok(sseOverTls.chunk.includes('event: ready'));

    // Mismatched pin must be rejected
    const wrongPin = 'A'.repeat(43);
    await assert.rejects(
      () =>
        pairWithCode(nodeStore, {
          origin: enabled.origin!,
          code: pair.code,
          pin: wrongPin,
        }),
      (err: unknown) => err instanceof PierError && err.code === 'hub_unreachable',
    );

    // Real pairing + WSS /api/device-link over pinned LAN HTTPS
    const paired = await pairWithCode(nodeStore, {
      origin: enabled.origin!,
      code: pair.code,
      pin: enabled.pin!,
    });
    assert.equal(paired.hubId, hubStore.id);
    assert.equal(paired.origin, enabled.origin);

    await node.start();
    await until(() => hub.online(nodeStore.id), 'node connected over LAN HTTPS WSS');
    assert.equal(hub.online(nodeStore.id), true);

    // Hot-disable LAN HTTPS and revoke previously issued browser tickets.
    const ticket = await client.createLanCaBrowserTicket();
    assert.equal((await fetch(hubUrl + ticket.crtUrl)).status, 200);
    const disabled = await client.disableLanExposure();
    assert.equal((await fetch(hubUrl + ticket.crtUrl)).status, 404);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.active, false);
    assert.equal(hub.publicPinForOrigin(enabled.origin!), undefined);

    // Verify startIfEnabled with occupied port records error without throwing
    const lanConfigPath = join(hubState, 'lan-tls', 'config.json');
    await writeFile(
      lanConfigPath,
      JSON.stringify({
        enabled: true,
        bindHost: bindIp,
        port: busyAddr.port,
        certPath: join(hubState, 'lan-tls', 'tls.crt'),
        keyPath: join(hubState, 'lan-tls', 'tls.key'),
        updatedAt: new Date().toISOString(),
      }),
    );
    const startupProbe = new LanTlsManager({
      stateDir: hubState,
      defaultPort: busyAddr.port,
      getTargetPort: () => hubListenPort,
      detectIp: () => bindIp,
    });
    await startupProbe.startIfEnabled();
    assert.equal(startupProbe.status().active, false);
    assert.match(startupProbe.status().error ?? '', /已被占用/);
    await startupProbe.close();
  },
);

test(
  'LanTlsManager overrides spoofed forwarded headers and survives mid-stream upstream reset or client abort',
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-lan-proxy-hardening-'));
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const backend = createHttpServer((req, res) => {
      if (req.url === '/echo-headers') {
        seenHeaders = { ...req.headers };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/reset-midstream') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial-chunk');
        setTimeout(() => req.socket.destroy(), 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve, reject) => {
      backend.once('error', reject);
      backend.listen(0, '127.0.0.1', () => resolve());
    });
    const backendAddr = backend.address();
    assert.ok(backendAddr && typeof backendAddr === 'object');

    const bindIp = detectLanIpv4() ?? '127.0.0.1';
    const tlsPort = await freePort(bindIp);
    const manager = new LanTlsManager({
      stateDir: dir,
      defaultPort: tlsPort,
      getTargetPort: () => backendAddr.port,
      detectIp: () => bindIp,
    });
    t.after(async () => {
      await manager.close();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    });

    const st = await manager.enable({ host: bindIp, port: tlsPort });
    assert.ok(st.origin && st.pin);

    // 1. Spoofed X-Forwarded-Host / X-Forwarded-Proto are overwritten with authoritative values
    const echoRes = await pinnedGetText(`${st.origin}/echo-headers`, st.pin, {
      'x-forwarded-host': 'evil.example.test',
      'x-forwarded-proto': 'http',
      'x-forwarded-for': '203.0.113.9',
    });
    assert.equal(echoRes.status, 200);
    assert.equal(seenHeaders['x-forwarded-proto'], 'https');
    assert.equal(seenHeaders['x-forwarded-host'], `${bindIp}:${tlsPort}`);
    assert.equal(typeof seenHeaders['x-forwarded-for'], 'string');
    assert.ok(String(seenHeaders['x-forwarded-for']).startsWith('203.0.113.9, '));

    // 2. Upstream abrupt socket reset mid-response must not crash the process
    await assert.rejects(() => pinnedGetText(`${st.origin}/reset-midstream`, st.pin!));

    // 3. Proxy remains completely healthy after upstream reset
    const afterReset = await pinnedGetText(`${st.origin}/ok`, st.pin);
    assert.equal(afterReset.status, 200);
    assert.equal(afterReset.body, 'ok');
  },
);

test(
  'CLI E2E: pier expose lan / status / off and pier pair-code --command / --json',
  { timeout: 45_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-lan-cli-'));
    const stateDir = join(root, 'state');
    const claudeHome = join(root, 'claude');
    const codexHome = join(root, 'codex');
    const fakeNoTailscale = join(root, 'missing-tailscale');
    await Promise.all([
      mkdir(stateDir, { mode: 0o700 }),
      mkdir(claudeHome, { mode: 0o700 }),
      mkdir(codexHome, { mode: 0o700 }),
    ]);

    const port = await freePort('127.0.0.1');
    const detectedIp = detectLanIpv4();
    const lanHost = detectedIp ?? '127.0.0.1';
    const lanPort = detectedIp ? port : await freePort('127.0.0.1');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PIER_PORT: String(port),
      PIER_STATE_DIR: stateDir,
      PIER_PROJECTS: JSON.stringify([root]),
      PIER_CLAUDE_HOME: claudeHome,
      CODEX_HOME: codexHome,
      PIER_CODEX_ENDPOINT: 'unix://' + join(root, 'inactive-codex.sock'),
      PIER_LOG_LEVEL: 'warn',
      PIER_TAILSCALE_BIN: fakeNoTailscale,
    };
    delete env.PIER_PUBLIC_CERT;
    delete env.PIER_PUBLIC_ORIGIN;
    delete env.PIER_RUNTIME_CONFIG;

    t.after(async () => {
      try {
        await execFileAsync(process.execPath, [cliEntry, 'disconnect', '--stop'], { env });
      } catch {
        /* ignore */
      }
      await rm(root, { recursive: true, force: true });
    });

    // Start background daemon without any remote HTTPS exposure
    await execFileAsync(process.execPath, [cliEntry, 'connect'], { env });

    // Before enabling LAN HTTPS: pair-code --command must fail with exit code 1 and never emit 127.0.0.1
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliEntry, 'pair-code', '--command'], { env }),
      (err: unknown) => {
        const execErr = err as { code?: number; stdout?: string; stderr?: string };
        assert.equal(execErr.code, 1);
        assert.equal((execErr.stdout ?? '').includes('127.0.0.1'), false);
        assert.match(execErr.stderr ?? '', /pier expose lan/);
        return true;
      },
    );

    // pair-code --json returns valid JSON with code and no command
    const { stdout: pairJsonBefore } = await execFileAsync(
      process.execPath,
      [cliEntry, 'pair-code', '--json'],
      { env },
    );
    const beforeData = JSON.parse(pairJsonBefore);
    assert.ok(beforeData.code);
    assert.equal(beforeData.command, undefined);

    // Enable LAN HTTPS via CLI
    const { stdout: exposeOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'expose', 'lan', '--host', lanHost, '--port', String(lanPort), '--json'],
      { env },
    );
    const exposed = JSON.parse(exposeOut);
    assert.equal(exposed.enabled, true);
    assert.equal(exposed.active, true);
    assert.equal(exposed.origin, `https://${lanHost}:${lanPort}`);
    assert.match(exposed.pin, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(exposed.pairCode);
    assert.equal(
      exposed.connectCommand,
      `pier connect --hub ${exposed.origin} --pair ${exposed.pairCode} --pin ${exposed.pin}`,
    );

    // A pipe otherwise forces JSON even if Commander consumed --json on the parent command.
    const tty = '--import=data:text/javascript,process.stdout.isTTY=true';
    const { stdout: lanStatusOut } = await execFileAsync(
      process.execPath,
      [tty, cliEntry, 'expose', 'lan', 'status', '--json'],
      { env },
    );
    const lanStatus = JSON.parse(lanStatusOut);
    assert.equal(lanStatus.active, true);
    assert.equal(lanStatus.origin, exposed.origin);
    assert.equal(lanStatus.caAvailable, true);
    assert.match(lanStatus.caFingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

    // pier expose lan ca (--json, --pem, --out)
    const { stdout: caJsonOut } = await execFileAsync(
      process.execPath,
      [tty, cliEntry, 'expose', 'lan', 'ca', '--json'],
      { env },
    );
    const caJson = JSON.parse(caJsonOut);
    assert.equal(caJson.filename, 'ai-pier-root-ca.crt');
    assert.equal(caJson.fingerprint, lanStatus.caFingerprint);
    assert.equal(new X509Certificate(caJson.pem).ca, true);

    const { stdout: caPemOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'expose', 'lan', 'ca', '--pem'],
      { env },
    );
    assert.equal(caPemOut.trim(), caJson.pem.trim());

    const exportedCaPath = join(root, 'exported', 'my-ca.crt');
    const { stdout: caOutRes } = await execFileAsync(
      process.execPath,
      [cliEntry, 'expose', 'lan', 'ca', '--out', exportedCaPath, '--json'],
      { env },
    );
    const caSaved = JSON.parse(caOutRes);
    assert.equal(caSaved.savedTo, exportedCaPath);
    assert.equal((await readFile(exportedCaPath, 'utf8')).trim(), caJson.pem.trim());

    // pier status reports suggestedOrigin + lanExposure
    const { stdout: statusOut } = await execFileAsync(process.execPath, [cliEntry, 'status'], {
      env,
    });
    const status = JSON.parse(statusOut);
    assert.equal(status.suggestedOrigin, exposed.origin);
    assert.equal(status.suggestedOriginSource, 'lan-https');
    assert.equal(status.lanExposure.active, true);

    // When bound to a real non-loopback LAN IP, `pier pair-code --command` emits a single copyable line
    if (detectedIp) {
      const { stdout: cmdOut } = await execFileAsync(
        process.execPath,
        [cliEntry, 'pair-code', '--command'],
        { env },
      );
      const line = cmdOut.trim();
      assert.ok(line.startsWith(`pier connect --hub ${exposed.origin} --pair `));
      assert.ok(line.includes(` --pin ${exposed.pin}`));
    }

    // Disable LAN HTTPS via CLI
    const { stdout: offOut } = await execFileAsync(
      process.execPath,
      [tty, cliEntry, 'expose', 'lan', 'off', '--json'],
      { env },
    );
    const offData = JSON.parse(offOut);
    assert.equal(offData.enabled, false);
    assert.equal(offData.active, false);
  },
);

test(
  'Playwright Web UI: loopback guard blocks 127.0.0.1, one-click LAN HTTPS enables & generates pinned command across desktop/mobile and light/dark themes',
  { timeout: 45_000 },
  async (t) => {
    const detectedIp = detectLanIpv4();
    if (!detectedIp) {
      t.skip('No non-loopback LAN IPv4 available on this host for browser LAN HTTPS test');
      return;
    }

    const root = await mkdtemp(join(tmpdir(), 'pier-lan-web-'));
    const stateDir = join(root, 'state');
    await mkdir(stateDir, { mode: 0o700 });

    const tlsPort = await freePort(detectedIp);
    let hubListenPort = 0;
    const lanTls = new LanTlsManager({
      stateDir,
      defaultPort: tlsPort,
      getTargetPort: () => hubListenPort,
      detectIp: () => detectedIp,
    });
    const journal = new SendJournal(stateDir);
    const store = new DevicesStore(stateDir, 'web-lan-hub');
    const hub = new DeviceHub(store, createHubPublicPinResolver({ lanTls }));
    const service = new FederatedService([], () => true, hub, journal);
    const app = buildServer({
      service,
      journal,
      hub,
      lanTls,
      webRoot,
      policy: {
        resolvePrincipal: (req) =>
          req.headers.authorization === 'Bearer member'
            ? { role: 'user', id: 'member' }
            : undefined,
      },
    });
    const hubUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === 'object');
    hubListenPort = addr.port;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(async () => {
      await browser.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(12_000);
    await page.goto(`${hubUrl}/?open=1#invite=${journal.issueAccessLink()}`);

    await page.getByRole('button', { name: '设备', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '设备与工作区' });
    await dialog.waitFor();

    // 1. Loopback guard activates when opened on http://127.0.0.1
    const warning = dialog.getByTestId('devices-loopback-warning');
    await warning.waitFor();
    assert.match((await warning.textContent()) ?? '', /127\.0\.0\.1/);

    const pairBtn = dialog.getByRole('button', { name: '生成命令行一键接入码' });
    const inviteBtn = dialog.getByRole('button', { name: '生成设备配对链接' });
    assert.equal(await pairBtn.isDisabled(), true);
    assert.equal(await inviteBtn.isDisabled(), true);

    // This window caches /devices before LAN is enabled in the other window.
    const otherPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    otherPage.setDefaultTimeout(8000);
    await otherPage.clock.install();
    await otherPage.goto(hubUrl + '/#token=' + journal.token);
    await otherPage.getByTestId('command-palette-trigger').waitFor();

    const openGuide = dialog.getByTestId('devices-open-install-guide');
    assert.equal(await openGuide.count(), 0);

    // 2. Click one-click "一键开启局域网 HTTPS 入口"
    await dialog.getByTestId('devices-enable-lan-https').click();
    const originInput = dialog.getByLabel('工作区地址');
    const expectedOrigin = `https://${detectedIp}:${tlsPort}`;
    await dialog.getByTestId('devices-disable-lan-https').waitFor();
    assert.equal(await originInput.inputValue(), expectedOrigin);
    assert.equal(await warning.count(), 0);

    // Devices hands off to the phone tab, with no second certificate guide in the LAN bar.
    assert.equal(await dialog.locator('.lan-ca-guide, .lan-ca-qr').count(), 0);
    await openGuide.click();
    const install = page.getByTestId('install-app-dialog');
    const qr = install.getByTestId('lan-ca-qr');
    await qr.locator('svg').waitFor();
    assert.equal(await dialog.count(), 0);
    const phoneTab = install.getByRole('button', { name: '装到手机' });
    assert.equal(await phoneTab.getAttribute('aria-pressed'), 'true');
    const issued = await qr.locator('details code').textContent();

    await install.getByRole('button', { name: '装到这台电脑' }).click();
    const caGuide = install.getByTestId('install-lan-ca-guide');
    await caGuide.getByTestId('toggle-lan-ca-guide-btn').click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      caGuide.getByTestId('download-lan-ca-btn').click(),
    ]);
    const downloadedPath = await download.path();
    assert.ok(downloadedPath);
    const downloadedCert = new X509Certificate(await readFile(downloadedPath, 'utf8'));
    assert.equal(downloadedCert.ca, true);
    assert.equal(downloadedCert.fingerprint256, lanTls.caCertificate()?.fingerprint);
    const tag = downloadedCert.fingerprint256.replaceAll(':', '').slice(0, 8).toLowerCase();
    const desktopFilename = `ai-pier-root-ca-${tag}.crt`;
    assert.equal(download.suggestedFilename(), desktopFilename);
    await caGuide.getByTestId('lan-ca-download-ok').waitFor();
    assert.ok((await caGuide.getByTestId('lan-ca-cmd-code').innerText()).includes(desktopFilename));
    const noCertificateDetails =
      /SHA-256|指纹|短标识|Local Root CA|pier expose lan ca|(?:[0-9a-f]{2}:){31}[0-9a-f]{2}|\b[0-9a-f]{8}\b/i;
    assert.doesNotMatch(
      (await caGuide.textContent())!.replaceAll(desktopFilename, ''),
      noCertificateDetails,
    );
    await caGuide.getByTestId('lan-ca-picker').click();
    await caGuide.getByTestId('lan-ca-tab-windows').click();
    await caGuide.getByTestId('lan-ca-steps-windows').waitFor();
    await caGuide.getByTestId('lan-ca-picker').click();
    await caGuide.getByTestId('lan-ca-tab-macos').click();
    await caGuide.getByTestId('copy-lan-ca-cmd-btn').waitFor();

    // An unauthenticated phone can download the exact same CA without contacting the TLS origin.
    await phoneTab.click();
    await qr.locator('summary').click();
    const url = new URL(await qr.locator('details code').innerText());
    assert.equal(url.href, issued);
    assert.equal(url.hostname, detectedIp);
    assert.equal(url.protocol, 'http:');
    assert.doesNotMatch(await qr.innerText(), noCertificateDetails);
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      userAgent: 'Mozilla/5.0 (Linux; Android 14; HONOR) MicroMessenger/8',
    });
    phone.setDefaultTimeout(5000);
    await phone.goto(url.href);
    await phone.locator('#embedded').waitFor();
    assert.equal(await phone.locator('#term').textContent(), '从存储设备安装');
    assert.equal(
      await phone.locator('#workspace').getAttribute('href'),
      `${expectedOrigin}/?install=1`,
    );
    await phone.locator('#copy-link').click();
    assert.equal(await phone.locator('#copy-link').textContent(), '已复制');
    const picker = phone.locator('#device');
    assert.equal(await picker.innerText(), '华为 / 荣耀 ▾');
    assert.equal(await phone.locator('nav').isVisible(), false);
    assert.doesNotMatch(await phone.locator('body').innerText(), noCertificateDetails);
    await phone.evaluate(() => {
      document.addEventListener('copy', () => {
        const input = document.activeElement as HTMLTextAreaElement;
        document.body.dataset.copied = input.value.slice(input.selectionStart, input.selectionEnd);
      });
    });
    await phone.locator('#copy-term').click();
    assert.equal(await phone.locator('body').getAttribute('data-copied'), '从存储设备安装');
    const [alternate] = await Promise.all([
      phone.waitForEvent('download'),
      phone.locator('#android a[href$=".cer"]').click(),
    ]);
    assert.equal(alternate.suggestedFilename(), 'ai-pier-root-ca.cer');
    assert.deepEqual(await readFile(await alternate.path()), downloadedCert.raw);
    assert.equal(await phone.locator('nav button').count(), 7);
    for (const colorScheme of ['light', 'dark'] as const) {
      await phone.emulateMedia({ colorScheme });
      for (const width of [320, 390, 430]) {
        await phone.setViewportSize({ width, height: 844 });
        for (const id of ['ios', 'xiaomi', 'huawei', 'oppo', 'vivo', 'samsung', 'stock']) {
          await picker.click();
          assert.equal(await phone.locator('nav button:visible').count(), 7);
          assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), width);
          await phone.locator('[data-id="' + id + '"]').click();
          assert.equal(await picker.getAttribute('aria-expanded'), 'false');
          assert.equal(await phone.locator('section:visible').count(), 3);
          if (id !== 'ios') {
            assert.equal(
              await phone.locator('#term').innerText(),
              id === 'huawei' ? '从存储设备安装' : 'CA 证书',
            );
          }
          assert.ok(await phone.locator(id === 'ios' ? '#ios' : '#android').isVisible());
          assert.equal(
            await phone.evaluate(() => document.documentElement.scrollWidth - innerWidth),
            0,
            id + width + colorScheme,
          );
        }
      }
    }
    assert.equal(await phone.locator('#ios a[download]').count(), 0);
    const [mobileDownload] = await Promise.all([
      phone.waitForEvent('download'),
      phone.locator('#android a.primary').click(),
    ]);
    assert.equal(mobileDownload.suggestedFilename(), 'ai-pier-root-ca.crt');
    const mobileCa = new X509Certificate(await readFile(await mobileDownload.path()));
    assert.equal(mobileCa.fingerprint256, downloadedCert.fingerprint256);
    await phone.close();

    const iphone = await browser.newPage({
      userAgent: 'iPhone Safari/604.1',
      viewport: { width: 320, height: 640 },
    });
    await iphone.goto(url.href + '/');
    assert.ok(await iphone.locator('#ios').isVisible());
    assert.equal(await iphone.locator('#device').innerText(), 'iPhone ▾');
    assert.match(await iphone.locator('#ios').innerText(), /必做 · 容易漏/);
    assert.equal(await iphone.locator('#workspace').innerText(), '已完成，打开 AI Pier 工作区 →');
    assert.equal(await iphone.locator('#embedded').isVisible(), false);
    const [profile] = await Promise.all([
      iphone.waitForEvent('download'),
      iphone.locator('#ios a.primary').click(),
    ]);
    assert.equal(profile.suggestedFilename(), 'ai-pier-root-ca.mobileconfig');
    const xml = await readFile(await profile.path(), 'utf8');
    const data = await iphone.evaluate(
      (value) =>
        new DOMParser()
          .parseFromString(value, 'application/xml')
          .querySelector('plist > dict > array > dict > data')?.textContent,
      xml,
    );
    assert.ok(data);
    assert.deepEqual(Buffer.from(data, 'base64'), downloadedCert.raw);
    await iphone.close();
    await install.getByRole('button', { name: '关闭', exact: true }).click();
    await install.waitFor({ state: 'detached' });

    // Manual mode must refresh stale /devices even without opening the Devices dialog.
    let generated = 0;
    otherPage.on('request', (request) => {
      if (request.url().endsWith('/lan-exposure/ca-download') && request.method() === 'POST')
        generated++;
    });
    await otherPage.keyboard.press('Control+k');
    await Promise.all([
      otherPage.waitForResponse(hubUrl + '/api/devices'),
      otherPage.locator('[data-command-id="install-guide"]').click(),
    ]);
    const control = otherPage.getByTestId('install-app-dialog');
    const desktopTarget = control.getByRole('button', { name: '装到这台电脑' });
    const phoneTarget = control.getByRole('button', { name: '装到手机' });
    await desktopTarget.waitFor();
    assert.equal(await control.getAttribute('data-status'), 'manual');
    assert.equal(await desktopTarget.getAttribute('aria-pressed'), 'true');
    assert.equal(await control.getByTestId('download-lan-ca-btn').count(), 0);
    await control.getByTestId('toggle-lan-ca-guide-btn').click();
    await control.getByTestId('download-lan-ca-btn').waitFor();
    assert.equal(generated, 0);
    await phoneTarget.click();
    const guideQr = control.getByTestId('lan-ca-qr');
    await guideQr.locator('svg').waitFor();
    assert.equal(generated, 1);
    assert.equal(await control.getByTestId('download-lan-ca-btn').isVisible(), false);
    assert.equal(await guideQr.locator('details code').isVisible(), false);
    assert.match(await guideQr.innerText(), /180 秒有效/);
    assert.doesNotMatch(
      (await control.textContent())!.replaceAll(desktopFilename, ''),
      noCertificateDetails,
    );
    const firstUrl = await guideQr.locator('details code').textContent();
    assert.ok(firstUrl);
    await desktopTarget.click();
    assert.equal(await guideQr.count(), 1);
    assert.equal(await guideQr.isVisible(), false);
    await phoneTarget.click();
    await guideQr.locator('svg').waitFor();
    assert.equal(await guideQr.locator('details code').textContent(), firstUrl);
    assert.equal(generated, 1);

    await guideQr.getByRole('button', { name: '刷新' }).click();
    await guideQr
      .locator('details code')
      .filter({ hasNotText: firstUrl })
      .waitFor({ state: 'attached' });
    const refreshedUrl = await guideQr.locator('details code').textContent();
    assert.notEqual(refreshedUrl, firstUrl);
    assert.equal(generated, 2);
    await guideQr.locator('summary').click();
    for (const width of [1440, 390]) {
      await otherPage.setViewportSize({ width, height: 844 });
      for (const theme of ['light', 'dark']) {
        await otherPage.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        assert.ok(
          await control.evaluate((el) => {
            const body = el.querySelector('.pwa-install-control')!;
            return (
              el.scrollWidth === el.clientWidth &&
              body.scrollWidth === body.clientWidth &&
              document.documentElement.scrollWidth === innerWidth
            );
          }),
        );
        assert.equal(
          await guideQr.evaluate(
            (el) =>
              el.querySelector('.lan-ca-qr-steps')!.getBoundingClientRect().top >=
              el.querySelector('svg')!.getBoundingClientRect().bottom,
          ),
          width === 390,
        );
      }
    }
    await otherPage.setViewportSize({ width: 1440, height: 900 });
    await desktopTarget.click();
    assert.equal(await guideQr.isVisible(), false);
    await control.getByTestId('download-lan-ca-btn').waitFor();
    await otherPage.evaluate(() => {
      window.dispatchEvent(
        Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
          prompt: async () => {},
          userChoice: Promise.resolve({ outcome: 'dismissed' }),
        }),
      );
    });
    await control.getByTestId('install-pwa-btn').waitFor();
    await phoneTarget.waitFor();
    await otherPage.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
    await control.getByText(/此设备已安装 AI Pier/).waitFor();
    await control.getByTestId('toggle-lan-ca-guide-btn').click();
    await control.getByTestId('download-lan-ca-btn').waitFor();
    await phoneTarget.click();
    await guideQr.locator('svg').waitFor();
    assert.equal(generated, 2);
    await otherPage.keyboard.press('Escape');
    await control.waitFor({ state: 'detached' });
    await otherPage.keyboard.press('Control+k');
    await otherPage.getByTestId('command-palette-search').fill('装到手机');
    await otherPage.locator('[data-command-id="install-guide"]').click();
    await guideQr.locator('svg').waitFor();
    assert.notEqual(await guideQr.locator('details code').textContent(), refreshedUrl);
    assert.equal(generated, 3);

    await t.test(
      'a failed devices refetch and recovery preserve the hidden phone QR link',
      async () => {
        const originalUrl = await guideQr.locator('details code').textContent();
        assert.ok(originalUrl);
        const issuedBefore = generated;
        await desktopTarget.click();
        const devicesUrl = hubUrl + '/api/devices';
        const refetchDevices = async () => {
          // Revisit the tab after the workspace query's 1.5s freshness window.
          await otherPage.clock.fastForward(2000);
          const response = otherPage.waitForResponse(devicesUrl);
          await otherPage.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
          return (await response).status();
        };
        await otherPage.route(devicesUrl, (route) => route.fulfill({ status: 500 }), { times: 1 });
        assert.equal(await refetchDevices(), 500);
        await phoneTarget.waitFor({ state: 'detached' });
        assert.equal(await guideQr.count(), 1);
        assert.equal(await refetchDevices(), 200);
        await phoneTarget.waitFor();
        await guideQr.locator('svg').waitFor({ state: 'attached' });
        assert.equal(generated, issuedBefore);
        assert.equal((await otherPage.request.get(originalUrl)).status(), 200);
        await phoneTarget.click();
        await guideQr.locator('svg').waitFor();
        assert.equal(await guideQr.locator('details code').textContent(), originalUrl);
        assert.equal(generated, issuedBefore);
      },
    );

    await otherPage.close();

    const member = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await member.goto(hubUrl + '/#token=member');
    await member.getByTestId('mobile-tab-more').click();
    const guideEntry = member.getByTestId('mobile-install-guide-btn');
    await guideEntry.getByText('添加到主屏幕', { exact: true }).waitFor();
    await member.evaluate(() => {
      window.dispatchEvent(
        Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
          prompt: async () => {
            document.body.dataset.prompted = 'yes';
          },
          userChoice: Promise.resolve({ outcome: 'dismissed' }),
        }),
      );
    });
    await guideEntry.click();
    const sheet = member.getByTestId('install-app-dialog');
    await sheet.getByTestId('install-pwa-btn').click();
    await sheet.getByText(/已取消安装/).waitFor();
    await sheet.getByRole('button', { name: '关闭' }).click();
    assert.equal(await member.locator('body').getAttribute('data-prompted'), 'yes');
    assert.equal(await guideEntry.locator('strong').innerText(), '添加到主屏幕');
    assert.doesNotMatch(await guideEntry.innerText(), /证书|授权/);
    await guideEntry.click();
    await sheet.waitFor();
    assert.equal(await member.getByTestId('toggle-lan-ca-guide-btn').count(), 0);
    assert.equal(await member.getByText('装到手机', { exact: true }).count(), 0);
    await member.close();

    await page.getByRole('button', { name: '设备', exact: true }).click();
    const suggestedHint = dialog.getByTestId('devices-suggested-origin');
    await suggestedHint.waitFor();
    assert.match(
      (await suggestedHint.textContent()) ?? '',
      /已启用局域网 HTTPS 入口（自动附带证书指纹）/,
    );
    assert.equal(await pairBtn.isDisabled(), false);
    assert.equal(await inviteBtn.isDisabled(), false);

    // 3. Generate one-click pair command with --pin
    await pairBtn.click();
    const cmdBox = dialog.getByTestId('devices-pair-command-box');
    await cmdBox.waitFor();
    const cmdValue = await dialog.getByLabel('命令行一键接入命令').inputValue();
    assert.ok(cmdValue.startsWith(`pier connect --hub ${expectedOrigin} --pair `));
    assert.match(cmdValue, / --pin [A-Za-z0-9_-]{43}$/);
    await dialog.getByTestId('devices-copy-pair-cmd').waitFor();

    // 4. Verify zero horizontal overflow and zero native <select> across Desktop 1440px & Mobile 390px, Light & Dark
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
      }, theme);
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(viewport);
        const metrics = await page.evaluate(() => {
          const dlg = document.querySelector<HTMLElement>('.devices-panel');
          return {
            docOverflow:
              document.documentElement.scrollWidth - document.documentElement.clientWidth,
            dialogOverflow: dlg ? dlg.scrollWidth - dlg.clientWidth : -1,
            nativeSelectCount: dlg ? dlg.querySelectorAll('select').length : -1,
          };
        });
        assert.ok(
          metrics.docOverflow <= 1,
          `doc overflow (${theme} ${viewport.width}px): ${metrics.docOverflow}`,
        );
        assert.ok(
          metrics.dialogOverflow <= 1,
          `dialog overflow (${theme} ${viewport.width}px): ${metrics.dialogOverflow}`,
        );
        assert.equal(metrics.nativeSelectCount, 0);
      }
    }
  },
);
