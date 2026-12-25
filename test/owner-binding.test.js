import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { classifyMenu } from '../src/bridge-events.js';
import { loadConfig } from '../src/config.js';
import {
  OwnerBindingError,
  createOwnerBinding,
  getOwnerBindingPath,
} from '../src/owner-binding.js';

const APP_ID = 'cli_owner_binding_unit';
const OWNER = 'ou_first_owner';
const OTHER = 'ou_second_owner';
const execFileAsync = promisify(execFile);

function rawConfig(overrides = {}) {
  return {
    appId: APP_ID,
    appSecret: 'synthetic_non_credential_value',
    workspaceEnabled: true,
    workspace: '/Users/synthetic/workspace',
    copilotPath: '/Users/synthetic/bin/copilot',
    ...overrides,
  };
}

let nextMessageSequence = 1;

function messageEvent({
  openId = OWNER,
  senderType = 'user',
  chatType = 'p2p',
  messageId,
  chatId = 'oc_private_chat',
  messageType = 'text',
  content = JSON.stringify({ text: 'hello' }),
  extra = {},
} = {}) {
  return {
    sender: { sender_type: senderType, sender_id: { open_id: openId } },
    message: {
      message_id: messageId ?? 'om_owner_binding_' + nextMessageSequence++,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content,
    },
    ...extra,
  };
}

function configPathForLoader(value) {
  if (process.platform !== 'win32') return value;
  return value.split(path.sep).join('/').replace(/^[A-Za-z]:/, '');
}

async function readConfig(configPath) {
  const data = await fs.readFile(configPath, 'utf8');
  return JSON.parse(data.charCodeAt(0) === 0xfeff ? data.slice(1) : data);
}

async function writeConfig(configPath, raw) {
  await fs.writeFile(configPath, JSON.stringify(raw, null, 2) + String.fromCharCode(10), {
    mode: 0o600,
  });
}

async function setup(t, raw = rawConfig(), fileName = 'active-config.json') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lark-owner-binding-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, fileName);
  const stateDirectory = path.join(root, 'state');
  await writeConfig(configPath, raw);
  return { root, configPath, stateDirectory, raw };
}

async function createStore(fixture, options = {}) {
  const config = await loadConfig(configPathForLoader(fixture.configPath), {
    enforcePermissions: process.platform !== 'win32',
    homeDir: '/Users/synthetic',
  });
  return createOwnerBinding({
    config,
    configPath: fixture.configPath,
    stateDirectory: fixture.stateDirectory,
    ...options,
  });
}

function hash(appId) {
  return createHash('sha256').update(appId, 'utf8').digest('hex');
}

