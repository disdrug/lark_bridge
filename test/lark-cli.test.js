import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  compareLarkCliVersions,
  createLarkDocumentReader,
  createLarkDocumentTool,
  findLarkCliCandidates,
  isSupportedLarkCliVersion,
  parseLarkCliVersion,
  validDocumentReference,
} from '../src/lark-document.js';
import {
  documentReadStatus,
  ensureLarkCli,
  isManagedLarkCli,
  LARK_CLI_MARKER,
  LARK_CLI_MARKER_CONTENT,
  LARK_CLI_VERSION,
} from '../scripts/lib/lark-cli.js';

const SECRET = 'synthetic-secret-cli-test-51';
const APP_ID = 'cli_synthetic_app';

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lark-cli-test-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const stateDirectory = path.join(root, 'state');
  await fsp.mkdir(stateDirectory, { mode: 0o700 });
  return { root, stateDirectory };
}

async function createManagedCli(appSupportDir, contents = 'old-managed-fixture') {
  const packageDir = path.join(appSupportDir, 'lark-cli', 'node_modules', '@larksuite', 'cli');
  const binary = path.join(packageDir, 'bin', 'lark-cli');
  await fsp.mkdir(path.dirname(binary), { recursive: true });
  await fsp.writeFile(binary, contents, { mode: 0o700 });
  await fsp.writeFile(path.join(appSupportDir, 'lark-cli', LARK_CLI_MARKER), LARK_CLI_MARKER_CONTENT);
  return binary;
}

function fakeChild(action, { customProbes = false } = {}) {
  return (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit('close', null)); return true; };
    queueMicrotask(async () => {
      try {
        const result = !customProbes && args[0] === '--version'
          ? { stdout: `lark-cli version ${LARK_CLI_VERSION}\n` }
          : !customProbes && args[0] === 'docs' && args[2] === '--help'
            ? {}
          : await action(executable, args, options);
        if (result.stdout) child.stdout.write(result.stdout);
        if (result.stderr) child.stderr.write(result.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', result.status ?? 0);
      } catch (error) {
        child.emit('error', error);
      }
    });
    return child;
  };
}

test('docx and wiki URLs and document tokens are accepted without accepting flags or non-HTTPS URLs', () => {
  for (const document of ['https://tenant.feishu.cn/docx/abc123',
    'https://tenant.feishu.cn/wiki/abc123#share-part', 'doc_token-123']) {
    assert.equal(validDocumentReference(document), true);
  }
  for (const document of ['--help', 'http://tenant.feishu.cn/wiki/token',
    'https://user:pass@tenant.feishu.cn/docx/token', 'https://tenant.feishu.cn/other/token', 'x\ny']) {
    assert.equal(validDocumentReference(document), false);
  }
});

test('CLI version parsing accepts real output variants without a minimum-version gate', () => {
  assert.equal(parseLarkCliVersion('lark-cli version 1.0.101\n'), '1.0.101');
  assert.equal(parseLarkCliVersion('lark-cli 1.0.102\n'), '1.0.102');
  assert.equal(parseLarkCliVersion('@larksuite/cli/1.0.102 darwin-arm64\n'), '1.0.102');
  assert.equal(parseLarkCliVersion('v1.0.103\n'), '1.0.103');
  assert.equal(parseLarkCliVersion('warning: cached\nlark-cli version 1.0.104\n'), '1.0.104');
  assert.equal(parseLarkCliVersion('not a version'), null);
  assert.equal(isSupportedLarkCliVersion('lark-cli version 1.0.100'), true);
  assert.equal(isSupportedLarkCliVersion('lark-cli version 1.0.101'), true);
  assert.equal(isSupportedLarkCliVersion('lark-cli version 1.0.102'), true);
  assert.equal(compareLarkCliVersions('1.0.102', '1.0.101') > 0, true);
  assert.equal(compareLarkCliVersions('1.0.102', '1.0.102') === 0, true);
  assert.equal(compareLarkCliVersions('1.0.102', '1.0.102-beta.1') > 0, true);
});

