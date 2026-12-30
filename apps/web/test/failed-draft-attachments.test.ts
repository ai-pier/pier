import assert from 'node:assert/strict';
import test from 'node:test';
import { toPersistedDraftAttachments, type DraftAttachment } from '../src/draft-attachments.ts';
import {
  clearFailedDraftAttachments,
  loadFailedDraftAttachments,
  removeFailedDraftAttachment,
  resetFailedDraftAttachmentsForTests,
  saveFailedDraftAttachment,
} from '../src/failed-draft-attachments.ts';

test('QA1-D004: failed draft attachments survive scope switch S->T->S, isolate across scopes, and never pollute ready payloads', () => {
  resetFailedDraftAttachmentsForTests();
  const scopeS = 'session:s-1';
  const scopeT = 'session:t-1';

  const file = new File([new Uint8Array([1, 2, 3])], 'qa26-unsupported.pdf', {
    type: 'application/pdf',
  });
  const failedItem: DraftAttachment = {
    key: 'att-501',
    name: 'qa26-unsupported.pdf',
    size: 3,
    mediaType: 'application/pdf',
    status: 'error',
    error: 'node_upgrade_required: 当前节点不支持附件上传，请升级节点',
  };

  saveFailedDraftAttachment(scopeS, failedItem, file);

  // Scope T is completely isolated.
  assert.deepEqual(loadFailedDraftAttachments(scopeT), []);

  // Returning to Scope S restores the failed item, error reason, and original File handle for retry.
  const restored = loadFailedDraftAttachments(scopeS);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.item.name, 'qa26-unsupported.pdf');
  assert.equal(restored[0]?.item.status, 'error');
  assert.match(restored[0]?.item.error ?? '', /node_upgrade_required/);
  assert.equal(restored[0]?.file, file);

  // Failed items NEVER enter ready persisted draft attachments / send payloads.
  assert.equal(toPersistedDraftAttachments([restored[0]!.item]), undefined);

  // Removing or clearing cleans up the scope.
  removeFailedDraftAttachment(scopeS, 'att-501');
  assert.deepEqual(loadFailedDraftAttachments(scopeS), []);

  saveFailedDraftAttachment(scopeS, failedItem, file);
  clearFailedDraftAttachments(scopeS);
  assert.deepEqual(loadFailedDraftAttachments(scopeS), []);
});