async function writeLegacy(fixture, appId = APP_ID, openId = OWNER) {
  const bindingPath = getOwnerBindingPath({ stateDirectory: fixture.stateDirectory, appId });
  await fs.mkdir(path.dirname(bindingPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(bindingPath, JSON.stringify({
    version: 1,
    appIdHash: hash(appId),
    ownerOpenId: openId,
  }), { mode: 0o600 });
  return bindingPath;
}

function injectedRenameFailure(configPath, isFailing) {
  return new Proxy(fs, {
    get(target, property) {
      if (property === 'rename') {
        return async (source, destination) => {
          if (destination === configPath && isFailing()) {
            const error = new Error('synthetic disk failure');
            error.code = 'EIO';
            throw error;
          }
          return target.rename(source, destination);
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('first valid private chat atomically updates the actual loaded config and preserves fields', async (t) => {
  const fixture = await setup(t);
  const decoyPath = path.join(fixture.root, 'config.json');
  const decoy = rawConfig({ appId: 'cli_unrelated_app', allowedOpenIds: [OTHER] });
  await writeConfig(decoyPath, decoy);
  if (process.platform !== 'win32') await fs.chmod(fixture.configPath, 0o400);
  const beforeMode = (await fs.stat(fixture.configPath)).mode & 0o7777;
  const runtimeConfig = await loadConfig(configPathForLoader(fixture.configPath), {
    enforcePermissions: process.platform !== 'win32',
    homeDir: '/Users/synthetic',
  });
  const store = await createStore(fixture, { config: runtimeConfig });

  assert.throws(() => store.getOwnerOpenId(), { code: 'OWNER_BINDING_NOT_LOADED' });
  assert.equal(await store.load(), null);
  const first = await store.authorizeMessage(messageEvent());
  assert.equal(first.ownerOpenId, OWNER);
  assert.equal(first.boundNow, true);
  assert.equal(first.task.kind, 'text');
  assert.deepEqual(await readConfig(fixture.configPath), {
    ...fixture.raw,
    allowedOpenIds: [OWNER],
  });
  assert.deepEqual(await readConfig(decoyPath), decoy);
  assert.deepEqual(runtimeConfig.allowedOpenIds, []);
  assert.equal((await fs.stat(fixture.configPath)).mode & 0o7777, beforeMode);
  await assert.rejects(fs.stat(getOwnerBindingPath({
    stateDirectory: fixture.stateDirectory,
    appId: APP_ID,
  })), { code: 'ENOENT' });
  assert.deepEqual(await store.authorizeMessage(messageEvent({ openId: OTHER })), {
    reason: 'unauthorized',
    stage: 'open_id_mismatch',
  });

  const restarted = await createStore(fixture);
  assert.equal(await restarted.load(), OWNER);
  assert.equal(restarted.getOwnerOpenId(), OWNER);
  assert.deepEqual(
    classifyMenu({
      event_id: 'evt_owner_menu_1',
      event_key: 'help',
      operator: { operator_id: { open_id: OWNER } },
    }, restarted.getOwnerOpenId()),
    { id: 'menu:evt_owner_menu_1', task: { kind: 'menu_help' } },
  );
});

test('a freshly bound config can be cleared and rebound without any legacy state', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
  const first = await createStore(fixture);
  assert.equal(await first.load(), null);
  assert.equal((await first.authorizeMessage(messageEvent())).ownerOpenId, OWNER);
  await writeConfig(fixture.configPath, rawConfig({ allowedOpenIds: [] }));
  const restarted = await createStore(fixture);
  assert.equal(await restarted.load(), null);
  assert.equal((await restarted.authorizeMessage(messageEvent({ openId: OTHER }))).boundNow, true);
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OTHER]);
});

test('groups, bots, invalid and unsupported events cannot write or claim an owner', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
  const before = await fs.readFile(fixture.configPath);
  const store = await createStore(fixture, { maxContentChars: 24 });
  await store.load();
  const attempts = [
    [messageEvent({ chatType: 'group' }), { reason: 'unauthorized', stage: 'not_private_chat' }],
    [messageEvent({ senderType: 'bot' }), { reason: 'unauthorized', stage: 'not_user' }],
    [messageEvent({ senderType: 'app' }), { reason: 'unauthorized', stage: 'not_user' }],
    [messageEvent({ openId: 'bad' }), { reason: 'unauthorized', stage: 'open_id_invalid' }],
    [messageEvent({ openId: 'ou_REPLACE_ME' }), { reason: 'unauthorized', stage: 'open_id_invalid' }],
    [messageEvent({ openId: '' }), { reason: 'unauthorized', stage: 'open_id_missing' }],
    [messageEvent({ messageId: 'invalid message id' }), { reason: 'invalid' }],
    [messageEvent({ chatId: 'invalid chat id' }), { reason: 'invalid' }],
    [messageEvent({ messageType: 'audio' }), { reason: 'binding_required' }],
    [messageEvent({ content: 42 }), { reason: 'binding_required' }],
    [messageEvent({ content: JSON.stringify({ text: 'this is far too long' }) }), { reason: 'binding_required' }],
    [messageEvent({ extra: { event_key: 'help' } }), { reason: 'invalid' }],
    [{ event_type: 'card.action.trigger', operator: {} }, { reason: 'invalid' }],
    [null, { reason: 'invalid' }],
  ];
  for (const [event, expected] of attempts) {
    assert.deepEqual(await store.authorizeMessage(event), expected);
  }
  assert.equal(store.getOwnerOpenId(), null);
  assert.deepEqual(await fs.readFile(fixture.configPath), before);
  assert.equal((await store.authorizeMessage(messageEvent({
    messageType: 'image',
    content: JSON.stringify({ image_key: 'a' }),
  }))).ownerOpenId, OWNER);
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OWNER]);
});

for (const initial of ['omitted', 'empty']) {
  test('legacy ' + initial + ' config migrates once and can then be cleared or changed', async (t) => {
    const raw = initial === 'empty' ? rawConfig({ allowedOpenIds: [] }) : rawConfig();
    const fixture = await setup(t, raw);
    const legacyPath = await writeLegacy(fixture);
    const store = await createStore(fixture);
    assert.equal(await store.load(), OWNER);
    assert.deepEqual(await readConfig(fixture.configPath), { ...raw, allowedOpenIds: [OWNER] });
    assert.equal((await fs.stat(legacyPath)).isFile(), true);
    const marker = path.join(path.dirname(path.dirname(legacyPath)), hash(APP_ID) + '.migrated');
    assert.equal((await fs.stat(marker)).isFile(), true);

    await writeConfig(fixture.configPath, { ...raw, allowedOpenIds: [OTHER] });
    const changed = await createStore(fixture);
    assert.equal(await changed.load(), OTHER);
    assert.deepEqual(await changed.authorizeMessage(messageEvent()), {
      reason: 'unauthorized',
      stage: 'open_id_mismatch',
    });

    await writeConfig(fixture.configPath, { ...raw, allowedOpenIds: [] });
    const cleared = await createStore(fixture);
    assert.equal(await cleared.load(), null);
    assert.equal((await cleared.authorizeMessage(messageEvent({ openId: OTHER }))).boundNow, true);
    assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OTHER]);

    await writeConfig(fixture.configPath, rawConfig());
    const omittedAgain = await createStore(fixture);
    assert.equal(await omittedAgain.load(), null);
    assert.equal((await omittedAgain.authorizeMessage(messageEvent({ openId: OTHER }))).ownerOpenId, OTHER);
  });
}

