import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  artifactLimits,
  classifyArtifactMetadata,
  classifyFileLinkIcon,
  formatFileLinkLabel,
  parseFileLink,
  type Message,
} from '../src/index.ts';
import {
  extractFileUrlsFromText,
  extractSessionArtifactReferences,
  normalizeArtifactPathInput,
  readSessionArtifactFile,
} from '../src/artifact.ts';

function buildMinimalPdf(title = 'Pier PDF Fixture'): Buffer {
  const safeTitle = title.replace(/[()\\]/g, '');
  const stream = `BT /F1 16 Tf 48 720 Td (${safeTitle}) Tj ET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'ascii'));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, 'ascii');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

test('parseFileLink supports POSIX and Windows bare absolute paths with line anchors and rejects unsafe/web routes', () => {
  // POSIX bare absolute paths
  assert.deepEqual(parseFileLink('/data00/home/dev/report.html'), {
    path: '/data00/home/dev/report.html',
    name: 'report.html',
    rawHref: '/data00/home/dev/report.html',
  });
  assert.deepEqual(parseFileLink('/Users/alice/foo/bar.md#L10-L20'), {
    path: '/Users/alice/foo/bar.md',
    name: 'bar.md',
    startLine: 10,
    endLine: 20,
    rawHref: '/Users/alice/foo/bar.md#L10-L20',
  });
  assert.deepEqual(parseFileLink('/tmp/out.ts:42'), {
    path: '/tmp/out.ts',
    name: 'out.ts',
    startLine: 42,
    rawHref: '/tmp/out.ts:42',
  });
  assert.deepEqual(parseFileLink('/tmp/out.ts:42:8'), {
    path: '/tmp/out.ts',
    name: 'out.ts',
    startLine: 42,
    rawHref: '/tmp/out.ts:42:8',
  });
  assert.deepEqual(parseFileLink('/tmp/out.ts:20-12'), {
    path: '/tmp/out.ts',
    name: 'out.ts',
    startLine: 12,
    endLine: 20,
    rawHref: '/tmp/out.ts:20-12',
  });
  assert.deepEqual(parseFileLink('/project/Dockerfile'), {
    path: '/project/Dockerfile',
    name: 'Dockerfile',
    rawHref: '/project/Dockerfile',
  });
  assert.deepEqual(parseFileLink('/custom/reports/summary.pdf'), {
    path: '/custom/reports/summary.pdf',
    name: 'summary.pdf',
    rawHref: '/custom/reports/summary.pdf',
  });
  assert.deepEqual(parseFileLink('/tmp/my%20docs/report.pdf'), {
    path: '/tmp/my docs/report.pdf',
    name: 'report.pdf',
    rawHref: '/tmp/my%20docs/report.pdf',
  });

  // Windows bare absolute paths
  assert.deepEqual(parseFileLink('C:/Users/dev/report.pdf'), {
    path: 'C:/Users/dev/report.pdf',
    name: 'report.pdf',
    rawHref: 'C:/Users/dev/report.pdf',
  });
  assert.deepEqual(parseFileLink('C:\\Users\\dev\\app.ts#L5'), {
    path: 'C:/Users/dev/app.ts',
    name: 'app.ts',
    startLine: 5,
    rawHref: 'C:\\Users\\dev\\app.ts#L5',
  });
  assert.deepEqual(parseFileLink('D:\\work\\service.ts:18:4'), {
    path: 'D:/work/service.ts',
    name: 'service.ts',
    startLine: 18,
    rawHref: 'D:\\work\\service.ts:18:4',
  });

  // file:// URIs remain supported including :line:col
  assert.deepEqual(parseFileLink('file:///tmp/app.ts:42:8'), {
    path: '/tmp/app.ts',
    name: 'app.ts',
    startLine: 42,
    rawHref: 'file:///tmp/app.ts:42:8',
  });

  // Unified classification metadata & formatting
  assert.equal(classifyFileLinkIcon('decision.pdf'), 'pdf');
  assert.equal(classifyFileLinkIcon('REPORT.PDF'), 'pdf');
  assert.equal(classifyFileLinkIcon('index.html'), 'html');
  assert.equal(classifyFileLinkIcon('appendix.md'), 'markdown');
  assert.equal(classifyFileLinkIcon('Dockerfile'), 'code');
  assert.equal(classifyArtifactMetadata('/tmp/decision.pdf').kind, 'pdf');
  assert.equal(classifyArtifactMetadata('/tmp/decision.pdf').mimeType, 'application/pdf');
  assert.equal(classifyArtifactMetadata('/tmp/decision.pdf').maxBytes, artifactLimits.pdfBytes);
  assert.equal(classifyArtifactMetadata('/tmp/Dockerfile').language, 'dockerfile');
  assert.equal(formatFileLinkLabel({ name: 'out.ts', startLine: 42 }), 'out.ts:42');

  // Strict rejections: protocol-relative, web schemes, web routes, relative paths, roots, traversal, NUL
  for (const rejected of [
    '',
    '   ',
    '/',
    'C:/',
    'C:\\',
    'C:relative.txt',
    '//evil.example/report.pdf',
    '\\\\server\\share\\report.pdf',
    'https://example.com/report.pdf',
    'http://localhost:3000/report.html',
    'mailto:dev@example.com',
    'javascript:alert(1)',
    'data:application/pdf;base64,JVBERi0=',
    '/settings',
    '/login',
    '/index.html',
    '/api/sessions',
    '/api/v1.0',
    '/docs/getting-started',
    '/tmp/report.pdf?download=1',
    '/tmp/report.md#overview',
    './relative/report.md',
    '../parent/report.md',
    'relative/report.md',
    '/tmp/../etc/passwd',
    '/tmp/a/%2e%2e/etc/passwd',
    'file:///tmp/a/../etc/passwd',
    'C:\\Users\\dev\\..\\secret.txt',
    '/tmp/bad\0.pdf',
    '/tmp/bad%00.pdf',
  ]) {
    assert.equal(parseFileLink(rejected), undefined, `expected rejected: ${rejected}`);
  }
});

test('extractFileUrlsFromText uses CommonMark/GFM AST identically to react-markdown (refs, escaped parens, multiline, spaces, code exclusions)', () => {
  const markdown = [
    '[查看交互式调研报告](/data00/home/dev/research/report.html) · [PDF 决策版](/data00/home/dev/research/report.pdf) · [完整技术附录](/data00/home/dev/research/appendix.md)',
    '',
    'Reference link: [报告][r] and shortcut [short-doc].',
    '',
    '[r]: /tmp/ref-report.pdf',
    '[short-doc]: /tmp/shortcut-notes.md',
    '[unused-def]: /tmp/must-not-be-extracted.pdf',
    '',
    'Escaped parens: [报告](/tmp/a\\(1\\).pdf)',
    'Multiline escaped parens: [跨行括号报告](\n/tmp/nl-paren\\(1\\).pdf)',
    'Multiline ref def: [跨行引用][nl-ref]',
    '',
    '[nl-ref]:\n  /tmp/nl-ref\\(2\\).pdf',
    'Balanced parens with title: [PDF](/tmp/exports/report(v2).pdf "Decision PDF")',
    'Angle-bracket spaces: [Notes](</tmp/my docs/notes.md#L1-L5>)',
    'Multiline link: [查看\n跨行调研报告](/tmp/multiline.html)',
    'Codex line: [Impl](/tmp/src/app.ts:42:8) and [Range](/tmp/src/lib.ts:10-20)',
    'Windows: [WinPDF](C:/Users/dev/report.pdf) and [WinTS](C:\\\\Users\\\\dev\\\\app.ts#L5)',
    'Autolink: <file:///tmp/autolink.md> and bare: file:///tmp/legacy.md#L3.',
    'Code exclusions: `file:///tmp/inline-code.md` and `[nope](/tmp/inline-code.pdf)`.',
    '',
    '```markdown',
    '[fenced](/tmp/fenced-only.pdf)',
    'file:///tmp/fenced-only.md',
    '```',
    '',
    'Ignored: [Settings](/settings) [API](/api/sessions) [Proto](//evil.example/a.pdf) [Web](https://example.com/a.pdf) [Rel](./local.md) [Trav](/tmp/../etc/passwd)',
  ].join('\n');

  const extracted = extractFileUrlsFromText(markdown);
  assert.deepEqual(
    extracted.sort(),
    [
      '/data00/home/dev/research/appendix.md',
      '/data00/home/dev/research/report.html',
      '/data00/home/dev/research/report.pdf',
      '/tmp/a(1).pdf',
      '/tmp/autolink.md',
      '/tmp/exports/report(v2).pdf',
      '/tmp/legacy.md',
      '/tmp/multiline.html',
      '/tmp/my docs/notes.md',
      '/tmp/nl-paren(1).pdf',
      '/tmp/nl-ref(2).pdf',
      '/tmp/ref-report.pdf',
      '/tmp/shortcut-notes.md',
      '/tmp/src/app.ts',
      '/tmp/src/lib.ts',
      'C:/Users/dev/app.ts',
      'C:/Users/dev/report.pdf',
    ].sort(),
  );

  // User and provisional messages must NEVER enter the artifact reference whitelist
  const messages: Message[] = [
    { id: 'u1', role: 'user', text: 'Read [secret](/tmp/user-injected.pdf)' },
    {
      id: 'a-prov',
      role: 'assistant',
      provisional: true,
      text: 'Draft [tmp](/tmp/provisional-only.pdf)',
    },
    { id: 'a1', role: 'assistant', text: 'Final [PDF](/tmp/assistant-final.pdf)' },
  ];
  assert.deepEqual(extractSessionArtifactReferences(messages), ['/tmp/assistant-final.pdf']);

  // normalizeArtifactPathInput strips #L and :line / :line:col / :line-endLine consistently
  assert.equal(normalizeArtifactPathInput('/tmp/out.ts:42'), '/tmp/out.ts');
  assert.equal(normalizeArtifactPathInput('/tmp/out.ts:42:8'), '/tmp/out.ts');
  assert.equal(normalizeArtifactPathInput('/tmp/out.ts:10-20'), '/tmp/out.ts');
  assert.equal(normalizeArtifactPathInput('/tmp/out.ts#L10-L20'), '/tmp/out.ts');
  assert.equal(normalizeArtifactPathInput('file:///tmp/my%20docs/out.pdf'), '/tmp/my docs/out.pdf');
  assert.equal(normalizeArtifactPathInput('C:\\Users\\dev\\app.ts#L5'), 'C:/Users/dev/app.ts');

  for (const invalid of [
    '',
    '/',
    'C:/',
    '//evil.example/a.pdf',
    'relative/file.pdf',
    '/tmp/../etc/passwd',
    '/tmp/a.pdf\0',
    '/tmp/a.md#section',
  ]) {
    assert.throws(
      () => normalizeArtifactPathInput(invalid),
      { status: 400, code: 'invalid_artifact_path' },
      `expected 400 for ${invalid}`,
    );
  }
});