test('candidate discovery keeps distinct private and PATH executables in order', async (t) => {
  const { root } = await fixture(t);
  const appSupportDir = path.join(root, 'support');
  const privateBinary = path.join(appSupportDir, 'lark-cli', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli');
  const pathDir = path.join(root, 'bin');
  const pathBinary = path.join(pathDir, 'lark-cli');
  await fsp.mkdir(path.dirname(privateBinary), { recursive: true });
  await fsp.mkdir(pathDir);
  await fsp.writeFile(privateBinary, 'private fixture', { mode: 0o700 });
  await fsp.writeFile(pathBinary, 'PATH fixture', { mode: 0o700 });
  const result = findLarkCliCandidates({ appSupportDir, homeDir: root,
    env: { PATH: [pathDir, pathDir].join(path.delimiter) }, systemDirectories: [] });
  assert.deepEqual(result, [await fsp.realpath(privateBinary), await fsp.realpath(pathBinary)]);
});

test('an npm shim with a missing binary is skipped without running or repairing it', async (t) => {
  const { root } = await fixture(t);
  const packageDir = path.join(root, 'node_modules', '@larksuite', 'cli');
  const binDir = path.join(root, 'bin');
  const shim = path.join(packageDir, 'scripts', 'run.js');
  await fsp.mkdir(path.dirname(shim), { recursive: true });
  await fsp.mkdir(binDir);
  await fsp.writeFile(shim, 'fixture only', { mode: 0o700 });
  await fsp.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@larksuite/cli' }));
  const alias = path.join(binDir, 'lark-cli');
  await fsp.writeFile(alias, 'shim fixture', { mode: 0o700 });
  const fsApi = Object.assign(Object.create(fs), {
    realpathSync: (target) => target === alias ? shim : fs.realpathSync(target),
  });
  const options = { env: { PATH: binDir }, homeDir: root, systemDirectories: [], fsApi };
  assert.deepEqual(findLarkCliCandidates(options), []);
  const native = path.join(packageDir, 'bin', 'lark-cli');
  await fsp.mkdir(path.dirname(native));
  await fsp.writeFile(native, 'existing binary fixture', { mode: 0o700 });
  assert.deepEqual(findLarkCliCandidates(options), [await fsp.realpath(native)]);
});

test('macOS without the Bridge API fails closed before invoking a CLI or writing credentials', async (t) => {
  const { stateDirectory } = await fixture(t);
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET }, stateDirectory,
    platform: 'darwin', env: {},
    findCandidates: () => { throw new Error('must not inspect CLI'); },
    spawn: () => { throw new Error('must not run CLI'); } });
  const result = await read('token');
  assert.equal(result.error.code, 'isolation_unavailable');
  assert.deepEqual(await fsp.readdir(stateDirectory), []);
  assert.deepEqual(documentReadStatus({ status: 'installed' }, 'darwin'),
    { status: 'available', backend: 'feishu_api' });
  assert.deepEqual(documentReadStatus({ status: 'unavailable', reason: 'npm_missing' }, 'linux'),
    { status: 'unavailable', reason: 'npm_missing' });
});

test('runtime skips broken and incompatible candidates before reading with a verified one', async (t) => {
  const { stateDirectory } = await fixture(t);
  const calls = [];
  const spawn = fakeChild(async (exe, args, options) => {
    calls.push([exe, ...args]);
    assert.equal(JSON.stringify(options.env).includes(SECRET), false);
    if (exe === '/managed-broken') return { status: 1 };
    if (args[0] === '--version') return { stdout: `lark-cli version ${LARK_CLI_VERSION}\n` };
    if (args[2] === '--help') return { status: exe === '/path-no-fetch' ? 1 : 0 };
    assert.equal(exe, '/path-usable');
    const config = JSON.parse(await fsp.readFile(path.join(options.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8'));
    assert.equal(Object.hasOwn(config.apps[0], 'dpopMode'), false);
    return { stdout: JSON.stringify({ ok: true, identity: 'bot', data: { content: 'ok' } }) };
  }, { customProbes: true });
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET }, stateDirectory,
    platform: 'linux', env: {}, spawn,
    findCandidates: () => ['/managed-broken', '/path-no-fetch', '/path-usable'] });
  assert.equal((await read('token')).ok, true);
  assert.deepEqual(calls.map((call) => call[0]), [
    '/managed-broken', '/path-no-fetch', '/path-no-fetch',
    '/path-usable', '/path-usable', '/path-usable',
  ]);
  assert.deepEqual(await fsp.readdir(path.join(stateDirectory, 'lark-cli-tmp')), []);
});

