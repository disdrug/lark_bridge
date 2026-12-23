#!/usr/bin/env node

// Manual-only smoke test. Never run from automated tests.
// Usage: node scripts/smoke-copilot.js <absolute-path-to-copilot>

import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CopilotSession } from '@microsoft/copilot-sdk';

import {
  checkCopilotAuth,
  createCopilot,
} from '../src/copilot.js';

const SMOKE_PREFIX = 'larkbridge-copilot-smoke-';

function printSafe(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function beginRuntimeModelCapture() {
  const originalOn = CopilotSession.prototype.on;
  const wiredSessions = new WeakSet();
  const reports = {
    sessionStarts: [],
    currentModels: [],
    usageCalls: [],
    pendingCurrentModels: [],
  };

  const safeString = (value) =>
    typeof value === 'string' && value.length > 0 && value.length <= 128
      ? value
      : null;
  const safeInteger = (value) =>
    Number.isSafeInteger(value) && value >= 0 ? value : null;

  CopilotSession.prototype.on = function onCaptured(type, handler) {
    if (!wiredSessions.has(this)) {
      wiredSessions.add(this);
      originalOn.call(this, 'session.start', (event) => {
        if (!event || event.agentId || !event.data) {
          return;
        }
        reports.sessionStarts.push({
          selectedModel: safeString(event.data.selectedModel),
          reasoningEffort: safeString(event.data.reasoningEffort),
          contextTier: safeString(event.data.contextTier),
        });
      });
      originalOn.call(this, 'assistant.usage', (event) => {
        if (!event || event.agentId || !event.data) {
          return;
        }
        reports.usageCalls.push({
          model: safeString(event.data.model),
          reasoningEffort: safeString(event.data.reasoningEffort),
          maxPromptTokens: safeInteger(event.data.maxPromptTokens),
          isAuto: typeof event.data.isAuto === 'boolean' ? event.data.isAuto : null,
        });
      });
      const pending = Promise.resolve()
        .then(() => this.rpc.model.getCurrent())
        .then(
          (current) => {
            reports.currentModels.push({
              modelId: safeString(current?.modelId),
              reasoningEffort: safeString(current?.reasoningEffort),
              contextTier: safeString(current?.contextTier),
            });
          },
          () => {},
        );
      reports.pendingCurrentModels.push(pending);
    }
    return originalOn.call(this, type, handler);
  };

  return {
    reports,
    async settle() {
      await Promise.allSettled(reports.pendingCurrentModels);
      return {
        sessionStarts: reports.sessionStarts,
        currentModels: reports.currentModels,
        usageCalls: reports.usageCalls,
      };
    },
    restore() {
      CopilotSession.prototype.on = originalOn;
    },
  };
}

function hasConsistentLocalDefaultModel(runtimeEvidence) {
  const currentModels = runtimeEvidence.currentModels.map((entry) => entry.modelId);
  const selectedModels = runtimeEvidence.sessionStarts
    .map((entry) => entry.selectedModel)
    .filter((model) => model !== null);
  const usageCalls = runtimeEvidence.usageCalls;

  if (
    currentModels.length === 0 ||
    runtimeEvidence.sessionStarts.length === 0 ||
    usageCalls.length === 0 ||
    currentModels.some((model) => model === null) ||
    usageCalls.some((entry) => entry.model === null)
  ) {
    return false;
  }

  const currentModelSet = new Set(currentModels);
  const autoMode =
    currentModelSet.has('auto') ||
    usageCalls.some((entry) => entry.isAuto === true);
  if (autoMode) {
    return true;
  }
  return (
    selectedModels.every((model) => currentModelSet.has(model)) &&
    usageCalls.every((entry) => currentModelSet.has(entry.model))
  );
}

async function directoryContainsSentinels(directory, sentinels) {
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      let info;
      try {
        info = await lstat(child);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) {
        continue;
      }
      if (info.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (!info.isFile() || info.size > 2 * 1024 * 1024) {
        continue;
      }
      let bytes;
      try {
        bytes = await readFile(child);
      } catch {
        continue;
      }
      for (const sentinel of sentinels) {
        if (bytes.includes(Buffer.from(sentinel, 'utf8'))) {
          return true;
        }
      }
    }
  }
  return false;
}