test('explicit configured owner wins over even a corrupt legacy record and remains authoritative after clearing', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [OTHER] }));
  const legacyPath = await writeLegacy(fixture);
  await fs.writeFile(legacyPath, 'corrupt');
  const store = await createStore(fixture);
  assert.equal(await store.load(), OTHER);
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OTHER]);
  await writeConfig(fixture.configPath, rawConfig({ allowedOpenIds: [] }));
  const reset = await createStore(fixture);
  assert.equal(await reset.load(), null);
  assert.equal((await reset.authorizeMessage(messageEvent())).ownerOpenId, OWNER);
});

test('corrupt or mismatched unmigrated legacy state fails closed', async (t) => {
  const fixture = await setup(t);
  const legacyPath = await writeLegacy(fixture);
  await fs.writeFile(legacyPath, JSON.stringify({
    version: 1,
    appIdHash: hash('cli_different_app'),
    ownerOpenId: OWNER,
  }));
  const store = await createStore(fixture);
  await assert.rejects(store.load(), (error) =>
    error instanceof OwnerBindingError && error.code === 'OWNER_BINDING_STATE_INVALID');
  assert.throws(() => store.getOwnerOpenId(), { code: 'OWNER_BINDING_NOT_LOADED' });
  assert.equal(Object.hasOwn(await readConfig(fixture.configPath), 'allowedOpenIds'), false);
});