test('explicit macOS CLI read uses the normal HOME and default DPoP with a separate temporary config', async (t) => {
  const { root, stateDirectory } = await fixture(t);
  await fsp.rmdir(stateDirectory);
  const userConfig = path.join(root, '.lark-cli', 'config.json');
  await fsp.mkdir(path.dirname(userConfig));
  await fsp.writeFile(userConfig, 'existing CLI configuration');
  const calls = [];
  const spawn = fakeChild(async (exe, args, options) => {
    calls.push([exe, ...args]);
    assert.equal(JSON.stringify(args).includes(SECRET), false);
    assert.equal(JSON.stringify(options.env).includes(SECRET), false);
    if (exe === '/broken-private') return { status: 1 };
    if (args[0] === '--version') return { stdout: `lark-cli version ${LARK_CLI_VERSION}\n` };
    if (args[2] === '--help') return {};
    assert.equal(options.env.HOME, root);
    assert.notEqual(options.env.LARKSUITE_CLI_CONFIG_DIR, path.dirname(userConfig));
    const config = JSON.parse(await fsp.readFile(path.join(options.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8'));
    assert.equal(Object.hasOwn(config.apps[0], 'dpopMode'), false);
    assert.equal(config.apps[0].appSecret.source, 'file');
    assert.equal(await fsp.readFile(config.apps[0].appSecret.id, 'utf8'), SECRET);
    return { stdout: JSON.stringify({ ok: true, identity: 'bot', data: { document: { content: 'ok' } } }) };
  }, { customProbes: true });
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET }, stateDirectory,
    platform: 'darwin', allowCliOnMac: true, cliHome: root, env: { HOME: root }, spawn,
    findCandidates: () => ['/broken-private', '/working-path'] });
  const result = await read('https://tenant.feishu.cn/wiki/wikiToken');
  assert.equal(result.ok, true, JSON.stringify({ result, calls }));
  assert.deepEqual(calls.map(([exe]) => exe), ['/broken-private', '/working-path', '/working-path', '/working-path']);
  assert.equal(await fsp.readFile(userConfig, 'utf8'), 'existing CLI configuration');
  assert.deepEqual(await fsp.readdir(path.join(stateDirectory, 'lark-cli-tmp')), []);
});

test('document reads use bot identity and temporary isolated credentials, then remove them', async (t) => {
  const { root, stateDirectory } = await fixture(t);
  const existingConfig = path.join(root, 'existing-cli-config');
  await fsp.writeFile(existingConfig, 'preserve');
  const calls = [];
  const spawn = fakeChild(async (executable, args, options) => {
    calls.push({ executable, args, options });
    assert.deepEqual(args.slice(0, 5), ['docs', '+fetch', '--as', 'bot', '--doc']);
    assert.equal(args.includes(SECRET), false);
    assert.equal(JSON.stringify(options.env).includes(SECRET), false);
    assert.notEqual(options.env.HOME, root);
    const config = JSON.parse(await fsp.readFile(path.join(options.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8'));
    assert.equal(config.strictMode, 'bot');
    assert.equal(config.apps[0].appId, APP_ID);
    assert.equal(config.apps[0].defaultAs, 'bot');
    assert.equal(Object.hasOwn(config.apps[0], 'dpopMode'), false);
    const secretFile = config.apps[0].appSecret.id;
    assert.equal(config.apps[0].appSecret.source, 'file');
    assert.equal(await fsp.readFile(secretFile, 'utf8'), SECRET);
    if (process.platform !== 'win32') {
      assert.equal((await fsp.stat(secretFile)).mode & 0o077, 0);
      assert.equal((await fsp.stat(options.env.LARKSUITE_CLI_CONFIG_DIR)).mode & 0o077, 0);
    }
    return { stdout: JSON.stringify({ ok: true, identity: 'bot', data: { document: { content: 'authorized content' } } }) };
  });
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET }, stateDirectory,
    env: { HOME: root, PATH: root, OTHER_SECRET: SECRET }, spawn,
    platform: 'linux', findCandidates: () => ['/fake/lark-cli'] });
  for (const document of ['https://tenant.feishu.cn/docx/doc_token', 'https://tenant.feishu.cn/wiki/wiki_token']) {
    const result = await read(document);
    assert.equal(result.ok, true);
    assert.equal(result.data.document.content, 'authorized content');
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(await fsp.readdir(path.join(stateDirectory, 'lark-cli-tmp')), []);
  assert.equal(await fsp.readFile(existingConfig, 'utf8'), 'preserve');
});

test('permission, authentication, unavailable, and secret-bearing responses are safe and explicit', async (t) => {
  const { stateDirectory } = await fixture(t);
  const makeReader = (result, findCandidates = () => ['/fake/cli']) => createLarkDocumentReader({
    config: { appId: APP_ID, appSecret: SECRET }, stateDirectory, env: {},
    platform: 'linux', findCandidates, spawn: fakeChild(async () => result),
  });
  const denied = await makeReader({ status: 1, stderr: JSON.stringify({ ok: false,
    error: { type: 'permission', message: SECRET } }) })('doc_token');
  assert.equal(denied.error.code, 'permission_denied');
  assert.match(denied.error.message, /权限/u);
  assert.equal(JSON.stringify(denied).includes(SECRET), false);
  const auth = await makeReader({ status: 1, stderr: JSON.stringify({ ok: false,
    error: { type: 'authentication' } }) })('doc_token');
  assert.equal(auth.error.code, 'authentication_failed');
  const policy = await makeReader({ status: 1, stderr: JSON.stringify({ ok: false,
    error: { type: 'authentication', subtype: 'dpop_required' } }) })('doc_token');
  assert.equal(policy.error.code, 'token_policy');
  assert.equal((await makeReader({}, () => [])('doc_token')).error.code, 'unavailable');
  assert.equal((await makeReader({ stdout: JSON.stringify({ ok: true, identity: 'bot', data: SECRET }) })('doc_token')).error.code, 'failed');
  assert.equal((await makeReader({ stdout: JSON.stringify({ ok: true, identity: 'user', data: {} }) })('doc_token')).error.code, 'failed');
  assert.deepEqual(await fsp.readdir(path.join(stateDirectory, 'lark-cli-tmp')), []);
});

test('an unparseable CLI version is rejected before credentials are written', async (t) => {
  const { stateDirectory } = await fixture(t);
  let calls = 0;
  const spawn = (_exe, args) => {
    calls += 1;
    assert.deepEqual(args, ['--version']);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout.write('not-a-version\n');
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  };
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET }, stateDirectory,
    env: {}, spawn, platform: 'linux', findCandidates: () => ['/fake/cli'] });
  assert.equal((await read('token')).error.code, 'unavailable');
  assert.equal(calls, 1);
  assert.deepEqual(await fsp.readdir(path.join(stateDirectory, 'lark-cli-tmp')), []);
});

