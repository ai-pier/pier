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
