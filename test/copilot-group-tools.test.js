import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { createSessionConfigFactory } from '../src/copilot-policy.js';

test('group delegation tool is additive to the configured model and document tool', () => {
  const extraTool = { name: 'delegate_to_group_bot', handler() {} };
  const factory = createSessionConfigFactory(path.resolve('.'), {
    defineTool: (name, definition) => ({ name, ...definition }),
    model: 'group-test-model',
    extraTools: [extraTool],
  }, () => null);
  const config = factory();
  assert.equal(config.model, 'group-test-model');
  assert.deepEqual(config.tools.definitions.map((tool) => tool.name), [
    'send_file_to_chat', 'read_lark_document', 'delegate_to_group_bot',
  ]);
  assert.equal(config.tools.definitions.at(-1), extraTool);
});

test('private sessions do not acquire the optional group delegation tool', () => {
  const factory = createSessionConfigFactory(path.resolve('.'), {
    defineTool: (name, definition) => ({ name, ...definition }),
  }, () => null);
  assert.equal(factory().tools.definitions.some((tool) => tool.name === 'delegate_to_group_bot'), false);
});