test('tool executes only during its active session and propagates cancellation', async (t) => {
  const { stateDirectory } = await fixture(t);
  let turn = { sessionId: 'session-a' };
  let calls = 0;
  const tool = createLarkDocumentTool({ defineTool: (name, options) => ({ name, ...options }),
    currentTurn: () => turn, config: { appId: APP_ID, appSecret: SECRET }, stateDirectory, env: {},
    platform: 'linux', findCandidates: () => ['/fake/cli'], spawn: fakeChild(async () => {
      calls += 1;
      return { stdout: JSON.stringify({ ok: true, identity: 'bot', data: { content: 'ok' } }) };
    }) });
  assert.equal(tool.name, 'read_lark_document');
  assert.equal((await tool.handler({ document: 'token' }, { sessionId: 'other' })).error.code, 'cancelled');
  assert.equal((await tool.handler({ document: 'token', extra: true }, { sessionId: 'session-a' })).error.code, 'invalid_document');
  assert.equal((await tool.handler({ document: 'token' }, { sessionId: 'session-a' })).ok, true);
  turn = null;
  assert.equal((await tool.handler({ document: 'token' }, { sessionId: 'session-a' })).error.code, 'cancelled');
  assert.equal(calls, 1);
});

test('cancelled reads terminate the CLI and remove temporary credentials', async (t) => {
  const { stateDirectory } = await fixture(t);
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  let killed = false;
  const versionSpawn = fakeChild(async () => ({}));
  const spawn = (executable, args, options) => {
    if (args[0] === '--version' || (args[0] === 'docs' && args[2] === '--help')) {
      return versionSpawn(executable, args, options);
    }
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { killed = true; queueMicrotask(() => child.emit('close', null)); return true; };
    ready();
    return child;
  };
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET }, stateDirectory,
    env: {}, spawn, platform: 'linux', findCandidates: () => ['/fake/cli'] });
  const controller = new AbortController();
  const pending = read('token', { signal: controller.signal });
  await started;
  controller.abort();
  assert.equal((await pending).error.code, 'cancelled');
  assert.equal(killed, true);
  assert.deepEqual(await fsp.readdir(path.join(stateDirectory, 'lark-cli-tmp')), []);
});

