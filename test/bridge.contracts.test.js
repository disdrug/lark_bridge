import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

async function importSource(name) {
  const sourcePath = path.resolve('src', name);
  await access(sourcePath);
  return import(pathToFileURL(sourcePath).href);
}

test('index integration contract finds every required module and export', async () => {
  const [config, files, feishu, copilot, bridge, index] = await Promise.all([
    importSource('config.js'),
    importSource('files.js'),
    importSource('feishu.js'),
    importSource('copilot.js'),
    importSource('bridge.js'),
    importSource('index.js'),
  ]);

  assert.equal(typeof config.loadConfig, 'function');
  assert.equal(typeof files.saveIncoming, 'function');
  assert.equal(typeof files.readOutgoing, 'function');
  assert.equal(typeof feishu.createFeishu, 'function');
  assert.equal(typeof copilot.createCopilot, 'function');
  assert.equal(typeof bridge.createBridge, 'function');
  assert.equal(typeof index.startFeishuBridge, 'function');

  const feishuAdapter = feishu.createFeishu({
    appId: 'cli_contract_test',
    appSecret: 'contract-test-not-a-credential',
    allowedOpenIds: ['ou_contract_test'],
    workspace: path.resolve('contract-workspace'),
    copilotPath: path.resolve('contract-copilot'),
  });
  for (const method of [
    'start',
    'stop',
    'download',
    'sendFile',
    'sendText',
    'sendTextToOpenId',
    'createReply',
  ]) {
    assert.equal(typeof feishuAdapter[method], 'function');
  }
});

test('index wires message and menu callbacks through separate start arguments', async () => {
  const { startFeishuBridge } = await importSource('index.js');
  let messageHandler;
  let menuHandler;
  const seen = [];
  const feishu = {
    async start(onEvent, onMenu) {
      messageHandler = onEvent;
      menuHandler = onMenu;
    },
  };
  const bridge = {
    onEvent(event) {
      seen.push(['message', event]);
    },
    onMenuEvent(event) {
      seen.push(['menu', event]);
    },
  };

  await startFeishuBridge(feishu, bridge);
  assert.equal(typeof messageHandler, 'function');
  assert.equal(typeof menuHandler, 'function');
  messageHandler({ synthetic: 'message' });
  menuHandler({ synthetic: 'menu' });
  assert.deepEqual(seen, [
    ['message', { synthetic: 'message' }],
    ['menu', { synthetic: 'menu' }],
  ]);
});

test('dependency contract locks the official Copilot v2 and Feishu packages', async () => {
  const packageJson = JSON.parse(
    await readFile(path.resolve('package.json'), 'utf8'),
  );
  const packageLock = JSON.parse(
    await readFile(path.resolve('package-lock.json'), 'utf8'),
  );

  const expected = {
    '@larksuiteoapi/node-sdk': '1.78.0',
    '@microsoft/copilot-sdk': '2.0.16',
  };
  assert.deepEqual(packageJson.dependencies, expected);
  assert.deepEqual(packageLock.packages[''].dependencies, expected);
  assert.equal(
    Object.hasOwn(packageJson.dependencies, '@github/copilot-sdk'),
    false,
  );
  assert.equal(
    Object.keys(packageLock.packages).some((entry) =>
      entry.includes('@github/copilot-sdk'),
    ),
    false,
  );
});
