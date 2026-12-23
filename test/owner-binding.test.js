import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { classifyMenu } from '../src/bridge-events.js';
import {
  OwnerBindingError,
  createOwnerBinding,
  getOwnerBindingPath,
} from '../src/owner-binding.js';

const APP_ID = 'cli_owner_binding_unit';
const OWNER = 'ou_first_owner';
const OTHER = 'ou_second_owner';
const execFileAsync = promisify(execFile);

function config(overrides = {}) {
  return {
    appId: APP_ID,
    appSecret: 'unit_secret_not_a_credential',
    allowedOpenIds: [],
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
  const sequence = nextMessageSequence;
  nextMessageSequence += 1;
  return {
    sender: {
      sender_type: senderType,
      sender_id: { open_id: openId },
    },
    message: {
      message_id: messageId ?? `om_owner_binding_${sequence}`,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content,
    },
    ...extra,
  };
}

function menuEvent({
  eventId = 'evt_owner_menu_1',
  eventKey = 'help',
  openId = OWNER,
} = {}) {
  return {
    event_id: eventId,
    event_key: eventKey,
    operator: { operator_id: { open_id: openId } },
  };
}

async function setupState(t, label = 'lark-owner-binding-') {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), label));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return {
    root,
    stateDirectory: path.join(root, 'state'),
  };
}

function delayMissing(target) {
  return assert.rejects(target, (error) => error?.code === 'ENOENT');
}

function appIdHash(appId) {
  return createHash('sha256').update(appId, 'utf8').digest('hex');
}

test('first valid private message binds persistently and survives restart', async (t) => {
  const { stateDirectory } = await setupState(t);
  const store = createOwnerBinding({ config: config(), stateDirectory });

  assert.throws(
    () => store.getOwnerOpenId(),
    (error) =>
      error instanceof OwnerBindingError &&
      error.code === 'OWNER_BINDING_NOT_LOADED',
  );
  assert.equal(await store.load(), null);
  assert.equal(store.getOwnerOpenId(), null);

  const firstMessage = messageEvent({ openId: OWNER });
  const first = await store.authorizeMessage(firstMessage);
  assert.equal(first.id, firstMessage.message.message_id);
  assert.equal(first.task.kind, 'text');
  assert.equal(first.task.chatId, 'oc_private_chat');
  assert.equal(first.ownerOpenId, OWNER);
  assert.equal(first.boundNow, true);
  assert.equal(store.getOwnerOpenId(), OWNER);

  const bindingPath = getOwnerBindingPath({
    stateDirectory,
    appId: APP_ID,
  });
  const persisted = JSON.parse(await fsp.readFile(bindingPath, 'utf8'));
  assert.deepEqual(persisted, {
    version: 1,
    appIdHash: appIdHash(APP_ID),
    ownerOpenId: OWNER,
  });
  assert.equal(bindingPath.includes(APP_ID), false);
  assert.equal(JSON.stringify(persisted).includes('unit_secret'), false);

  if (process.platform !== 'win32') {
    assert.equal((await fsp.stat(bindingPath)).mode & 0o777, 0o600);
    assert.equal((await fsp.stat(path.dirname(bindingPath))).mode & 0o777, 0o700);
  }

  const sameOwner = await store.authorizeMessage(messageEvent({ openId: OWNER }));
  assert.equal(sameOwner.task.kind, 'text');
  assert.equal(sameOwner.ownerOpenId, OWNER);
  assert.equal(Object.hasOwn(sameOwner, 'boundNow'), false);

  const stranger = await store.authorizeMessage(messageEvent({ openId: OTHER }));
  assert.deepEqual(stranger, {
    reason: 'unauthorized',
    stage: 'open_id_mismatch',
  });
  assert.equal(store.getOwnerOpenId(), OWNER);

  const restarted = createOwnerBinding({ config: config(), stateDirectory });
  assert.equal(await restarted.load(), OWNER);
  assert.equal(restarted.getOwnerOpenId(), OWNER);
  assert.equal(
    (await restarted.authorizeMessage(messageEvent({ openId: OWNER }))).task.kind,
    'text',
  );
  assert.deepEqual(
    await restarted.authorizeMessage(messageEvent({ openId: OTHER })),
    { reason: 'unauthorized', stage: 'open_id_mismatch' },
  );

  assert.deepEqual(
    classifyMenu(menuEvent({ openId: restarted.getOwnerOpenId() }), restarted.getOwnerOpenId()),
    { id: 'menu:evt_owner_menu_1', task: { kind: 'menu_help' } },
  );
  assert.deepEqual(
    classifyMenu(menuEvent({ openId: OTHER }), restarted.getOwnerOpenId()),
    { reason: 'unauthorized', stage: 'open_id_mismatch' },
  );
});