test('stale private credential directories are removed when the reader starts', async (t) => {
  const { stateDirectory } = await fixture(t);
  const root = path.join(stateDirectory, 'lark-cli-tmp');
  const stale = path.join(root, 'read-99999999-orphan');
  await fsp.mkdir(stale, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(stale, 'secret'), SECRET, { mode: 0o600 });
  const old = new Date(Date.now() - 20 * 60 * 1000);
  await fsp.utimes(stale, old, old);
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET }, stateDirectory,
    env: {}, platform: 'linux', findCandidates: () => [] });
  assert.equal((await read('token')).error.code, 'unavailable');
  assert.deepEqual(await fsp.readdir(root), []);
});

test('runtime selects the newest usable local candidate without any npm query', async (t) => {
  const { stateDirectory } = await fixture(t);
  const calls = [];
  const versions = new Map([
    ['/candidate/old', '1.0.101'],
    ['/candidate/newer', '1.0.103'],
    ['/candidate/no-fetch', '1.0.104'],
    ['/candidate/broken', '1.0.100'],
  ]);
  const spawn = fakeChild(async (exe, args) => {
    calls.push([exe, ...args]);
    if (args[0] === '--version') return { stdout: `lark-cli version ${versions.get(exe)}\n` };
    if (args[0] === 'docs' && args[2] === '--help') {
      return { status: exe === '/candidate/no-fetch' ? 1 : 0 };
    }
    assert.equal(exe, '/candidate/newer');
    return { stdout: JSON.stringify({ ok: true, identity: 'bot', data: { content: 'newest' } }) };
  }, { customProbes: true });
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET },
    stateDirectory, platform: 'linux', env: {}, spawn,
    findCandidates: () => ['/candidate/old', '/candidate/broken', '/candidate/no-fetch', '/candidate/newer'] });
  const result = await read('token');
  assert.equal(result.ok, true);
  assert.equal(result.data.content, 'newest');
  assert.equal(calls.some(([exe, arg]) => exe.includes('npm') || arg === 'view' || arg === 'install'), false);
  assert.equal(calls.filter(([exe, arg]) => exe === '/candidate/newer' && arg === '--version').length, 1);
});

test('installer selects the newest usable candidate consistently and never installs an older copy', async (t) => {
  const { root } = await fixture(t);
  const layout = { homeDir: root, appSupportDir: root, runtimeDir: root, pathImpl: path };
  const calls = [];
  const result = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => ['/installed/old', '/installed/new'],
    spawn: (exe, args) => {
      calls.push([exe, ...args]);
      if (args[0] === 'view') return { status: 0, stdout: JSON.stringify('1.0.102') };
      if (args[0] === '--version') {
        return { status: 0, stdout: `lark-cli version ${exe === '/installed/new' ? '1.0.102' : '1.0.101'}\n` };
      }
      return { status: 0 };
    } });
  assert.deepEqual(result, { status: 'available', version: '1.0.102' });
  assert.equal(calls.some((call) => call[1] === 'install'), false);
});

test('installer checks latest stable, reuses current or newer usable CLI, and bounds the query', async (t) => {
  const { root } = await fixture(t);
  const layout = { homeDir: root, appSupportDir: root, runtimeDir: root, pathImpl: path };
  for (const [candidate, latest] of [['1.0.101', '1.0.101'], ['1.0.103', '1.0.101']]) {
    const calls = [];
    const result = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
      npmPath: '/fake/npm', findCandidates: () => ['/existing/lark-cli'],
      spawn: (exe, args, options) => {
        calls.push({ exe, args, options });
        if (args[0] === 'view') return { status: 0, stdout: JSON.stringify(latest) };
        if (args[0] === '--version') return { status: 0, stdout: `lark-cli version ${candidate}\n` };
        return { status: 0 };
      } });
    assert.deepEqual(result, { status: 'available', version: candidate });
    const queries = calls.filter((call) => call.args[0] === 'view');
    assert.equal(queries.length, 1);
    assert.equal(queries[0].exe, '/fake/npm');
    assert.equal(queries[0].args.includes('--fetch-retries=0'), true);
    assert.equal(queries[0].args.includes('--fetch-timeout=5000'), true);
    assert.equal(queries[0].options.timeout, 10_000);
    assert.equal(queries[0].options.env.npm_config_fetch_retries, '0');
    assert.equal(calls.some((call) => call.args[0] === 'install'), false);
    assert.equal(calls.filter((call) => call.exe === '/existing/lark-cli').length, 2);
  }
});