async function run() {
  const copilotPath = process.argv[2];
  if (
    process.argv.length !== 3 ||
    typeof copilotPath !== 'string' ||
    !path.isAbsolute(copilotPath)
  ) {
    printSafe({ ok: false, stage: 'arguments', code: 'INVALID_USAGE' });
    return 1;
  }

  let stage = 'prepare';
  let tempRoot = null;
  let copilot = null;
  let runtimeCapture = null;
  const report = { ok: false };

  try {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), SMOKE_PREFIX));
    const workspace = path.join(tempRoot, 'workspace');
    const runtime = path.join(tempRoot, 'runtime');
    await mkdir(workspace);
    await mkdir(runtime);

    const secretSentinel = `synthetic-app-secret-${randomBytes(8).toString('hex')}`;
    const ownerSentinel = `ou_smoke_${randomBytes(8).toString('hex')}`;
    const marker = `larkbridge-smoke-ok-${randomBytes(8).toString('hex')}`;
    const config = {
      appId: `cli_smoke_${randomBytes(6).toString('hex')}`,
      appSecret: secretSentinel,
      allowedOpenIds: [ownerSentinel],
      workspace,
      copilotPath,
    };

    stage = 'auth';
    const auth = await checkCopilotAuth(copilotPath);
    report.auth = auth;

    stage = 'create';
    runtimeCapture = beginRuntimeModelCapture();
    copilot = await createCopilot(config, { stateDirectory: runtime });

    const firstDeltas = [];
    const secondDeltas = [];
    stage = 'ask1';
    const firstPrompt = [
      'Use the real local file tools available in this Copilot session.',
      'Do not use shell, network, MCP, or any other tool for this file operation.',
      `Create a UTF-8 text file named smoke.txt in the workspace root containing exactly: ${marker}`,
      'Then read smoke.txt back with an available local file-read tool.',
      'Reply with only the exact text you read and nothing else.',
    ].join(' ');
    const firstFinal = await copilot.ask(firstPrompt, (delta) => {
      if (typeof delta === 'string') {
        firstDeltas.push(delta);
      }
    });

    let writtenContent = null;
    try {
      writtenContent = await readFile(path.join(workspace, 'smoke.txt'), 'utf8');
    } catch {
      writtenContent = null;
    }

    stage = 'ask2';
    const secondPrompt =
      'Without calling any tool, reply with only the exact text written to smoke.txt in the previous turn.';
    const secondFinal = await copilot.ask(secondPrompt, (delta) => {
      if (typeof delta === 'string') {
        secondDeltas.push(delta);
      }
    });

    stage = 'scan';
    const secretLeakFound =
      (await directoryContainsSentinels(workspace, [
        secretSentinel,
        ownerSentinel,
      ])) ||
      (await directoryContainsSentinels(runtime, [
        secretSentinel,
        ownerSentinel,
      ]));

    const firstDeltaText = firstDeltas.join('');
    const secondDeltaText = secondDeltas.join('');
    const runtimeEvidence = await runtimeCapture.settle();
    report.ask1 = {
      deltaEvents: firstDeltas.length,
      deltaChars: firstDeltaText.length,
      finalLength: typeof firstFinal === 'string' ? firstFinal.length : 0,
      finalMatches: typeof firstFinal === 'string' && firstFinal.trim() === marker,
      fileWritten: writtenContent === marker,
    };
    report.ask2 = {
      deltaEvents: secondDeltas.length,
      deltaChars: secondDeltaText.length,
      finalLength: typeof secondFinal === 'string' ? secondFinal.length : 0,
      finalMatches: typeof secondFinal === 'string' && secondFinal.trim() === marker,
    };
    report.runtime = runtimeEvidence;
    report.runtimeModelPolicy = 'cli-local-default';
    report.runtimeModelVerified = hasConsistentLocalDefaultModel(runtimeEvidence);
    report.secretLeakFound = secretLeakFound;
    report.ok =
      auth.authenticated === true &&
      report.ask1.deltaEvents > 0 &&
      report.ask1.finalMatches &&
      report.ask1.fileWritten &&
      report.ask2.finalMatches &&
      report.runtimeModelVerified === true &&
      report.secretLeakFound === false;
  } catch (error) {
    report.ok = false;
    report.stage = stage;
    report.code =
      error && typeof error === 'object' && typeof error.code === 'string'
        ? error.code
        : 'UNEXPECTED_ERROR';
  } finally {
    if (copilot) {
      try {
        await copilot.stop();
      } catch {
        // Sanitized result is already captured.
      }
    }
    if (runtimeCapture) {
      runtimeCapture.restore();
    }
    if (tempRoot) {
      const resolvedRoot = path.resolve(tempRoot);
      const resolvedTemp = path.resolve(os.tmpdir());
      if (
        path.dirname(resolvedRoot) === resolvedTemp &&
        path.basename(resolvedRoot).startsWith(SMOKE_PREFIX)
      ) {
        await rm(resolvedRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  printSafe(report);
  return report.ok ? 0 : 1;
}

process.exitCode = await run();