test('legacy explicit owner remains authoritative and does not require auto-binding state', async (t) => {
  const { stateDirectory } = await setupState(t);
  const store = createOwnerBinding({
    config: config({ allowedOpenIds: [OWNER] }),
    stateDirectory,
  });

  assert.equal(await store.load(), OWNER);
  assert.equal(store.getOwnerOpenId(), OWNER);
  const accepted = await store.authorizeMessage(messageEvent({ openId: OWNER }));
  assert.equal(accepted.task.kind, 'text');
  assert.equal(accepted.ownerOpenId, OWNER);
  assert.deepEqual(
    await store.authorizeMessage(messageEvent({ openId: OTHER })),
    { reason: 'unauthorized', stage: 'open_id_mismatch' },
  );
  await delayMissing(fsp.stat(stateDirectory));
});

test('group, bot, invalid, menu, card and unsupported events cannot claim the owner', async (t) => {
  const { stateDirectory } = await setupState(t);
  const store = createOwnerBinding({
    config: config(),
    stateDirectory,
    maxContentChars: 24,
  });
  await store.load();

  const attempts = [
    [messageEvent({ chatType: 'group' }), { reason: 'unauthorized', stage: 'not_private_chat' }],
    [messageEvent({ senderType: 'app' }), { reason: 'unauthorized', stage: 'not_user' }],
    [{}, { reason: 'invalid' }],
    [null, { reason: 'invalid' }],
    [messageEvent({ openId: 'not_an_open_id' }), { reason: 'unauthorized', stage: 'open_id_invalid' }],
    [messageEvent({ openId: '' }), { reason: 'unauthorized', stage: 'open_id_missing' }],
    [messageEvent({ messageId: 'invalid message id' }), { reason: 'invalid' }],
    [messageEvent({ chatId: 'invalid chat id' }), { reason: 'invalid' }],
    [messageEvent({ messageType: 'audio' }), { reason: 'binding_required' }],
    [messageEvent({ messageType: 'interactive' }), { reason: 'binding_required' }],
    [messageEvent({ content: JSON.stringify({ text: 'this is far too long' }) }), { reason: 'binding_required' }],
    [messageEvent({ content: 42 }), { reason: 'binding_required' }],
    [menuEvent(), { reason: 'invalid' }],
    [messageEvent({ extra: { event_key: 'help' } }), { reason: 'invalid' }],
    [
      {
        event_type: 'card.action.trigger',
        operator: { operator_id: { open_id: OWNER } },
        action: { value: 'open' },
      },
      { reason: 'invalid' },
    ],
  ];

  for (const [event, expected] of attempts) {
    assert.deepEqual(await store.authorizeMessage(event), expected);
  }
  assert.equal(store.getOwnerOpenId(), null);
  await delayMissing(fsp.stat(stateDirectory));

  const accepted = await store.authorizeMessage(
    messageEvent({ openId: OWNER, content: JSON.stringify({ text: '/sessions' }) }),
  );
  assert.equal(accepted.task.kind, 'text');
  assert.equal(JSON.parse(accepted.task.content).text, '/sessions');
  assert.equal(store.getOwnerOpenId(), OWNER);
});

test('event parsing preserves /sessions and /send text for bridge-owned dispatch', async (t) => {
  const { stateDirectory } = await setupState(t);
  const store = createOwnerBinding({
    config: config({ allowedOpenIds: [OWNER] }),
    stateDirectory,
  });
  await store.load();
  for (const command of ['/sessions', '/send notes/result.txt']) {
    const decision = await store.authorizeMessage(
      messageEvent({ content: JSON.stringify({ text: command }) }),
    );
    assert.equal(decision.task.kind, 'text');
    assert.equal(JSON.parse(decision.task.content).text, command);
  }
});

test('concurrent first messages bind one owner and never double-bind', async (t) => {
  const { stateDirectory } = await setupState(t);
  const store = createOwnerBinding({ config: config(), stateDirectory });
  await store.load();

  const [first, other, sameOwnerAgain] = await Promise.all([
    store.authorizeMessage(messageEvent({ openId: OWNER })),
    store.authorizeMessage(messageEvent({ openId: OTHER })),
    store.authorizeMessage(messageEvent({ openId: OWNER })),
  ]);

  assert.equal(first.boundNow, true);
  assert.equal(first.ownerOpenId, OWNER);
  assert.equal(sameOwnerAgain.ownerOpenId, OWNER);
  assert.deepEqual(other, {
    reason: 'unauthorized',
    stage: 'open_id_mismatch',
  });
  assert.equal(store.getOwnerOpenId(), OWNER);
  const persisted = JSON.parse(
    await fsp.readFile(
      getOwnerBindingPath({ stateDirectory, appId: APP_ID }),
      'utf8',
    ),
  );
  assert.equal(persisted.ownerOpenId, OWNER);
});

