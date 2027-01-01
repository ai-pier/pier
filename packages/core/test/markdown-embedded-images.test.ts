import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { type Adapter, type Message, type NativeSession } from '../src/index.ts';
import { extractSessionArtifactReferences, readSessionArtifactFile } from '../src/artifact.ts';
import { PierService } from '../src/service.ts';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
  'base64',
);

const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

test('readSessionArtifactFile authorizes 1-hop raster images embedded in session-referenced Markdown across symlinks, relative paths, and carousel fences while blocking all escapes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-md-embedded-img-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Simulate /home -> /srv/home parent directory symlink
  const realHome = join(root, 'real-home');
  const aliasHome = join(root, 'alias-home');
  const docDirReal = join(realHome, 'docs', 'design-a');
  const subAssetsReal = join(docDirReal, 'assets');
  const siblingPrefixReal = join(realHome, 'docs', 'design-a-other');
  const outsideDir = join(realHome, 'outside');
  const sensitiveSubdir = join(docDirReal, '.ssh');

  await Promise.all([
    mkdir(subAssetsReal, { recursive: true }),
    mkdir(siblingPrefixReal, { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
    mkdir(sensitiveSubdir, { recursive: true }),
  ]);
  await symlink(realHome, aliasHome);

  const aliasDocDir = join(aliasHome, 'docs', 'design-a');
  const sameDirPngAlias = join(aliasDocDir, 'hero.png');
  const sameDirJpgReal = join(docDirReal, 'before.jpg');
  const sameDirJpgAlias = join(aliasDocDir, 'before.jpg');
  const relativePngReal = join(subAssetsReal, 'diagram.png');
  const carouselPngReal = join(docDirReal, 'slide-2.png');
  const carouselPngAlias = join(aliasDocDir, 'slide-2.png');
  const undeclaredPngReal = join(docDirReal, 'undeclared.png');
  const siblingSecretPng = join(siblingPrefixReal, 'leak.png');
  const outsidePng = join(outsideDir, 'outside.png');
  const escapingLinkPng = join(docDirReal, 'escape-link.png');
  const nonImageTxt = join(docDirReal, 'notes.txt');
  const secondMd = join(docDirReal, 'nested.md');
  const secondMdOnlyPng = join(docDirReal, 'hop2-only.png');
  const evilSvg = join(docDirReal, 'vector.svg');
  const fakePng = join(docDirReal, 'fake.png');
  const sensitivePng = join(sensitiveSubdir, 'id_rsa.png');
  const envFile = join(docDirReal, '.env');
  const broadTmpMd = join(tmpdir(), `pier-broad-md-${Date.now()}.md`);
  const broadTmpPng = join(tmpdir(), `pier-broad-img-${Date.now()}.png`);
  t.after(async () => {
    await Promise.all([rm(broadTmpMd, { force: true }), rm(broadTmpPng, { force: true })]);
  });

  const mdContent = [
    '# Design Doc',
    '',
    `![Hero](${sameDirPngAlias})`,
    `![Before](file://${sameDirJpgAlias})`,
    '![Relative Diagram](./assets/diagram.png)',
    '',
    '````carousel',
    `![Slide 1](${sameDirPngAlias})`,
    '<!-- slide -->',
    `![Slide 2](${carouselPngAlias})`,
    '````',
    '',
    // Malicious / disallowed targets declared inside the Markdown document:
    '![Traversal](../outside/outside.png)',
    `![Absolute Outside](${outsidePng})`,
    `![Sibling Prefix](${siblingSecretPng})`,
    `![Escaping Symlink](${escapingLinkPng})`,
    '![Sensitive](./.ssh/id_rsa.png)',
    '![SVG](./vector.svg)',
    '![Fake PNG](./fake.png)',
    '[Notes](./notes.txt)',
    '[Env](./.env)',
    '[Nested Doc](./nested.md)',
  ].join('\n');

  const mdPathReal = join(docDirReal, 'proposal.md');
  const mdPathAlias = join(aliasDocDir, 'proposal.md');

  await Promise.all([
    writeFile(join(docDirReal, 'hero.png'), TINY_PNG),
    writeFile(sameDirJpgReal, TINY_JPEG),
    writeFile(relativePngReal, TINY_PNG),
    writeFile(carouselPngReal, TINY_PNG),
    writeFile(undeclaredPngReal, TINY_PNG),
    writeFile(siblingSecretPng, TINY_PNG),
    writeFile(outsidePng, TINY_PNG),
    writeFile(nonImageTxt, 'not an image'),
    writeFile(secondMd, `![Hop 2](${secondMdOnlyPng})`),
    writeFile(secondMdOnlyPng, TINY_PNG),
    writeFile(evilSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    writeFile(fakePng, '{"not":"a png"}'),
    writeFile(sensitivePng, TINY_PNG),
    writeFile(envFile, 'SECRET=1'),
    writeFile(mdPathReal, mdContent),
    writeFile(broadTmpMd, `![Broad](${broadTmpPng})`),
    writeFile(broadTmpPng, TINY_PNG),
  ]);
  await symlink(outsidePng, escapingLinkPng);

  // Session assistant references ONLY the Markdown doc via the symlinked alias path!
  const messages: Message[] = [
    {
      id: 'm-user-fake',
      role: 'user',
      text: `Please do not trust user-only doc [nested](${secondMd})`,
    },
    {
      id: 'm-assistant',
      role: 'assistant',
      text: `Design proposal ready: [proposal.md](file://${mdPathAlias}) and [broad](${broadTmpMd})`,
    },
  ];
  const refs = extractSessionArtifactReferences(messages);

  // 1. Authorized embedded images load via both alias (/home) and real (/srv/home) paths
  const heroArt = await readSessionArtifactFile(sameDirPngAlias, refs);
  assert.equal(heroArt.kind, 'image');
  assert.equal(heroArt.mimeType, 'image/png');

  const jpgArt = await readSessionArtifactFile(sameDirJpgAlias, refs);
  assert.equal(jpgArt.kind, 'image');
  assert.equal(jpgArt.mimeType, 'image/jpeg');

  const relArt = await readSessionArtifactFile(relativePngReal, refs);
  assert.equal(relArt.kind, 'image');
  assert.equal(relArt.mimeType, 'image/png');

  const carouselArt = await readSessionArtifactFile(carouselPngAlias, refs);
  assert.equal(carouselArt.kind, 'image');
  assert.equal(carouselArt.mimeType, 'image/png');

  // 2. Undeclared sibling image in same directory MUST remain blocked (must be explicitly declared in MD)
  await assert.rejects(() => readSessionArtifactFile(undeclaredPngReal, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });

  // 3. Traversal, outside absolute path, sibling prefix collision, and escaping symlink MUST fail closed
  await assert.rejects(() => readSessionArtifactFile(outsidePng, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  await assert.rejects(() => readSessionArtifactFile(siblingSecretPng, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  await assert.rejects(() => readSessionArtifactFile(escapingLinkPng, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });

  // 4. Non-image files & SVG linked in MD MUST remain blocked
  await assert.rejects(() => readSessionArtifactFile(nonImageTxt, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  await assert.rejects(() => readSessionArtifactFile(evilSvg, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
  await assert.rejects(() => readSessionArtifactFile(secondMd, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });

  // 5. 2-hop chain (proposal.md -> nested.md -> hop2-only.png) MUST remain blocked
  await assert.rejects(() => readSessionArtifactFile(secondMdOnlyPng, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });

  // 6. Sensitive segments & .env MUST return 403 artifact_forbidden
  await assert.rejects(() => readSessionArtifactFile(sensitivePng, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });
  await assert.rejects(() => readSessionArtifactFile(envFile, refs), {
    status: 403,
    code: 'artifact_forbidden',
  });

  // 7. Fake PNG with non-raster bytes MUST return 415 artifact_invalid_image
  await assert.rejects(() => readSessionArtifactFile(fakePng, refs), {
    status: 415,
    code: 'artifact_invalid_image',
  });

  // 8. Markdown directly inside broad top-level dir (/tmp) MUST NOT authorize images in /tmp
  await assert.rejects(() => readSessionArtifactFile(broadTmpPng, refs), {
    status: 403,
    code: 'artifact_not_referenced',
  });
});

test('PierService.readArtifact fast-paths head Markdown embedded images with 0 history scans and falls back to history pages for older Markdown docs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-md-service-fastpath-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const headDir = join(root, 'head-doc');
  const oldDir = join(root, 'old-doc');
  await Promise.all([mkdir(headDir, { recursive: true }), mkdir(oldDir, { recursive: true })]);

  const headImg = join(headDir, 'head.png');
  const headMd = join(headDir, 'head.md');
  const oldImg = join(oldDir, 'old.png');
  const oldMd = join(oldDir, 'old.md');
  await Promise.all([
    writeFile(headImg, TINY_PNG),
    writeFile(headMd, `![Head](${headImg})`),
    writeFile(oldImg, TINY_PNG),
    writeFile(oldMd, `![Old](./old.png)`),
  ]);

  let readHistoryCalls = 0;
  const session: NativeSession = {
    nativeId: 's-md-fastpath',
    title: 'Markdown Embedded Image Fast-Path',
    cwd: root,
    updatedAt: '2027-01-01T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return {
        session,
        messages: [{ id: 'm-head', role: 'assistant', text: `See [head.md](file://${headMd})` }],
        access: { mode: 'reply' },
        history: { before: 'cursor-1' },
      };
    },
    async readHistory() {
      readHistoryCalls += 1;
      return {
        source: { nativeId: session.nativeId, cwd: session.cwd },
        messages: [{ id: 'm-old', role: 'assistant', text: `Earlier [old.md](file://${oldMd})` }],
        history: {},
      };
    },
    async send() {
      return { nativeId: session.nativeId };
    },
  };

  const service = new PierService([{ adapter, source: 'codex-src' }], () => true);
  const listed = await service.list();
  const id = listed.sessions[0]!.id;

  const headResult = await service.readArtifact(id, headImg);
  assert.equal(headResult.kind, 'image');
  assert.equal(readHistoryCalls, 0, 'head Markdown embedded image must not scan history pages');

  const oldResult = await service.readArtifact(id, oldImg);
  assert.equal(oldResult.kind, 'image');
  assert.equal(readHistoryCalls, 1, 'older Markdown embedded image should resolve from history');
});