test('installer skips unusable candidates and reuses a later verified PATH CLI', async (t) => {
  const { root } = await fixture(t);
  const layout = { homeDir: root, appSupportDir: root, runtimeDir: root, pathImpl: path };
  const calls = [];
  const result = await ensureLarkCli({ layout, env: { PATH: root, SECRET }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => ['/managed-broken', '/path-no-fetch', '/path-usable'],
    spawn: (exe, args, options) => {
      calls.push([exe, ...args]);
      assert.equal(JSON.stringify(options.env).includes(SECRET), false);
      if (args[0] === 'view') return { status: 0, stdout: JSON.stringify(LARK_CLI_VERSION) };
      if (exe === '/managed-broken') throw new Error('broken');
      if (args[0] === '--version') return { status: 0, stdout: `lark-cli version ${LARK_CLI_VERSION}\n` };
      return { status: exe === '/path-no-fetch' ? 1 : 0 };
    } });
  assert.deepEqual(result, { status: 'available', version: LARK_CLI_VERSION });
  assert.deepEqual(calls.map((call) => call[0]), [
    '/managed-broken', '/path-no-fetch', '/path-no-fetch', '/path-usable', '/path-usable', '/fake/npm',
  ]);
  assert.equal(calls.filter((call) => call[0] === '/path-no-fetch').length, 2);
  assert.equal(calls.some((call) => call.includes('install')), false);
});

test('installer stages the latest stable official CLI when missing and degrades cleanly', async (t) => {
  const { root } = await fixture(t);
  const appSupportDir = path.join(root, 'support');
  await fsp.mkdir(appSupportDir);
  const layout = { homeDir: root, appSupportDir, runtimeDir: root, pathImpl: path };
  const latest = '1.0.102';
  const calls = [];
  const spawn = (exe, args, options) => {
    calls.push({ exe, args, options });
    if (args[0] === 'view') return { status: 0, stdout: JSON.stringify(latest) };
    if (args[0] === 'install') {
      const stage = args[args.indexOf('--prefix') + 1];
      fs.mkdirSync(path.join(stage, 'node_modules', '@larksuite', 'cli', 'scripts'), { recursive: true });
      return { status: 0 };
    }
    if (args[0]?.endsWith(path.join('scripts', 'install.js'))) {
      const bin = path.join(path.dirname(path.dirname(args[0])), 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'lark-cli'), 'fixture', { mode: 0o700 });
      return { status: 0 };
    }
    if (args[0] === '--version') return { status: 0, stdout: `lark-cli version ${latest}\n` };
    return { status: 0 };
  };
  const result = await ensureLarkCli({ layout, env: { PATH: root, SECRET }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => [], spawn });
  assert.deepEqual(result, { status: 'installed', version: latest });
  const installCall = calls.find((call) => call.args[0] === 'install');
  const queryCall = calls.find((call) => call.args[0] === 'view');
  assert.equal(installCall.args.includes(`@larksuite/cli@${latest}`), true);
  assert.equal(installCall.args.includes('--ignore-scripts'), true);
  assert.equal(queryCall.options.timeout, 10_000);
  assert.equal(JSON.stringify(calls).includes(SECRET), false);
  const installedBinary = path.join(appSupportDir, 'lark-cli', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli');
  assert.equal(await fsp.readFile(installedBinary, 'utf8'), 'fixture');
  assert.equal(await isManagedLarkCli(appSupportDir), true);

  const failRoot = path.join(root, 'failure');
  await fsp.mkdir(failRoot);
  const failure = await ensureLarkCli({ layout: { ...layout, appSupportDir: failRoot },
    env: { PATH: root }, nodePath: process.execPath, npmPath: '/fake/npm', findCandidates: () => [],
    spawn: (exe, args) => args[0] === 'view'
      ? { status: 0, stdout: JSON.stringify(latest) }
      : { status: 1 } });
  assert.deepEqual(failure, { status: 'unavailable', reason: 'install_failed' });
  assert.deepEqual(await fsp.readdir(failRoot), []);

  const offlineRoot = path.join(root, 'offline');
  await fsp.mkdir(offlineRoot);
  const offline = await ensureLarkCli({ layout: { ...layout, appSupportDir: offlineRoot },
    env: { PATH: root }, nodePath: process.execPath, npmPath: '/fake/npm', findCandidates: () => [],
    spawn: () => ({ status: 1 }) });
  assert.deepEqual(offline, { status: 'unavailable', reason: 'version_query_failed' });
  assert.deepEqual(await fsp.readdir(offlineRoot), []);

  await fsp.mkdir(path.join(failRoot, 'lark-cli'));
  await fsp.writeFile(path.join(failRoot, 'lark-cli', 'user-file'), 'keep');
  const existing = await ensureLarkCli({ layout: { ...layout, appSupportDir: failRoot },
    env: { PATH: root }, nodePath: process.execPath, npmPath: '/fake/npm', findCandidates: () => [],
    spawn: () => ({ status: 1 }) });
  assert.deepEqual(existing, { status: 'unavailable', reason: 'existing_install_unusable' });
  assert.equal(await isManagedLarkCli(failRoot), false);
  assert.equal(await fsp.readFile(path.join(failRoot, 'lark-cli', 'user-file'), 'utf8'), 'keep');
});