test('simultaneous independent stores use no-overwrite disk arbitration', async (t) => {
  const { stateDirectory } = await setupState(t);
  let releaseRename;
  let arrivals = 0;
  const renameGate = new Promise((resolve) => {
    releaseRename = resolve;
  });
  const fsApi = new Proxy(fsp, {
    get(target, property) {
      if (property === 'rename') {
        return async (...args) => {
          arrivals += 1;
          if (arrivals === 2) {
            releaseRename();
          }
          await renameGate;
          return target.rename(...args);
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const firstStore = createOwnerBinding({
    config: config(),
    stateDirectory,
    fsApi,
  });
  const secondStore = createOwnerBinding({
    config: config(),
    stateDirectory,
    fsApi,
  });
  await Promise.all([firstStore.load(), secondStore.load()]);

  const decisions = await Promise.all([
    firstStore.authorizeMessage(messageEvent({ openId: OWNER })),
    secondStore.authorizeMessage(messageEvent({ openId: OTHER })),
  ]);
  assert.equal(arrivals, 2);
  assert.equal(decisions.filter((decision) => !decision.reason).length, 1);
  assert.equal(
    decisions.filter(
      (decision) =>
        decision.reason === 'unauthorized' &&
        decision.stage === 'open_id_mismatch',
    ).length,
    1,
  );

  const winner = firstStore.getOwnerOpenId();
  assert.ok(winner === OWNER || winner === OTHER);
  assert.equal(secondStore.getOwnerOpenId(), winner);
  const persisted = JSON.parse(
    await fsp.readFile(
      getOwnerBindingPath({ stateDirectory, appId: APP_ID }),
      'utf8',
    ),
  );
  assert.equal(persisted.ownerOpenId, winner);
});

test('separate bridge processes racing at first bind produce one persisted owner', async (t) => {
  const { root, stateDirectory } = await setupState(t);
  const readyDirectory = path.join(root, 'ready');
  await fsp.mkdir(readyDirectory);
  const workerPath = path.join(root, 'owner-binding-worker.mjs');
  const moduleUrl = pathToFileURL(path.resolve('src/owner-binding.js')).href;
  await fsp.writeFile(
    workerPath,
    `
import { promises as fs } from 'node:fs';
import path from 'node:path';

const [moduleUrl, stateDirectory, appId, openId, readyDirectory, id] =
  process.argv.slice(2);
const { createOwnerBinding } = await import(moduleUrl);
const fsApi = new Proxy(fs, {
  get(target, property) {
    if (property === 'rename') {
      return async (...args) => {
        await fs.writeFile(path.join(readyDirectory, id), 'ready', { flag: 'wx' });
        for (let attempt = 0; attempt < 500; attempt += 1) {
          if ((await fs.readdir(readyDirectory)).length >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return target.rename(...args);
      };
    }
    const value = target[property];
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
const store = createOwnerBinding({
  config: { appId, allowedOpenIds: [] },
  stateDirectory,
  fsApi,
});
await store.load();
const decision = await store.authorizeMessage({
  sender: {
    sender_type: 'user',
    sender_id: { open_id: openId },
  },
  message: {
    message_id: 'om_process_' + id,
    chat_id: 'oc_process_chat',
    chat_type: 'p2p',
    message_type: 'text',
    content: JSON.stringify({ text: 'hello' }),
  },
});
process.stdout.write(JSON.stringify(decision));
`,
    'utf8',
  );

  const outputs = await Promise.all([
    execFileAsync(
      process.execPath,
      [workerPath, moduleUrl, stateDirectory, APP_ID, OWNER, readyDirectory, 'one'],
      { timeout: 10_000 },
    ),
    execFileAsync(
      process.execPath,
      [workerPath, moduleUrl, stateDirectory, APP_ID, OTHER, readyDirectory, 'two'],
      { timeout: 10_000 },
    ),
  ]);
  const decisions = outputs.map(({ stdout }) => JSON.parse(stdout));
  assert.equal(decisions.filter((decision) => decision.boundNow === true).length, 1);
  assert.equal(
    decisions.filter(
      (decision) =>
        decision.reason === 'unauthorized' &&
        decision.stage === 'open_id_mismatch',
    ).length,
    1,
  );

  const persisted = JSON.parse(
    await fsp.readFile(
      getOwnerBindingPath({ stateDirectory, appId: APP_ID }),
      'utf8',
    ),
  );
  assert.ok(persisted.ownerOpenId === OWNER || persisted.ownerOpenId === OTHER);
  assert.equal(
    new Set(await fsp.readdir(path.join(stateDirectory, 'owner-bindings'))).size,
    1,
  );
});

test('persistent write failures never claim the owner and recovery later binds once', async (t) => {
  const { stateDirectory } = await setupState(t);
  let failRename = true;
  const fsApi = new Proxy(fsp, {
    get(target, property) {
      if (property === 'rename') {
        return async (...args) => {
          if (failRename) {
            const error = new Error('synthetic disk failure');
            error.code = 'EIO';
            throw error;
          }
          return target.rename(...args);
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const store = createOwnerBinding({
    config: config(),
    stateDirectory,
    fsApi,
  });
  await store.load();

  for (const openId of [OWNER, OTHER]) {
    assert.deepEqual(
      await store.authorizeMessage(messageEvent({ openId })),
      { reason: 'binding_unavailable', stage: 'persist_failed' },
    );
    assert.equal(store.getOwnerOpenId(), null);
  }
  const ownerRoot = path.join(stateDirectory, 'owner-bindings');
  await delayMissing(fsp.stat(path.join(ownerRoot, appIdHash(APP_ID))));

  failRename = false;
  const recovered = await store.authorizeMessage(messageEvent({ openId: OTHER }));
  assert.equal(recovered.ownerOpenId, OTHER);
  assert.equal(recovered.boundNow, true);
  assert.deepEqual(
    await store.authorizeMessage(messageEvent({ openId: OWNER })),
    { reason: 'unauthorized', stage: 'open_id_mismatch' },
  );
});

test('binding is isolated by app identity and corrupted state fails closed on restart', async (t) => {
  const { stateDirectory } = await setupState(t);
  const appA = config({ appId: 'cli_owner_binding_app_a' });
  const appB = config({ appId: 'cli_owner_binding_app_b' });

  const storeA = createOwnerBinding({ config: appA, stateDirectory });
  const storeB = createOwnerBinding({ config: appB, stateDirectory });
  await storeA.load();
  await storeB.load();
  assert.equal(
    (await storeA.authorizeMessage(messageEvent({ openId: OWNER }))).ownerOpenId,
    OWNER,
  );
  assert.equal(
    (await storeB.authorizeMessage(messageEvent({ openId: OTHER }))).ownerOpenId,
    OTHER,
  );

  const reloadedA = createOwnerBinding({ config: appA, stateDirectory });
  const reloadedB = createOwnerBinding({ config: appB, stateDirectory });
  assert.equal(await reloadedA.load(), OWNER);
  assert.equal(await reloadedB.load(), OTHER);
  assert.notEqual(
    getOwnerBindingPath({ stateDirectory, appId: appA.appId }),
    getOwnerBindingPath({ stateDirectory, appId: appB.appId }),
  );

  const bindingPath = getOwnerBindingPath({
    stateDirectory,
    appId: appA.appId,
  });
  await fsp.writeFile(bindingPath, '{"version":1,"appIdHash":"wrong","ownerOpenId":"ou_x"}', {
    mode: 0o600,
  });
  const corrupted = createOwnerBinding({ config: appA, stateDirectory });
  await assert.rejects(
    corrupted.load(),
    (error) =>
      error instanceof OwnerBindingError &&
      error.code === 'OWNER_BINDING_STATE_INVALID',
  );
  await assert.rejects(
    corrupted.authorizeMessage(messageEvent({ openId: OWNER })),
    (error) =>
      error instanceof OwnerBindingError &&
      error.code === 'OWNER_BINDING_NOT_LOADED',
  );
});

test('missing binding file inside an existing app state directory fails closed', async (t) => {
  const { stateDirectory } = await setupState(t);
  const store = createOwnerBinding({ config: config(), stateDirectory });
  await store.load();
  await store.authorizeMessage(messageEvent({ openId: OWNER }));
  const bindingPath = getOwnerBindingPath({ stateDirectory, appId: APP_ID });
  await fsp.unlink(bindingPath);

  const restarted = createOwnerBinding({ config: config(), stateDirectory });
  await assert.rejects(
    restarted.load(),
    (error) =>
      error instanceof OwnerBindingError &&
      error.code === 'OWNER_BINDING_STATE_INVALID',
  );
});