test('migration write failure does not authorize and the next startup retries', async (t) => {
  const fixture = await setup(t);
  await writeLegacy(fixture);
  let failing = true;
  const fsApi = injectedRenameFailure(fixture.configPath, () => failing);
  const store = await createStore(fixture, { fsApi });
  await assert.rejects(store.load(), { code: 'OWNER_BINDING_PERSIST_FAILED' });
  assert.throws(() => store.getOwnerOpenId(), { code: 'OWNER_BINDING_NOT_LOADED' });
  assert.equal(Object.hasOwn(await readConfig(fixture.configPath), 'allowedOpenIds'), false);
  const marker = path.join(fixture.stateDirectory, 'owner-bindings', hash(APP_ID) + '.migrated');
  assert.equal((await fs.stat(marker)).isFile(), true);

  failing = false;
  assert.equal(await store.load(), OWNER);
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OWNER]);
});

for (const phase of ['before', 'after']) {
  test('interrupted migration ' + phase + ' config rename recovers without reviving a cleared owner', async (t) => {
    const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
    await writeLegacy(fixture);
    const workerPath = path.join(fixture.root, 'interrupted-migration.mjs');
    const moduleUrl = pathToFileURL(path.resolve('src/owner-binding.js')).href;
    const worker = [
      "import { promises as fs } from 'node:fs';",
      "const [moduleUrl, configPath, stateDirectory, appId, phase] = process.argv.slice(2);",
      "const { createOwnerBinding } = await import(moduleUrl);",
      "const fsApi = new Proxy(fs, { get(target, property) {",
      "  if (property === 'rename') return async (source, destination) => {",
      "    if (destination === configPath) {",
      "      if (phase === 'after') await target.rename(source, destination);",
      "      process.exit(23);",
      "    }",
      "    return target.rename(source, destination);",
      "  };",
      "  const value = target[property]; return typeof value === 'function' ? value.bind(target) : value;",
      "} });",
      "await createOwnerBinding({ config: { appId, allowedOpenIds: [] }, configPath, stateDirectory, fsApi }).load();",
    ].join(String.fromCharCode(10));
    await fs.writeFile(workerPath, worker);
    await assert.rejects(execFileAsync(process.execPath, [
      workerPath, moduleUrl, fixture.configPath, fixture.stateDirectory, APP_ID, phase,
    ], { timeout: 15000 }), (error) => error.code === 23);

    if (phase === 'before') {
      assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, []);
      const restarted = await createStore(fixture);
      assert.equal(await restarted.load(), OWNER);
      assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OWNER]);
    } else {
      assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OWNER]);
      await writeConfig(fixture.configPath, rawConfig({ allowedOpenIds: [] }));
      const restarted = await createStore(fixture);
      assert.equal(await restarted.load(), null);
      assert.equal((await restarted.authorizeMessage(messageEvent({ openId: OTHER }))).ownerOpenId, OTHER);
      assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OTHER]);
    }
  });
}

test('concurrent startups migrate one legacy binding to the same configuration', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
  await writeLegacy(fixture);
  const [first, second] = await Promise.all([createStore(fixture), createStore(fixture)]);
  assert.deepEqual(await Promise.all([first.load(), second.load()]), [OWNER, OWNER]);
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OWNER]);
});

test('first-bind write failure never grants memory access and a later sender can retry', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
  let failing = true;
  const store = await createStore(fixture, {
    fsApi: injectedRenameFailure(fixture.configPath, () => failing),
  });
  await store.load();
  for (const openId of [OWNER, OTHER]) {
    assert.deepEqual(await store.authorizeMessage(messageEvent({ openId })), {
      reason: 'binding_unavailable',
      stage: 'persist_failed',
    });
    assert.equal(store.getOwnerOpenId(), null);
    assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, []);
  }
  failing = false;
  assert.equal((await store.authorizeMessage(messageEvent({ openId: OTHER }))).boundNow, true);
  assert.equal(store.getOwnerOpenId(), OTHER);
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OTHER]);
  assert.deepEqual((await fs.readdir(fixture.root)).sort(), ['active-config.json']);
});

