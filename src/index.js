import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SAFE_LOG_STRING = /^[a-z0-9_]{1,48}$/;
const SAFE_LOG_KEYS = new Set([
  'reason',
  'stage',
  'queueLength',
  'signal',
]);

export function createJsonLogger(output = process.stdout) {
  function write(level, event, fields = {}) {
    const safe = {
      timestamp: new Date().toISOString(),
      level,
      event: SAFE_LOG_STRING.test(event) ? event : 'log_event_invalid',
    };

    for (const [key, value] of Object.entries(fields)) {
      if (!SAFE_LOG_KEYS.has(key)) {
        continue;
      }
      if (typeof value === 'string' && SAFE_LOG_STRING.test(value)) {
        safe[key] = value;
      } else if (Number.isSafeInteger(value) && value >= 0) {
        safe[key] = value;
      }
    }

    try {
      output.write(`${JSON.stringify(safe)}\n`);
    } catch {
      // A closed stdout must not affect message handling.
    }
  }

  return {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

export function parseArguments(argv) {
  if (!Array.isArray(argv) || argv.length !== 2 || argv[0] !== '--config') {
    throw new Error('invalid_arguments');
  }

  const configPath = argv[1];
  if (typeof configPath !== 'string' || !path.isAbsolute(configPath)) {
    throw new Error('invalid_config_path');
  }
  return { configPath };
}

export async function startFeishuBridge(feishu, bridge, sessionIntegration = null) {
  if (
    !feishu ||
    typeof feishu.start !== 'function' ||
    !bridge ||
    typeof bridge.onEvent !== 'function' ||
    typeof bridge.onMenuEvent !== 'function'
  ) {
    throw new Error('invalid_feishu_bridge_dependencies');
  }
  if (
    sessionIntegration !== null &&
    typeof sessionIntegration.start !== 'function'
  ) {
    throw new Error('invalid_session_integration');
  }

  sessionIntegration?.start();
  return feishu.start(
    (event) => bridge.onEvent(event),
    (menuEvent) => bridge.onMenuEvent(menuEvent),
  );
}

export async function main({
  argv = process.argv.slice(2),
  processObject = process,
  output = process.stdout,
} = {}) {
  const logger = createJsonLogger(output);
  let configPath;
  try {
    ({ configPath } = parseArguments(argv));
  } catch {
    logger.error('startup_failed', { stage: 'arguments' });
    processObject.exitCode = 2;
    return null;
  }

  let bridge;
  let feishu;
  let copilot;
  let sessionIntegration;
  let shutdownPromise = null;
  let resolveFinished;
  const finished = new Promise((resolve) => {
    resolveFinished = resolve;
  });
  const listeners = [];

  function addProcessListener(eventName, handler) {
    processObject.on(eventName, handler);
    listeners.push([eventName, handler]);
  }

  function removeProcessListeners() {
    for (const [eventName, handler] of listeners) {
      processObject.off(eventName, handler);
    }
    listeners.length = 0;
  }

  async function shutdown({ drain, exitCode, reason }) {
    if (shutdownPromise) {
      if (!drain && bridge) {
        await bridge.stop({ drain: false });
      }
      return shutdownPromise;
    }

    logger.info('shutdown_requested', { reason });
    shutdownPromise = (async () => {
      if (bridge) {
        await bridge.stop({ drain });
      } else {
        if (feishu) {
          try {
            await feishu.stop();
          } catch {
            logger.warn('feishu_stop_failed');
          }
        }
        if (copilot) {
          try {
            await copilot.stop();
          } catch {
            logger.warn('copilot_stop_failed');
          }
        }
      }

      removeProcessListeners();
      if (Number.isInteger(exitCode)) {
        processObject.exitCode = exitCode;
      }
      logger.info('shutdown_complete');
      resolveFinished();
    })();
    return shutdownPromise;
  }

  try {
    const [
      { loadConfig },
      files,
      { createFeishu },
      { createCopilot },
      { createBridge },
      { createOwnerBinding },
      { createMemoryStore },
      { createUsageTracker },
      { createSessionBrowser },
      { createSessionIntegration },
      { createGroupCollaboration },
      { createGroupSessionFactory },
    ] = await Promise.all([
      import('./config.js'),
      import('./files.js'),
      import('./feishu.js'),
      import('./copilot.js'),
      import('./bridge.js'),
      import('./owner-binding.js'),
      import('./memory.js'),
      import('./usage.js'),
      import('./session-browser.js'),
      import('./session-integration.js'),
      import('./group-collaboration.js'),
      import('./group-session.js'),
    ]);

    let config;
    try {
      config = await loadConfig(configPath);
    } catch {
      logger.error('startup_failed', { stage: 'config' });
      processObject.exitCode = 1;
      return null;
    }

    try {
      const stateDirectory = path.join(path.dirname(configPath), 'state');
      await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
      const ownerBinding = createOwnerBinding({ config, configPath, stateDirectory });
      await ownerBinding.load();

      const createdSessionIds = new Set();
      const memoryStores = new Map();
      function getMemoryStore() {
        const userId = ownerBinding.getOwnerOpenId();
        if (!userId) return null;
        let store = memoryStores.get(userId);
        if (!store) {
          store = createMemoryStore({ configPath, userId });
          memoryStores.set(userId, store);
        }
        return store;
      }

      const usageTracker = createUsageTracker();
      feishu = createFeishu(config, { logger });
      const groupCollaboration = createGroupCollaboration({ feishu, timeoutMs: 60_000 });
      const createGroupCopilot = createGroupSessionFactory({
        createCopilot,
        config,
        stateDirectory,
        collaboration: groupCollaboration,
        documentApi: feishu,
      });
      copilot = await createCopilot(config, {
        stateDirectory,
        documentApi: feishu,
        getMemoryStore,
        usageTracker,
        onSessionCreated(info) {
          if (info && typeof info.sessionId === 'string' && info.sessionId.length > 0) {
            createdSessionIds.add(info.sessionId);
          }
        },
      });

      const sessionBrowser = createSessionBrowser();
      const sessionFacade = {
        openSessions: (input) => sessionIntegration.openSessions(input),
        recordTurn: (input) => sessionIntegration.recordTurn(input),
        recordNewSession: (input) => sessionIntegration.recordNewSession(input),
        flush: () => sessionIntegration?.flush() ?? Promise.resolve(),
        stop: () => sessionIntegration?.stop(),
      };
      bridge = await createBridge({
        config,
        feishu,
        copilot,
        files,
        ownerBinding,
        groupCollaboration,
        createGroupCopilot,
        sessionIntegration: sessionFacade,
        createdSessionIds,
        statePath: path.join(stateDirectory, 'bridge-state.json'),
        statusPath: path.join(stateDirectory, 'status.json'),
        logger,
      });
      sessionIntegration = createSessionIntegration({
        browser: sessionBrowser,
        feishu,
        logger,
        authorizeAction(action) {
          const ownerOpenId = ownerBinding.getOwnerOpenId();
          if (
            !ownerOpenId ||
            !action ||
            typeof action !== 'object' ||
            action.openId !== ownerOpenId
          ) {
            return { authorized: false };
          }
          const fallbackId = [
            'card',
            action.messageId,
            action.nonce,
            action.action,
            action.page,
            action.key ?? 'none',
          ].join(':');
          return {
            id: action.eventId ?? fallbackId,
            ownerOpenId,
            chatId: action.chatId,
            messageId: action.messageId,
            action,
          };
        },
        getTurnContext: (context) => bridge.getSessionActionContext(context),
        resumeSession: (sessionId, context) => bridge.resumeSession(sessionId, context),
      });
    } catch {
      logger.error('startup_failed', { stage: 'components' });
      await shutdown({
        drain: false,
        exitCode: 1,
        reason: 'startup_failure',
      });
      return null;
    }

    try {
      await startFeishuBridge(feishu, bridge, sessionIntegration);
      await bridge.setConnected(true);
    } catch {
      logger.error('startup_failed', { stage: 'feishu_start' });
      await shutdown({
        drain: false,
        exitCode: 1,
        reason: 'startup_failure',
      });
      return null;
    }

    const handleSignal = (signalName) => () => {
      const firstSignal = shutdownPromise === null;
      void shutdown({
        drain: firstSignal,
        exitCode: 0,
        reason: signalName,
      });
    };
    const handleFatal = () => {
      logger.error('fatal_runtime_error');
      void shutdown({
        drain: false,
        exitCode: 1,
        reason: 'fatal_error',
      });
    };

    addProcessListener('SIGINT', handleSignal('sigint'));
    addProcessListener('SIGTERM', handleSignal('sigterm'));
    addProcessListener('SIGHUP', handleSignal('sighup'));
    addProcessListener('uncaughtException', handleFatal);
    addProcessListener('unhandledRejection', handleFatal);

    logger.info('bridge_started');
    await finished;
    return { bridge };
  } catch {
    logger.error('startup_failed', { stage: 'module_import' });
    processObject.exitCode = 1;
    removeProcessListeners();
    if (bridge) {
      try {
        await bridge.stop({ drain: false });
      } catch {
        logger.warn('bridge_stop_failed');
      }
    }
    resolveFinished();
    return null;
  }
}

const invokedPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : null;

if (invokedPath === import.meta.url) {
  void main().catch(() => {
    const logger = createJsonLogger(process.stdout);
    logger.error('startup_failed', { stage: 'unhandled_bootstrap' });
    process.exitCode = 1;
  });
}
