import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { classifyMessage } from '../src/bridge-events.js';
import { createFeishu } from '../src/feishu.js';

const OWNER_OPEN_ID = 'ou_owner_menu_contract';
const OTHER_OPEN_ID = 'ou_stranger_menu_contract';
const MAX_CONTENT_CHARS = 256 * 1024;

function createOwnerBinding(ownerOpenId) {
  return {
    getOwnerOpenId() {
      return ownerOpenId;
    },
    async authorizeMessage(event, options = {}) {
      const result = classifyMessage(
        event,
        ownerOpenId,
        options.maxContentChars ?? MAX_CONTENT_CHARS,
      );
      return result.reason ? result : { ...result, ownerOpenId };
    },
  };
}

test('B SDK menu event shape integrates with bridge reset and matches /new feedback', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lark-bridge-menu-it-'));
  const workspace = path.join(root, 'workspace');
  const stateDirectory = path.join(root, 'state');
  await mkdir(workspace, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const calls = {
    events: {},
    requests: [],
  };
  const client = {
    im: {
      v1: {
        message: {
          async create(payload) {
            calls.requests.push(payload);
            return {
              code: 0,
              data: { message_id: `om_contract_reply_${calls.requests.length}` },
            };
          },
        },
      },
    },
  };
  class EventDispatcher {
    register(handlers) {
      calls.events = handlers;
      return this;
    }
  }
  class WSClient {
    async start() {}
    close() {}
  }
  const sdk = {
    Client: class Client {},
    WSClient,
    EventDispatcher,
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1 },
  };
  const config = {
    appId: 'cli_9f5343c580712544',
    appSecret: 'synthetic-contract-secret-only',
    allowedOpenIds: [],
    workspace,
    copilotPath: '/synthetic/copilot',
  };
  const feishu = createFeishu(config, { sdk, client });
  let resetCount = 0;
  const copilot = {
    async ask() {
      throw new Error('ask not expected in menu reset test');
    },
    async reset() {
      resetCount += 1;
    },
    async stop() {},
  };
  const files = {
    async saveIncoming() {
      throw new Error('save not expected in menu reset test');
    },
    async readOutgoing() {
      throw new Error('read not expected in menu reset test');
    },
  };
  const bridge = await createBridge({
    config,
    feishu,
    copilot,
    files,
    ownerBinding: createOwnerBinding(OWNER_OPEN_ID),
    statePath: path.join(stateDirectory, 'bridge-state.json'),
    statusPath: path.join(stateDirectory, 'status.json'),
  });

  try {
    await feishu.start(
      (event) => bridge.onEvent(event),
      (menuEvent) => bridge.onMenuEvent(menuEvent),
    );
    assert.equal(typeof calls.events['im.message.receive_v1'], 'function');
    assert.equal(typeof calls.events['application.bot.menu_v6'], 'function');

    const officialMenuEvent = (eventId, operatorOpenId, directOpenId) => ({
      schema: '2.0',
      header: {
        event_id: eventId,
        event_type: 'application.bot.menu_v6',
        create_time: '1669364458000',
        token: 'synthetic-event-token',
        app_id: config.appId,
        tenant_key: 'synthetic-tenant-key',
      },
      event: {
        operator: {
          operator_name: 'Synthetic Owner',
          operator_id: {
            union_id: 'on_synthetic_contract',
            user_id: 'synthetic_user_contract',
            open_id: operatorOpenId,
          },
          ...(directOpenId === undefined ? {} : { open_id: directOpenId }),
        },
        event_key: 'new_session',
        timestamp: 1669364458,
      },
    });

    const ownerEvent = officialMenuEvent(
      'evt_menu_contract_owner',
      OWNER_OPEN_ID,
    );
    assert.equal(calls.events['application.bot.menu_v6'](ownerEvent), undefined);
    await bridge.flush();

    assert.equal(resetCount, 1);
    assert.equal(calls.requests.length, 1);
    assert.deepEqual(calls.requests[0].params, {
      receive_id_type: 'open_id',
    });
    assert.equal(calls.requests[0].data.receive_id, OWNER_OPEN_ID);
    assert.equal(
      calls.requests[0].data.content,
      JSON.stringify({ text: '已新建会话' }),
    );

    calls.events['application.bot.menu_v6'](ownerEvent);
    calls.events['application.bot.menu_v6'](
      officialMenuEvent('evt_menu_contract_stranger', OTHER_OPEN_ID),
    );
    calls.events['application.bot.menu_v6'](
      officialMenuEvent(
        'evt_menu_contract_conflict',
        OWNER_OPEN_ID,
        OTHER_OPEN_ID,
      ),
    );
    await bridge.flush();
    assert.equal(resetCount, 1);
    assert.equal(calls.requests.length, 1);

    calls.events['im.message.receive_v1']({
      sender: {
        sender_type: 'user',
        sender_id: { open_id: OWNER_OPEN_ID },
      },
      message: {
        message_id: 'om_contract_slash_new',
        chat_id: 'oc_contract_private_chat',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '/new' }),
      },
    });
    await bridge.flush();

    assert.equal(resetCount, 2);
    assert.equal(calls.requests.length, 2);
    assert.equal(calls.requests[1].params.receive_id_type, 'chat_id');
    assert.equal(calls.requests[1].data.receive_id, 'oc_contract_private_chat');
    assert.equal(
      calls.requests[1].data.content,
      calls.requests[0].data.content,
    );
  } finally {
    await bridge.stop({ drain: false });
  }
});