test('concurrent messages in one instance agree on one owner', async (t) => {
  const fixture = await setup(t);
  const store = await createStore(fixture);
  await store.load();
  const decisions = await Promise.all([
    store.authorizeMessage(messageEvent()),
    store.authorizeMessage(messageEvent({ openId: OTHER })),
    store.authorizeMessage(messageEvent()),
  ]);
  assert.equal(decisions[0].boundNow, true);
  assert.equal(decisions[2].ownerOpenId, OWNER);
  assert.deepEqual(decisions[1], { reason: 'unauthorized', stage: 'open_id_mismatch' });
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [OWNER]);
});

test('separate processes concurrently bind exactly one owner in the same config', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
  const ready = path.join(fixture.root, 'ready');
  await fs.mkdir(ready);
  const workerPath = path.join(fixture.root, 'worker.mjs');
  const moduleUrl = pathToFileURL(path.resolve('src/owner-binding.js')).href;
  const worker = [
    "import { promises as fs } from 'node:fs';",
    "import path from 'node:path';",
    "const [moduleUrl, configPath, stateDirectory, appId, openId, ready, id] = process.argv.slice(2);",
    "const { createOwnerBinding } = await import(moduleUrl);",
    "const store = createOwnerBinding({ config: { appId, allowedOpenIds: [] }, configPath, stateDirectory });",
    "await store.load();",
    "await fs.writeFile(path.join(ready, id), 'ready', { flag: 'wx' });",
    "for (let i = 0; i < 500 && (await fs.readdir(ready)).length < 2; i += 1) await new Promise(r => setTimeout(r, 10));",
    "const decision = await store.authorizeMessage({ sender: { sender_type: 'user', sender_id: { open_id: openId } }, message: { message_id: 'om_' + id, chat_id: 'oc_private', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hello' }) } });",
    "process.stdout.write(JSON.stringify(decision));",
  ].join(String.fromCharCode(10));
  await fs.writeFile(workerPath, worker);
  const outputs = await Promise.all([OWNER, OTHER].map((openId, index) =>
    execFileAsync(process.execPath, [
      workerPath, moduleUrl, fixture.configPath, fixture.stateDirectory,
      APP_ID, openId, ready, String(index),
    ], { timeout: 15000 })));
  const decisions = outputs.map(({ stdout }) => JSON.parse(stdout));
  assert.equal(decisions.filter((decision) => decision.boundNow).length, 1);
  assert.equal(decisions.filter((decision) =>
    decision.reason === 'unauthorized' && decision.stage === 'open_id_mismatch').length, 1);
  const winner = decisions.find((decision) => decision.boundNow).ownerOpenId;
  assert.deepEqual((await readConfig(fixture.configPath)).allowedOpenIds, [winner]);
});

test('legacy migration is isolated by appId even when state and directory are shared', async (t) => {
  const fixtureA = await setup(t, rawConfig({ appId: 'cli_isolated_app_a' }), 'a.json');
  const fixtureB = {
    ...fixtureA,
    configPath: path.join(fixtureA.root, 'b.json'),
  };
  await writeConfig(fixtureB.configPath, rawConfig({ appId: 'cli_isolated_app_b' }));
  await writeLegacy(fixtureA, 'cli_isolated_app_a', OWNER);
  await writeLegacy(fixtureB, 'cli_isolated_app_b', OTHER);

  const [storeA, storeB] = await Promise.all([createStore(fixtureA), createStore(fixtureB)]);
  assert.deepEqual(await Promise.all([storeA.load(), storeB.load()]), [OWNER, OTHER]);
  assert.deepEqual((await readConfig(fixtureA.configPath)).allowedOpenIds, [OWNER]);
  assert.deepEqual((await readConfig(fixtureB.configPath)).allowedOpenIds, [OTHER]);
  await writeConfig(fixtureA.configPath, rawConfig({ appId: 'cli_isolated_app_a', allowedOpenIds: [] }));
  const clearedA = await createStore(fixtureA);
  assert.equal(await clearedA.load(), null);
  assert.equal((await clearedA.authorizeMessage(messageEvent({ openId: OTHER }))).ownerOpenId, OTHER);
  const unchangedB = await createStore(fixtureB);
  assert.equal(await unchangedB.load(), OTHER);
});

