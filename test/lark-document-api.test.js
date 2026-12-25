import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as larkSdk from '@larksuiteoapi/node-sdk';

import { createFeishu } from '../src/feishu.js';
import { createGroupSessionFactory } from '../src/group-session.js';
import { createLarkDocumentReader } from '../src/lark-document.js';
import { documentReadStatus } from '../scripts/lib/lark-cli.js';
import { parseCliArgs, readBridgeDocumentWithCli } from '../scripts/install.js';

const CONFIG = { appId: 'cli_document_fixture', appSecret: 'synthetic_document_secret_49' };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lark-document-api-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('CLI diagnostic selects the installed Bridge configuration without taking a secret argument', async (t) => {
  const root = await fixture(t);
  const layout = { homeDir: root, configPath: path.join(root, 'config.json'), stateDir: path.join(root, 'state') };
  const document = 'https://tenant.feishu.cn/wiki/wikiNode';
  assert.deepEqual(parseCliArgs(['--lark-doc', document]), { command: 'lark-doc', document });
  let options;
  const result = await readBridgeDocumentWithCli({
    layout, document, env: { HOME: root },
    async load(configPath) { assert.equal(configPath, layout.configPath); return CONFIG; },
    createReader(input) {
      options = input;
      return async (value) => { assert.equal(value, document); return { ok: true, data: {} }; };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(options.config, CONFIG);
  assert.equal(options.allowCliOnMac, true);
  assert.equal(options.cliHome, root);
  assert.equal(options.stateDirectory, layout.stateDir);
});

function reader(root, documentApi, extra = {}) {
  return createLarkDocumentReader({
    config: CONFIG, stateDirectory: root, platform: 'darwin', documentApi,
    findCandidates() { throw new Error('API route must not inspect CLI'); },
    spawn() { throw new Error('API route must not start CLI'); },
    ...extra,
  });
}

test('macOS docx and wiki reads reuse the real SDK application token through a fake transport', async (t) => {
  const root = await fixture(t);
  const calls = [];
  const fakeHttpInstance = {
    async post(url, body) {
      assert.match(url, /tenant_access_token/u);
      assert.equal(body.app_id, CONFIG.appId);
      assert.equal(body.app_secret, CONFIG.appSecret);
      calls.push({ kind: 'token' });
      return { code: 0, tenant_access_token: 'synthetic_tenant_token', expire: 7200 };
    },
    async request(request) {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.Authorization, 'Bearer synthetic_tenant_token');
      assert.equal(request.url.includes(CONFIG.appSecret), false);
      const pathname = new URL(request.url).pathname;
      calls.push({ kind: 'request', pathname, params: request.params });
      if (pathname === '/open-apis/wiki/v2/spaces/get_node') {
        assert.equal(request.params.token, 'wikiNode');
        return { code: 0, data: { node: { obj_type: 'docx', obj_token: 'wikiDoc' } } };
      }
      if (pathname === '/open-apis/docx/v1/documents/docToken/raw_content') {
        return { code: 0, data: { content: '正文一' } };
      }
      if (pathname === '/open-apis/docx/v1/documents/wikiDoc/raw_content') {
        return { code: 0, data: { content: '正文二' } };
      }
      throw new Error('unexpected request');
    },
  };
  const feishu = createFeishu(CONFIG, { sdk: larkSdk, httpInstance: fakeHttpInstance });
  const read = reader(root, feishu);
  assert.equal((await read('https://tenant.feishu.cn/docx/docToken?from=share')).data.document.content, '正文一');
  assert.equal((await read('https://tenant.feishu.cn/wiki/wikiNode#section')).data.document.content, '正文二');
  assert.deepEqual(calls.map((call) => call.kind), ['token', 'request', 'request', 'request']);
  assert.deepEqual(await fs.readdir(root), []);
  assert.deepEqual(documentReadStatus({ status: 'unavailable', reason: 'npm_missing' }, 'darwin'),
    { status: 'available', backend: 'feishu_api' });
});

test('API errors, oversized content and non-docx wiki nodes are explicit and sanitized', async (t) => {
  const root = await fixture(t);
  let nodeType = 'docx';
  let nodeError = null;
  let rawResponse = { code: 1770032, msg: CONFIG.appSecret };
  let rawCalls = 0;
  const client = {
    wiki: { v2: { space: { async getNode() {
      if (nodeError) return { code: nodeError, msg: CONFIG.appSecret };
      return { code: 0, data: { node: { obj_type: nodeType, obj_token: 'docToken' } } };
    } } } },
    docx: { v1: { document: { async rawContent() { rawCalls += 1; return rawResponse; } } } },
  };
  const read = reader(root, createFeishu(CONFIG, { client }));
  const denied = await read('docToken');
  assert.equal(denied.error.code, 'permission_denied');
  assert.equal(JSON.stringify(denied).includes(CONFIG.appSecret), false);
  rawResponse = { code: 99991672, msg: CONFIG.appSecret };
  assert.equal((await read('docToken')).error.code, 'permission_denied');
  rawResponse = { code: 1770033, msg: 'too large' };
  assert.equal((await read('docToken')).error.code, 'too_large');
  nodeError = 131006;
  assert.equal((await read('https://tenant.feishu.cn/wiki/wikiNode')).error.code, 'permission_denied');
  nodeError = null;
  nodeType = 'sheet';
  const callsBefore = rawCalls;
  assert.equal((await read('https://tenant.feishu.cn/wiki/wikiNode')).error.code, 'unsupported_document');
  assert.equal(rawCalls, callsBefore);
  assert.equal((await read('https://tenant.feishu.cn/docx/bad%2Ftoken')).error.code, 'invalid_document');
  rawResponse = { code: 0, data: { content: CONFIG.appSecret } };
  assert.equal((await read('docToken')).error.code, 'failed');
});

test('API authentication, network, rate and timeout failures are explicit without leaking details', async (t) => {
  const root = await fixture(t);
  let reply = { code: 99991663, msg: CONFIG.appSecret };
  const client = { docx: { v1: { document: { async rawContent() {
    if (reply instanceof Error) throw reply;
    return reply;
  } } } } };
  const read = reader(root, createFeishu(CONFIG, { client }));
  assert.equal((await read('docToken')).error.code, 'authentication_failed');
  reply = { code: 99991400, msg: CONFIG.appSecret };
  assert.equal((await read('docToken')).error.code, 'rate_limited');
  reply = new Error(CONFIG.appSecret);
  const offline = await read('docToken');
  assert.equal(offline.error.code, 'unavailable');
  assert.equal(JSON.stringify(offline).includes(CONFIG.appSecret), false);

  let pendingTimer;
  const slow = reader(root, { getDocumentRawContent: () => new Promise((resolve) => {
    pendingTimer = setTimeout(() => resolve({ content: 'late' }), 1000);
  }) }, { timeoutMs: 10 });
  assert.equal((await slow('docToken')).error.code, 'timeout');
  clearTimeout(pendingTimer);
});

test('cancelling a wiki read suppresses late results and prevents the document request', async (t) => {
  const root = await fixture(t);
  let resolveNode;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  let rawCalls = 0;
  const api = {
    getWikiNode() {
      started();
      return new Promise((resolve) => { resolveNode = resolve; });
    },
    getDocumentRawContent() { rawCalls += 1; return { content: 'late' }; },
  };
  const controller = new AbortController();
  const pending = reader(root, api)('https://tenant.feishu.cn/wiki/wikiNode', { signal: controller.signal });
  await ready;
  controller.abort();
  assert.equal((await pending).error.code, 'cancelled');
  resolveNode({ node: { obj_type: 'docx', obj_token: 'docToken' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rawCalls, 0);
});

test('owner group document tool uses the injected API only for a link in the current message', async (t) => {
  const root = await fixture(t);
  const ownerUrl = 'https://tenant.feishu.cn/wiki/wikiNode';
  const calls = [];
  const documentApi = {
    async getWikiNode(token) { calls.push(['wiki', token]); return { node: { obj_type: 'docx', obj_token: 'docToken' } }; },
    async getDocumentRawContent(token) { calls.push(['docx', token]); return { content: '授权正文' }; },
  };
  const createGroup = createGroupSessionFactory({
    config: { ...CONFIG, workspace: root, workingDirectory: root },
    stateDirectory: path.join(root, 'state'), documentApi,
    async createCopilot(_config, options) {
      const tool = options.extraTools.find((entry) => entry.name === 'read_lark_document');
      return {
        async ask() {
          const denied = await tool.handler({ document: 'https://tenant.feishu.cn/docx/other' }, {});
          assert.equal(denied.error.code, 'not_authorized');
          const result = await tool.handler({ document: ownerUrl }, {});
          assert.equal(result.data.document.content, '授权正文');
          return 'ok';
        },
        async stop() {},
      };
    },
  });
  const group = await createGroup({
    chatId: 'oc_synthetic', senderType: 'user',
    originalOwnerMessage: { source: 'feishu-owner-raw-v1', messageType: 'text', rawContent: JSON.stringify({ text: ownerUrl }) },
  });
  t.after(() => group.stop());
  assert.equal(await group.ask(JSON.stringify({ text: ownerUrl })), 'ok');
  assert.deepEqual(calls, [['wiki', 'wikiNode'], ['docx', 'docToken']]);
});
