import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTableCellTier,
  measureCellUnits,
  shouldWrapTableHeader,
} from '../src/flow/markdown-table-sizing.ts';

test('measureCellUnits weights CJK/fullwidth characters as 2 units and normalizes whitespace', () => {
  assert.equal(measureCellUnits('  是  '), 2);
  assert.equal(measureCellUnits('是否原生批量'), 12);
  assert.equal(measureCellUnits('对应 RPC / 现有调用方'), 21);
  assert.equal(measureCellUnits('  idQueryFields:\n  [{ entityId }]  '), 29);
});

test('classifyTableCellTier keeps short cells compact and assigns readable tiers to longer cells', () => {
  assert.equal(classifyTableCellTier('是'), undefined);
  assert.equal(classifyTableCellTier('v0.16.17'), undefined);
  assert.equal(classifyTableCellTier('进行中'), undefined);
  assert.equal(classifyTableCellTier('低风险，可灰度发布'), 'sm');
  assert.equal(
    classifyTableCellTier('idQueryFields: [{ entityId, entityType }]（Material=3）'),
    'md',
  );
  assert.equal(
    classifyTableCellTier(
      '最贴合批量场景；返回的是 Uri / Vid，同域直接拼 /audit/platform/route/image/get?uri=... 即可预览，或配合 ad.audit.mix 换直链',
    ),
    'lg',
  );
});

test('shouldWrapTableHeader keeps concise headers single-line and wraps unusually long headers', () => {
  assert.equal(shouldWrapTableHeader('是否原生批量'), false);
  assert.equal(shouldWrapTableHeader('对应 RPC / 现有调用方'), false);
  assert.equal(shouldWrapTableHeader('Native Batch Support'), false);
  assert.equal(shouldWrapTableHeader('对应后端 RPC 服务接口路径与现有线上调用方详细说明'), true);
});