test('changed appId on disk cannot be overwritten by an older running store', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
  const store = await createStore(fixture);
  await store.load();
  const replacement = rawConfig({ appId: 'cli_replacement_app', allowedOpenIds: [] });
  await writeConfig(fixture.configPath, replacement);
  assert.deepEqual(await store.authorizeMessage(messageEvent()), {
    reason: 'binding_unavailable',
    stage: 'persist_failed',
  });
  assert.equal(store.getOwnerOpenId(), null);
  assert.deepEqual(await readConfig(fixture.configPath), replacement);
  const next = await createStore(fixture);
  assert.equal(await next.load(), null);
  assert.equal((await next.authorizeMessage(messageEvent({ openId: OTHER }))).ownerOpenId, OTHER);
});

test('a conflicting config edit detected during write is preserved and not authorized', async (t) => {
  const fixture = await setup(t, rawConfig({ allowedOpenIds: [] }));
  const replacement = rawConfig({ allowedOpenIds: [], workspace: '/Users/synthetic/changed-workspace' });
  let injectEdit = true;
  const fsApi = new Proxy(fs, {
    get(target, property) {
      if (property === 'open') {
        return async (filePath, ...args) => {
          const handle = await target.open(filePath, ...args);
          if (typeof filePath !== 'string' || !filePath.startsWith(fixture.configPath + '.')) return handle;
          return new Proxy(handle, {
            get(original, method) {
              if (method === 'sync') {
                return async () => {
                  await original.sync();
                  if (injectEdit) {
                    injectEdit = false;
                    await writeConfig(fixture.configPath, replacement);
                  }
                };
              }
              const value = original[method];
              return typeof value === 'function' ? value.bind(original) : value;
            },
          });
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const store = await createStore(fixture, { fsApi });
  await store.load();
  assert.deepEqual(await store.authorizeMessage(messageEvent()), {
    reason: 'binding_unavailable',
    stage: 'persist_failed',
  });
  assert.equal(store.getOwnerOpenId(), null);
  assert.deepEqual(await readConfig(fixture.configPath), replacement);
  assert.equal((await store.authorizeMessage(messageEvent({ openId: OTHER }))).ownerOpenId, OTHER);
  assert.equal((await readConfig(fixture.configPath)).workspace, replacement.workspace);
});

test('an abandoned lock belonging to a terminated process is recovered', async (t) => {
  const fixture = await setup(t);
  const { stdout } = await execFileAsync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  const deadPid = Number(stdout);
  const lock = path.join(fixture.root, '.owner-binding.lock');
  await fs.mkdir(lock, { mode: 0o700 });
  await fs.writeFile(path.join(lock, 'owner-' + deadPid + '-0123456789abcdef01234567'), '', {
    mode: 0o600,
  });
  const store = await createStore(fixture);
  assert.equal(await store.load(), null);
  assert.equal((await store.authorizeMessage(messageEvent())).ownerOpenId, OWNER);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('binding requires a clean absolute path to the actual config', async (t) => {
  const fixture = await setup(t);
  assert.throws(() => createOwnerBinding({
    config: fixture.raw,
    stateDirectory: fixture.stateDirectory,
  }), { code: 'OWNER_BINDING_CONFIG_INVALID' });
  assert.throws(() => createOwnerBinding({
    config: fixture.raw,
    configPath: 'config.json',
    stateDirectory: fixture.stateDirectory,
  }), { code: 'OWNER_BINDING_CONFIG_INVALID' });
});