test('readSessionArtifactFile serves valid PDF artifacts and enforces magic, size, whitelist & blacklist checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-pdf-artifact-unit-'));
  const sshDir = join(dir, '.ssh');
  await mkdir(sshDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validPdf = join(dir, 'decision-report.pdf');
  const forgedPdf = join(dir, 'forged.pdf');
  const hugePdf = join(dir, 'huge.pdf');
  const unreferencedPdf = join(dir, 'unreferenced.pdf');
  const envFile = join(dir, '.env');
  const sshKey = join(sshDir, 'id_rsa');
  const symlinkToEnv = join(dir, 'innocent.pdf');

  const pdfBytes = buildMinimalPdf('Executive Decision Brief');
  await Promise.all([
    writeFile(validPdf, pdfBytes),
    writeFile(forgedPdf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02])),
    writeFile(
      hugePdf,
      Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(artifactLimits.pdfBytes, 0x20)]),
    ),
    writeFile(unreferencedPdf, pdfBytes),
    writeFile(envFile, 'SECRET=1'),
    writeFile(sshKey, '-----BEGIN OPENSSH PRIVATE KEY-----'),
  ]);
  await symlink(envFile, symlinkToEnv);

  const refs = extractSessionArtifactReferences([
    {
      id: 'a1',
      role: 'assistant',
      text: [
        `[PDF 决策版](${validPdf})`,
        `[Forged](${forgedPdf})`,
        `[Huge](${hugePdf})`,
        `[Env](${envFile})`,
        `[Key](${sshKey})`,
        `[Sym](${symlinkToEnv})`,
      ].join('\n'),
    },
  ]);

  const artifact = await readSessionArtifactFile(validPdf, refs);
  assert.equal(artifact.kind, 'pdf');
  assert.equal(artifact.mimeType, 'application/pdf');
  assert.equal(artifact.name, 'decision-report.pdf');
  assert.equal(artifact.size, pdfBytes.length);
  assert.equal(artifact.dataBase64, pdfBytes.toString('base64'));
  assert.equal(artifact.content, undefined);

  await assert.rejects(() => readSessionArtifactFile(forgedPdf, refs), {
    status: 415,
    code: 'artifact_invalid_pdf',
  });
  await assert.rejects(() => readSessionArtifactFile(hugePdf, refs), {
    status: 413,
    code: 'artifact_too_large',
  });
  await assert.rejects(() => readSessionArtifactFile(unreferencedPdf, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  for (const sensitive of [envFile, sshKey, symlinkToEnv]) {
    await assert.rejects(() => readSessionArtifactFile(sensitive, refs), {
      status: 403,
      code: 'artifact_forbidden',
    });
  }
});
