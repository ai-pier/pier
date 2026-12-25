import assert from 'node:assert/strict';
import test from 'node:test';
import { artifactLimits } from '../packages/core/src/index.ts';
import { extractFileUrlsFromText } from '../packages/core/src/artifact.ts';
import { sessionArtifactSchema } from '../apps/daemon/src/federated-service.ts';
import { normalizeMath } from '../packages/react/src/flow/rich-content/math.ts';

test('Federated sessionArtifactSchema enforces per-kind bounds, UTF-8/Base64 exact byte length, and canonical Base64', () => {
  const mdText = '# 你好世界\n';
  const mdBytes = Buffer.byteLength(mdText, 'utf8');
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/notes.md',
      name: 'notes.md',
      kind: 'markdown',
      mimeType: 'text/markdown',
      language: 'markdown',
      size: mdBytes,
      content: mdText,
    }).success,
    true,
  );

  const pdfPayload = Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii');
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/report.pdf',
      name: 'report.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: pdfPayload.byteLength,
      dataBase64: pdfPayload.toString('base64'),
    }).success,
    true,
  );

  const pngPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/chart.png',
      name: 'chart.png',
      kind: 'image',
      mimeType: 'image/png',
      size: pngPayload.byteLength,
      dataBase64: pngPayload.toString('base64'),
    }).success,
    true,
  );

  // Multibyte UTF-8: JS string length (700_000) < 2 MiB, but UTF-8 byteLength (2_100_000) > 2 MiB -> REJECTED!
  const multibyteOverLimit = '中'.repeat(700_000);
  assert.ok(multibyteOverLimit.length < artifactLimits.textBytes);
  assert.ok(Buffer.byteLength(multibyteOverLimit, 'utf8') > artifactLimits.textBytes);
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/cjk-huge.txt',
      name: 'cjk-huge.txt',
      kind: 'text',
      mimeType: 'text/plain',
      size: artifactLimits.textBytes,
      content: multibyteOverLimit,
    }).success,
    false,
  );

  // Declared size mismatch against actual UTF-8 byte length -> REJECTED!
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/mismatch.md',
      name: 'mismatch.md',
      kind: 'markdown',
      mimeType: 'text/markdown',
      size: mdText.length, // char count != UTF-8 byte count
      content: mdText,
    }).success,
    false,
  );

  // Declared size mismatch against decoded binary length -> REJECTED!
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/mismatch.pdf',
      name: 'mismatch.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: pdfPayload.byteLength + 1,
      dataBase64: pdfPayload.toString('base64'),
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/mismatch.png',
      name: 'mismatch.png',
      kind: 'image',
      mimeType: 'image/png',
      size: pngPayload.byteLength - 1,
      dataBase64: pngPayload.toString('base64'),
    }).success,
    false,
  );

  // Non-canonical / invalid Base64 payloads -> REJECTED!
  for (const badBase64 of [
    'not base64!!',
    'JVBERi0xLjQK\n',
    'AAA',
    'YR==', // non-zero trailing padding bits (2 pads)
    'AAB=', // non-zero trailing padding bits (1 pad)
    'A===',
    '====',
  ]) {
    assert.equal(
      sessionArtifactSchema.safeParse({
        path: '/tmp/bad-b64.pdf',
        name: 'bad-b64.pdf',
        kind: 'pdf',
        mimeType: 'application/pdf',
        size: 1,
        dataBase64: badBase64,
      }).success,
      false,
      `expected invalid base64 rejected: ${JSON.stringify(badBase64)}`,
    );
  }

  // Max-sized 20 MiB PDF Base64 validates linearly without V8 RegExp stack overflow.
  const fullPdfSize = artifactLimits.pdfBytes;
  const fullPdfBase64 = Buffer.alloc(fullPdfSize, 0x41).toString('base64');
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/full-20mib.pdf',
      name: 'full-20mib.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: fullPdfSize,
      dataBase64: fullPdfBase64,
    }).success,
    true,
  );

  // Oversized text (> 2 MiB), image (> 5 MiB), and PDF (> 20 MiB) -> REJECTED!
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/huge.txt',
      name: 'huge.txt',
      kind: 'text',
      mimeType: 'text/plain',
      size: artifactLimits.textBytes + 1,
      content: 'x',
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/big.png',
      name: 'big.png',
      kind: 'image',
      mimeType: 'image/png',
      size: artifactLimits.imageBytes + 1,
      dataBase64: pngPayload.toString('base64'),
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/huge.pdf',
      name: 'huge.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: artifactLimits.pdfBytes + 1,
      dataBase64: pdfPayload.toString('base64'),
    }).success,
    false,
  );

  // Cross-kind fields & mismatched MIME -> REJECTED!
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.txt',
      name: 'bad.txt',
      kind: 'text',
      mimeType: 'text/plain',
      size: 3,
      dataBase64: 'AAAA',
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.png',
      name: 'bad.png',
      kind: 'image',
      mimeType: 'application/pdf',
      size: pngPayload.byteLength,
      dataBase64: pngPayload.toString('base64'),
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.pdf',
      name: 'bad.pdf',
      kind: 'pdf',
      mimeType: 'text/html',
      size: pdfPayload.byteLength,
      dataBase64: pdfPayload.toString('base64'),
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.pdf',
      name: 'bad.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: pdfPayload.byteLength,
      content: '%PDF-1.4',
      dataBase64: pdfPayload.toString('base64'),
    }).success,
    false,
  );

  // Directory artifact schema: valid root & child payloads
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [
        {
          name: 'src',
          path: '/tmp/repo/src',
          kind: 'directory',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
        {
          name: 'README.md',
          path: '/tmp/repo/README.md',
          kind: 'file',
          size: 42,
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      totalCount: 2,
      truncated: false,
    }).success,
    true,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/repo/src',
      name: 'src',
      kind: 'directory',
      entries: [{ name: 'index.ts', path: '/tmp/repo/src/index.ts', kind: 'file', size: 12 }],
      totalCount: 250,
      truncated: true,
      parentPath: '/tmp/repo',
    }).success,
    true,
  );

  // Directory artifact schema rejections: count/truncated mismatch, >200 cap, extra fields
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'a.txt', path: '/tmp/repo/a.txt', kind: 'file', size: 1 }],
      totalCount: 0,
      truncated: false,
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'a.txt', path: '/tmp/repo/a.txt', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: true,
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'a.txt', path: '/tmp/repo/a.txt', kind: 'file', size: 1 }],
      totalCount: 2,
      truncated: false,
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: Array.from({ length: artifactLimits.directoryEntries + 1 }, (_, i) => ({
        name: `f${i}.txt`,
        path: `/tmp/repo/f${i}.txt`,
        kind: 'file' as const,
        size: 1,
      })),
      totalCount: artifactLimits.directoryEntries + 1,
      truncated: false,
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
      content: 'unexpected',
    }).success,
    false,
  );

  // P1-2: Federated directory schema strictly rejects unsafe paths, names, sensitive paths & invalid parentPath
  const invalidDirectoryPayloads = [
    // Root path
    { path: '/', name: 'root', kind: 'directory', entries: [], totalCount: 0, truncated: false },
    { path: 'C:/', name: 'C', kind: 'directory', entries: [], totalCount: 0, truncated: false },
    // Relative / traversal / control char paths
    {
      path: 'relative/repo',
      name: 'repo',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    {
      path: '/tmp/repo/../other',
      name: 'other',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    {
      path: '/tmp/repo\0bad',
      name: 'repo',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    // Sensitive directory path
    { path: '/etc', name: 'etc', kind: 'directory', entries: [], totalCount: 0, truncated: false },
    {
      path: '/etc/sudoers.d',
      name: 'sudoers.d',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    {
      path: '/tmp/repo/.ssh',
      name: '.ssh',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    // Invalid parentPath (equal to path, non-ancestor, prefix collision, sensitive, traversal)
    {
      path: '/tmp/repo/sub',
      name: 'sub',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
      parentPath: '/tmp/repo/sub',
    },
    {
      path: '/tmp/repo/sub',
      name: 'sub',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
      parentPath: '/tmp/other',
    },
    {
      path: '/tmp/repo-extra/sub',
      name: 'sub',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
      parentPath: '/tmp/repo',
    },
    {
      path: '/tmp/repo/sub',
      name: 'sub',
      kind: 'directory',
      entries: [],
      totalCount: 0,
      truncated: false,
      parentPath: '/etc',
    },
    // Invalid entry.name (multi-segment, dot/dotdot, backslash, control char)
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'a/b', path: '/tmp/repo/a/b', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: '..', path: '/tmp/repo/a', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: '.', path: '/tmp/repo/a', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'a\\b', path: '/tmp/repo/a', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'bad\nname', path: '/tmp/repo/a', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    // Invalid entry.path (sensitive, traversal, relative)
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'env', path: '/tmp/repo/.env', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'cfg', path: '/tmp/repo/.git/config', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'passwd', path: '/etc/passwd', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'x', path: '/tmp/repo/../x', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
    {
      path: '/tmp/repo',
      name: 'repo',
      kind: 'directory',
      entries: [{ name: 'x', path: 'relative/x', kind: 'file', size: 1 }],
      totalCount: 1,
      truncated: false,
    },
  ];
  for (const bad of invalidDirectoryPayloads) {
    assert.equal(
      sessionArtifactSchema.safeParse(bad).success,
      false,
      `expected federated directory schema rejection: ${JSON.stringify(bad)}`,
    );
  }
});

test('normalizeMath preserves multiline and escaped-paren CommonMark link destinations identically to backend AST extraction', () => {
  const source = [
    '公式 \\(x^2 + 1\\) 正常渲染，但跨行转义括号路径不可被破坏：',
    '[报告](\n/tmp/a\\(1\\).pdf)',
    '[带空格报告](\n  </tmp/my docs/b\\(2\\).pdf>)',
    '[引用报告][r1]',
    '',
    '[r1]:\n  /tmp/ref\\(3\\).pdf',
  ].join('\n');

  const normalized = normalizeMath(source);
  // Real LaTeX math in prose is normalized to $...$
  assert.match(normalized, /\$x\^2 \+ 1\$/);
  // Link destinations (including newline before destination) keep \(...\) intact, never mangled to $...$
  assert.ok(normalized.includes('/tmp/a\\(1\\).pdf'), `mangled inline dest: ${normalized}`);
  assert.ok(
    normalized.includes('</tmp/my docs/b\\(2\\).pdf>'),
    `mangled angle dest: ${normalized}`,
  );
  assert.ok(normalized.includes('/tmp/ref\\(3\\).pdf'), `mangled ref def dest: ${normalized}`);

  // Backend AST extracts identical paths from BOTH raw source and normalizeMath output
  const expected = ['/tmp/a(1).pdf', '/tmp/my docs/b(2).pdf', '/tmp/ref(3).pdf'];
  assert.deepEqual(extractFileUrlsFromText(source).sort(), expected);
  assert.deepEqual(extractFileUrlsFromText(normalized).sort(), expected);
});