test('old global CLI is updated in the managed directory without modifying global or user config', async (t) => {
  const { root, stateDirectory } = await fixture(t);
  const appSupportDir = path.join(root, 'support');
  await fsp.mkdir(appSupportDir);
  await createManagedCli(appSupportDir, 'old-managed-fixture');
  const layout = { homeDir: root, appSupportDir, runtimeDir: path.join(root, 'runtime'), pathImpl: path };
  const globalDir = path.join(root, 'global-bin');
  const globalCli = path.join(globalDir, 'lark-cli');
  await fsp.mkdir(globalDir);
  await fsp.writeFile(globalCli, 'global-user-owned-fixture', { mode: 0o700 });
  const homeConfig = path.join(root, '.lark-cli', 'config.json');
  await fsp.mkdir(path.dirname(homeConfig), { recursive: true });
  await fsp.writeFile(homeConfig, '{"login":"preserved"}\n');

  const latest = '1.0.102';
  let installedVersion;
  const spawn = (exe, args) => {
    if (args[0] === 'view') return { status: 0, stdout: JSON.stringify(latest) };
    if (exe === globalCli) {
      if (args[0] === '--version') return { status: 0, stdout: 'lark-cli version 1.0.101\n' };
      return { status: 0 };
    }
    if (args[0] === 'install') {
      const stage = args[args.indexOf('--prefix') + 1];
      installedVersion = args.at(-1).split('@').at(-1);
      fs.mkdirSync(path.join(stage, 'node_modules', '@larksuite', 'cli', 'scripts'), { recursive: true });
      return { status: 0 };
    }
    if (args[0]?.endsWith(path.join('scripts', 'install.js'))) {
      const bin = path.join(path.dirname(path.dirname(args[0])), 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'lark-cli'), 'new-managed-fixture', { mode: 0o700 });
      return { status: 0 };
    }
    if (args[0] === '--version') return { status: 0, stdout: `lark-cli version ${latest}\n` };
    return { status: 0 };
  };
  const result = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => [globalCli], spawn });
  assert.deepEqual(result, { status: 'installed', version: latest });
  assert.equal(installedVersion, latest);
  assert.equal(await fsp.readFile(globalCli, 'utf8'), 'global-user-owned-fixture');
  assert.equal(await fsp.readFile(homeConfig, 'utf8'), '{"login":"preserved"}\n');
  const privateBinary = path.join(appSupportDir, 'lark-cli', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli');
  assert.equal(await fsp.readFile(privateBinary, 'utf8'), 'new-managed-fixture');
  assert.equal(await isManagedLarkCli(appSupportDir), true);
  assert.equal(await fsp.readFile(path.join(appSupportDir, 'lark-cli', LARK_CLI_MARKER), 'utf8'),
    LARK_CLI_MARKER_CONTENT);
  assert.equal((await fsp.readdir(appSupportDir)).some((name) => name.startsWith('.lark-cli-stage-')), false);

  const runtimeSpawn = fakeChild(async (exe, args) => {
    if (args[0] === '--version') return { stdout: `lark-cli version ${exe === privateBinary ? latest : '1.0.101'}\n` };
    if (args[0] === 'docs' && args[2] === '--help') return {};
    assert.equal(exe, privateBinary);
    return { stdout: JSON.stringify({ ok: true, identity: 'bot', data: { content: 'updated' } }) };
  }, { customProbes: true });
  const read = createLarkDocumentReader({ config: { appId: APP_ID, appSecret: SECRET },
    stateDirectory, platform: 'linux', env: {}, spawn: runtimeSpawn,
    findCandidates: () => [globalCli, privateBinary] });
  const runtimeResult = await read('token');
  assert.equal(runtimeResult.ok, true);
  assert.equal(runtimeResult.data.content, 'updated');
});

test('a functional pre-1.0.101 CLI remains usable when updates are offline or fail', async (t) => {
  const { root } = await fixture(t);
  const appSupportDir = path.join(root, 'support');
  await fsp.mkdir(appSupportDir);
  const oldBinary = await createManagedCli(appSupportDir, 'pre-baseline-managed-fixture');
  const layout = { homeDir: root, appSupportDir, runtimeDir: root, pathImpl: path };
  const spawnOld = (exe, args) => {
    if (args[0] === 'view') return { status: 1 };
    if (exe === oldBinary && args[0] === '--version') {
      return { status: 0, stdout: 'lark-cli version 1.0.99\n' };
    }
    if (exe === oldBinary) return { status: 0 };
    return { status: 1 };
  };
  const offline = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => [oldBinary], spawn: spawnOld });
  assert.deepEqual(offline, { status: 'available', version: '1.0.99' });

  const failedUpgrade = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => [oldBinary],
    spawn: (exe, args) => {
      if (args[0] === 'view') return { status: 0, stdout: JSON.stringify('1.0.102') };
      return spawnOld(exe, args);
    } });
  assert.deepEqual(failedUpgrade, { status: 'available', version: '1.0.99' });
  assert.equal(await fsp.readFile(oldBinary, 'utf8'), 'pre-baseline-managed-fixture');
  assert.equal(await isManagedLarkCli(appSupportDir), true);
});

test('failed or offline managed updates preserve the previous CLI and login configuration', async (t) => {
  const { root } = await fixture(t);
  const appSupportDir = path.join(root, 'support');
  await fsp.mkdir(appSupportDir);
  const oldBinary = await createManagedCli(appSupportDir, 'old-managed-fixture');
  const layout = { homeDir: root, appSupportDir, runtimeDir: root, pathImpl: path };
  const homeConfig = path.join(root, '.lark-cli', 'config.json');
  await fsp.mkdir(path.dirname(homeConfig), { recursive: true });
  await fsp.writeFile(homeConfig, '{"login":"preserved"}\n');

  const offline = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => [oldBinary],
    spawn: (exe, args) => {
      if (args[0] === 'view') return { status: 1 };
      if (exe === oldBinary && args[0] === '--version') return { status: 0, stdout: 'lark-cli version 1.0.101\n' };
      return { status: exe === oldBinary ? 0 : 1 };
    } });
  assert.deepEqual(offline, { status: 'available', version: '1.0.101' });

  const failedInstall = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => [oldBinary],
    spawn: (exe, args) => {
      if (args[0] === 'view') return { status: 0, stdout: JSON.stringify('1.0.102') };
      if (exe === oldBinary && args[0] === '--version') return { status: 0, stdout: 'lark-cli version 1.0.101\n' };
      if (exe === oldBinary) return { status: 0 };
      if (args[0] === 'install') return { status: 1 };
      return { status: 1 };
    } });
  assert.deepEqual(failedInstall, { status: 'available', version: '1.0.101' });

  const corruptInstall = await ensureLarkCli({ layout, env: { PATH: root }, nodePath: process.execPath,
    npmPath: '/fake/npm', findCandidates: () => [oldBinary],
    spawn: (exe, args) => {
      if (args[0] === 'view') return { status: 0, stdout: JSON.stringify('1.0.102') };
      if (exe === oldBinary && args[0] === '--version') return { status: 0, stdout: 'lark-cli version 1.0.101\n' };
      if (exe === oldBinary) return { status: 0 };
      if (args[0] === 'install') {
        const stage = args[args.indexOf('--prefix') + 1];
        fs.mkdirSync(path.join(stage, 'node_modules', '@larksuite', 'cli', 'scripts'), { recursive: true });
        return { status: 0 };
      }
      if (args[0]?.endsWith(path.join('scripts', 'install.js'))) {
        const bin = path.join(path.dirname(path.dirname(args[0])), 'bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, 'lark-cli'), 'corrupt-fixture', { mode: 0o700 });
        return { status: 0 };
      }
      if (args[0] === '--version') return { status: 0, stdout: 'lark-cli version 1.0.101\n' };
      return { status: 0 };
    } });
  assert.deepEqual(corruptInstall, { status: 'available', version: '1.0.101' });

  assert.equal(await fsp.readFile(oldBinary, 'utf8'), 'old-managed-fixture');
  assert.equal(await fsp.readFile(path.join(appSupportDir, 'lark-cli', LARK_CLI_MARKER), 'utf8'),
    LARK_CLI_MARKER_CONTENT);
  assert.equal(await fsp.readFile(homeConfig, 'utf8'), '{"login":"preserved"}\n');
  assert.deepEqual(await fsp.readdir(appSupportDir), ['lark-cli']);
});
