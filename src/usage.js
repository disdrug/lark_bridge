const NANO_AIU_PER_CREDIT = 1_000_000_000;
const CREDIT_UNIT = 'credit';
const USAGE_TEXT_PREFIX = '本消息花费';
const CURRENT_INTERACTION_TYPES = new Set([
  'conversation-user',
  'conversation-agent',
  'conversation-subagent',
  'conversation-sampling',
  'conversation-compaction',
]);
const BACKGROUND_INTERACTION_TYPE = 'conversation-background';

export const USAGE_PROMPT_GUIDANCE = [
  '当用户询问 Copilot 用量时，说明每条已核实用量的回复后会显示“本消息花费 xx credit”；',
  '会话累计或实时统计可引导用户使用 `/usage` 查询。',
  '不要猜测、估算或把未核实的 token 数换算成金额；若当前消息没有显示用量，只引导用户查看 `/usage`。',
].join('');

export function getUsagePromptGuidance() {
  return USAGE_PROMPT_GUIDANCE;
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function safeGet(value, key) {
  if (!isObject(value)) {
    return undefined;
  }
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

function firstDefined(values) {
  for (const value of values) {
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function parseNonNegativeNumber(value) {
  let parsed;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    parsed = Number(value);
  } else {
    return null;
  }
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function readStatus(value, absent = 'legacy') {
  const status = firstDefined([
    safeGet(value, 'aiCreditsStatus'),
    safeGet(value, 'ai_credits_status'),
  ]);
  if (status === undefined || status === null || status === '') {
    return absent;
  }
  if (typeof status === 'string') {
    const normalized = status.toLowerCase();
    if (
      normalized === 'complete' ||
      normalized === 'partial' ||
      normalized === 'unavailable'
    ) {
      return normalized;
    }
  }
  return 'invalid';
}

function classifyUsageEvent(event) {
  const data = safeGet(event, 'data');
  const raw = firstDefined([
    safeGet(data, 'interactionType'),
    safeGet(data, 'interaction_type'),
  ]);
  if (raw === undefined || raw === null || raw === '') {
    return 'unclassified';
  }
  if (typeof raw !== 'string') {
    return 'ambiguous';
  }
  const interactionType = raw.trim().toLowerCase();
  if (interactionType.length === 0) {
    return 'unclassified';
  }
  if (interactionType === BACKGROUND_INTERACTION_TYPE) {
    return 'background';
  }
  return CURRENT_INTERACTION_TYPES.has(interactionType)
    ? 'current'
    : 'ambiguous';
}

function readNanoAiu(value) {
  if (!isObject(value)) {
    return null;
  }
  const copilotUsage = firstDefined([
    safeGet(value, 'copilotUsage'),
    safeGet(value, 'copilot_usage'),
  ]);
  const nested = isObject(copilotUsage)
    ? firstDefined([
        safeGet(copilotUsage, 'totalNanoAiu'),
        safeGet(copilotUsage, 'total_nano_aiu'),
      ])
    : undefined;
  return parseNonNegativeNumber(
    firstDefined([
      nested,
      safeGet(value, 'totalNanoAiu'),
      safeGet(value, 'total_nano_aiu'),
    ]),
  );
}

function normalizeSnapshot(value) {
  if (!isObject(value)) {
    return { verified: false, totalNanoAiu: null, reason: 'invalid' };
  }
  const totalNanoAiu = readNanoAiu(value);
  const status = readStatus(value);
  if (totalNanoAiu === null) {
    return {
      verified: false,
      totalNanoAiu: null,
      status,
      reason: 'missing',
    };
  }
  if (status === 'complete' || status === 'legacy') {
    return {
      verified: true,
      totalNanoAiu,
      status,
      reason: null,
    };
  }
  return {
    verified: false,
    totalNanoAiu: null,
    status,
    reason: 'incomplete',
  };
}

function normalizeUsageEvent(event) {
  const data = safeGet(event, 'data');
  if (!isObject(data)) {
    return { exact: false, totalNanoAiu: null, reason: 'invalid-event' };
  }
  const dataStatus = readStatus(data, 'absent');
  const eventStatus = readStatus(event, 'absent');
  const status = firstDefined([
    dataStatus === 'absent' ? undefined : dataStatus,
    eventStatus === 'absent' ? undefined : eventStatus,
    'legacy',
  ]);
  const copilotUsage = firstDefined([
    safeGet(data, 'copilotUsage'),
    safeGet(data, 'copilot_usage'),
  ]);
  const nested = isObject(copilotUsage)
    ? firstDefined([
        safeGet(copilotUsage, 'totalNanoAiu'),
        safeGet(copilotUsage, 'total_nano_aiu'),
      ])
    : undefined;
  const legacyUsage = safeGet(data, 'usage');
  const legacyTotal = isObject(legacyUsage)
    ? firstDefined([
        readNanoAiu(legacyUsage),
        readNanoAiu(safeGet(legacyUsage, 'copilotUsage')),
      ])
    : undefined;
  const totalNanoAiu = parseNonNegativeNumber(
    firstDefined([
      nested,
      safeGet(data, 'totalNanoAiu'),
      safeGet(data, 'total_nano_aiu'),
      legacyTotal,
      safeGet(event, 'totalNanoAiu'),
      safeGet(event, 'total_nano_aiu'),
    ]),
  );
  if (totalNanoAiu === null) {
    return {
      exact: false,
      totalNanoAiu: null,
      status,
      reason: 'missing',
    };
  }
  if (status === 'complete' || status === 'legacy') {
    return {
      exact: true,
      totalNanoAiu,
      status,
      reason: null,
    };
  }
  return {
    exact: false,
    totalNanoAiu: null,
    status,
    reason: 'incomplete',
  };
}

function normalizeToolUsage(usage) {
  if (!isObject(usage)) {
    return { exact: false, totalNanoAiu: null, reason: 'invalid' };
  }
  const totalNanoAiu = readNanoAiu(usage);
  if (totalNanoAiu === null) {
    return { exact: false, totalNanoAiu: null, reason: 'missing' };
  }
  return { exact: true, totalNanoAiu, reason: null };
}

function recordIdentity(event, value, fallbackSequence, kind) {
  const accounting = firstDefined([
    safeGet(value, 'accounting'),
    safeGet(safeGet(event, 'data'), 'accounting'),
  ]);
  const usageId = safeGet(accounting, 'usageId');
  const sourceSessionId = safeGet(accounting, 'sourceSessionId');
  const sequence = safeGet(accounting, 'sequence');

  if (typeof usageId === 'string' && usageId.length > 0) {
    const source =
      typeof sourceSessionId === 'string' && sourceSessionId.length > 0
        ? sourceSessionId
        : '';
    return `usage:${source}:${usageId}`;
  }
  if (
    typeof sourceSessionId === 'string' &&
    sourceSessionId.length > 0 &&
    Number.isSafeInteger(sequence)
  ) {
    return `sequence:${sourceSessionId}:${sequence}`;
  }
  const data = safeGet(event, 'data');
  const apiCallId = firstDefined([
    safeGet(data, 'apiCallId'),
    safeGet(data, 'api_call_id'),
  ]);
  if (typeof apiCallId === 'string' && apiCallId.length > 0) {
    return `api:${apiCallId}`;
  }
  if (kind === 'tool') {
    const requestId = firstDefined([
      safeGet(value, 'requestId'),
      safeGet(value, 'request_id'),
    ]);
    if (typeof requestId === 'string' && requestId.length > 0) {
      return `tool-request:${requestId}`;
    }
  }
  const eventId = safeGet(event, 'id');
  if (typeof eventId === 'string' && eventId.length > 0) {
    return `event:${eventId}`;
  }
  return `anonymous:${fallbackSequence}`;
}

function mergeClassification(left, right) {
  if (left === 'ambiguous' || right === 'ambiguous') {
    return 'ambiguous';
  }
  if (left === 'unclassified') {
    return right;
  }
  if (right === 'unclassified') {
    return left;
  }
  return left === right ? left : 'ambiguous';
}

function addCollectedEntry(target, identity, contribution, classification) {
  if (identity.startsWith('anonymous:')) {
    target.nextAnonymous += 1;
  }
  const existing = target.events.get(identity);
  if (!existing) {
    target.events.set(identity, {
      contribution,
      classification,
      conflict: classification === 'ambiguous',
    });
    return;
  }
  const amountConflict = Boolean(
    existing.contribution.exact &&
      contribution.exact &&
      existing.contribution.totalNanoAiu !== contribution.totalNanoAiu,
  );
  const mergedClassification = mergeClassification(
    existing.classification,
    classification,
  );
  target.events.set(identity, {
    contribution:
      !existing.contribution.exact && contribution.exact
        ? contribution
        : existing.contribution,
    classification: mergedClassification,
    conflict:
      existing.conflict ||
      amountConflict ||
      mergedClassification === 'ambiguous',
  });
}

function addAssistantUsageEvent(target, event) {
  const data = safeGet(event, 'data');
  addCollectedEntry(
    target,
    recordIdentity(event, data, target.nextAnonymous, 'assistant'),
    normalizeUsageEvent(event),
    classifyUsageEvent(event),
  );
}

function addToolUsageEvent(target, event) {
  const data = safeGet(event, 'data');
  const usage = firstDefined([
    safeGet(data, 'toolUsage'),
    safeGet(data, 'tool_usage'),
  ]);
  if (usage === undefined) {
    return;
  }
  addCollectedEntry(
    target,
    recordIdentity(event, usage, target.nextAnonymous, 'tool'),
    normalizeToolUsage(usage),
    'current',
  );
}

function sumCollectedUsageEvents(collected) {
  if (collected.events.size === 0) {
    return {
      hasEntries: false,
      hasBackground: false,
      attributionAmbiguous: false,
      currentVerified: false,
      currentTotalNanoAiu: null,
      currentReason: 'no-usage',
      backgroundVerified: true,
      backgroundTotalNanoAiu: 0,
    };
  }

  let currentTotal = 0;
  let currentCount = 0;
  let currentIncomplete = false;
  let backgroundTotal = 0;
  let backgroundCount = 0;
  let backgroundIncomplete = false;
  let unclassifiedTotal = 0;
  let unclassifiedCount = 0;
  let unclassifiedIncomplete = false;
  let hasAmbiguous = false;

  for (const entry of collected.events.values()) {
    const classification = entry.classification;
    if (entry.conflict || classification === 'ambiguous') {
      hasAmbiguous = true;
      continue;
    }
    const exact =
      entry.contribution.exact &&
      Number.isFinite(entry.contribution.totalNanoAiu);
    if (!exact) {
      if (classification === 'background') {
        backgroundIncomplete = true;
      } else if (classification === 'unclassified') {
        unclassifiedIncomplete = true;
      } else {
        currentIncomplete = true;
      }
      continue;
    }
    if (classification === 'background') {
      backgroundCount += 1;
      backgroundTotal += entry.contribution.totalNanoAiu;
    } else if (classification === 'unclassified') {
      unclassifiedCount += 1;
      unclassifiedTotal += entry.contribution.totalNanoAiu;
    } else {
      currentCount += 1;
      currentTotal += entry.contribution.totalNanoAiu;
    }
  }

  const hasBackground = backgroundCount > 0 || backgroundIncomplete;
  const hasUnclassified = unclassifiedCount > 0 || unclassifiedIncomplete;
  const attributionAmbiguous =
    hasAmbiguous || (hasBackground && hasUnclassified);
  if (!hasBackground) {
    currentTotal += unclassifiedTotal;
    currentCount += unclassifiedCount;
    currentIncomplete = currentIncomplete || unclassifiedIncomplete;
  }

  const currentHasEntries = currentCount > 0 || currentIncomplete;
  const currentFinite = Number.isFinite(currentTotal);
  const currentVerified =
    !attributionAmbiguous &&
    !currentIncomplete &&
    currentFinite &&
    currentHasEntries;
  const backgroundVerified =
    !hasAmbiguous &&
    !backgroundIncomplete &&
    Number.isFinite(backgroundTotal);

  return {
    hasEntries: true,
    hasBackground,
    attributionAmbiguous,
    currentVerified,
    currentTotalNanoAiu: currentVerified ? currentTotal : null,
    currentReason:
      attributionAmbiguous || currentIncomplete || !currentFinite
        ? 'incomplete'
        : currentHasEntries
          ? null
          : 'no-usage',
    backgroundVerified,
    backgroundTotalNanoAiu: backgroundVerified ? backgroundTotal : null,
  };
}

function adjustCumulativeDelta(delta, summary) {
  if (summary.attributionAmbiguous) {
    return { verified: false, reason: 'incomplete' };
  }
  if (!summary.hasBackground) {
    return { verified: true, totalNanoAiu: delta };
  }
  if (!summary.backgroundVerified) {
    return { verified: false, reason: 'incomplete' };
  }
  const adjusted = delta - summary.backgroundTotalNanoAiu;
  if (!Number.isFinite(adjusted)) {
    return { verified: false, reason: 'incomplete' };
  }
  if (adjusted < 0) {
    return {
      verified: false,
      reason: 'incomplete',
      behindDelta: true,
    };
  }
  return { verified: true, totalNanoAiu: adjusted };
}

function plainDecimalString(value) {
  const text = String(value);
  if (!/[eE]/.test(text)) {
    return text;
  }
  const [mantissa, exponentText] = text.toLowerCase().split('e');
  const exponent = Number(exponentText);
  const negative = mantissa.startsWith('-');
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const [whole, fraction = ''] = unsigned.split('.');
  const digits = `${whole}${fraction}`;
  const decimalIndex = whole.length + exponent;
  let expanded;
  if (decimalIndex <= 0) {
    expanded = `0.${'0'.repeat(-decimalIndex)}${digits}`;
  } else if (decimalIndex >= digits.length) {
    expanded = `${digits}${'0'.repeat(decimalIndex - digits.length)}`;
  } else {
    expanded = `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  }
  return negative ? `-${expanded}` : expanded;
}

function creditsTextFromNanoAiu(totalNanoAiu) {
  const plain = plainDecimalString(totalNanoAiu);
  const [whole, fraction = ''] = plain.split('.');
  const digits = `${whole}${fraction}`;
  const decimalIndex = whole.length - 9;
  let shifted;
  if (decimalIndex <= 0) {
    shifted = `0.${'0'.repeat(-decimalIndex)}${digits}`;
  } else if (decimalIndex >= digits.length) {
    shifted = `${digits}${'0'.repeat(decimalIndex - digits.length)}`;
  } else {
    shifted = `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  }
  const trimmed = shifted
    .replace(/(\.\d*?)0+$/u, '$1')
    .replace(/\.$/u, '')
    .replace(/^0+(?=\d)/u, '');
  return trimmed === '' ? '0' : trimmed;
}

export function formatUsageNotice(result) {
  try {
    if (
      !isObject(result) ||
      result.verified !== true ||
      !Number.isFinite(result.totalNanoAiu) ||
      result.totalNanoAiu < 0
    ) {
      return null;
    }
    const amount = creditsTextFromNanoAiu(result.totalNanoAiu);
    return `${USAGE_TEXT_PREFIX} ${amount} ${CREDIT_UNIT}`;
  } catch {
    return null;
  }
}

function makeUsageResult(verified, totalNanoAiu, source, reason = null) {
  const result = {
    visible: verified,
    verified,
    text: null,
    totalNanoAiu: verified ? totalNanoAiu : null,
    credits: verified ? totalNanoAiu / NANO_AIU_PER_CREDIT : null,
    source: verified ? source : 'unavailable',
    reason: verified ? null : reason,
  };
  result.text = formatUsageNotice(result);
  if (verified && result.text === null) {
    return makeUsageResult(false, null, 'unavailable', 'format-failed');
  }
  return Object.freeze(result);
}

function hiddenUsage(reason) {
  return makeUsageResult(false, null, 'unavailable', reason);
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error('usage RPC timed out'));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function readRpcSnapshot(session, timeoutMs) {
  try {
    const rpc = safeGet(session, 'rpc');
    const usage = safeGet(rpc, 'usage');
    let getMetrics = safeGet(usage, 'getMetrics');
    if (typeof getMetrics !== 'function') {
      getMetrics = safeGet(usage, 'get_metrics');
    }
    if (typeof getMetrics !== 'function') {
      return { ...normalizeSnapshot(null), reason: 'rpc-unavailable' };
    }
    const metrics = await withTimeout(
      Promise.resolve().then(() => getMetrics.call(usage)),
      timeoutMs,
    );
    return normalizeSnapshot(metrics);
  } catch {
    return { ...normalizeSnapshot(null), reason: 'rpc-failed' };
  }
}

function sessionKey(session) {
  const sessionId = safeGet(session, 'sessionId');
  return typeof sessionId === 'string' && sessionId.length > 0
    ? sessionId
    : null;
}

function snapshotFromEvent(event) {
  const data = safeGet(event, 'data');
  return normalizeSnapshot(data);
}

export function createUsageTracker(options = {}) {
  let requestedTimeout = Number.NaN;
  try {
    const configuredTimeout = safeGet(options, 'rpcTimeoutMs');
    if (
      typeof configuredTimeout === 'number' ||
      typeof configuredTimeout === 'string'
    ) {
      requestedTimeout = Number(configuredTimeout);
    }
  } catch {
    requestedTimeout = Number.NaN;
  }
  const rpcTimeoutMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(requestedTimeout, 10_000)
      : 1_000;
  let activeControl = null;
  let generation = 0;
  const lastSnapshots = new Map();

  function cleanupControl(control) {
    for (const unsubscribe of control.unsubscribers.splice(0)) {
      if (typeof unsubscribe === 'function') {
        try {
          unsubscribe();
        } catch {
          // Usage tracking must never affect the Copilot turn.
        }
      }
    }
  }

  function cancelActive() {
    if (!activeControl) {
      return;
    }
    const control = activeControl;
    activeControl = null;
    control.cancelled = true;
    cleanupControl(control);
  }

  async function beginTurn(session, options = {}) {
    cancelActive();
    const turnGeneration = generation;
    const key = sessionKey(session);
    const cachedSnapshot = key ? lastSnapshots.get(key) ?? null : null;
    const collected = { events: new Map(), nextAnonymous: 0 };
    const control = {
      cancelled: false,
      unsubscribers: [],
      lastSnapshotEvent: null,
    };
    activeControl = control;

    const before = await readRpcSnapshot(session, rpcTimeoutMs);
    if (control.cancelled || turnGeneration !== generation) {
      cleanupControl(control);
      return {
        async finish() {
          return hiddenUsage('cancelled');
        },
        cancel() {},
      };
    }

    const subscribe = (type, handler) => {
      try {
        const on = safeGet(session, 'on');
        if (typeof on !== 'function') {
          return;
        }
        const unsubscribe = on.call(session, type, (event) => {
          if (control.cancelled) {
            return;
          }
          try {
            handler(event);
          } catch {
            // Event parsing failures degrade to hidden usage only.
          }
        });
        if (typeof unsubscribe === 'function') {
          control.unsubscribers.push(unsubscribe);
        }
      } catch {
        // Subscription support is an optional fallback.
      }
    };

    subscribe('assistant.usage', (event) => {
      addAssistantUsageEvent(collected, event);
    });
    subscribe('tool.execution_complete', (event) => {
      addToolUsageEvent(collected, event);
    });
    for (const snapshotType of [
      'session.usage_checkpoint',
      'session.shutdown',
    ]) {
      subscribe(snapshotType, (event) => {
        const snapshot = snapshotFromEvent(event);
        if (snapshot.verified) {
          control.lastSnapshotEvent = snapshot;
        }
      });
    }

    let finishPromise = null;
    const turn = {
      async finish() {
        if (finishPromise) {
          return finishPromise;
        }
        finishPromise = (async () => {
          try {
            control.cancelled = true;
            cleanupControl(control);
            if (activeControl === control) {
              activeControl = null;
            }
            if (turnGeneration !== generation) {
              return hiddenUsage('cancelled');
            }

            const after = await readRpcSnapshot(session, rpcTimeoutMs);
            if (turnGeneration !== generation) {
              return hiddenUsage('cancelled');
            }

            const eventSummary = sumCollectedUsageEvents(collected);
            if (
              before.verified &&
              after.verified &&
              after.totalNanoAiu >= before.totalNanoAiu
            ) {
              const rpcDelta = after.totalNanoAiu - before.totalNanoAiu;
              const adjusted = adjustCumulativeDelta(rpcDelta, eventSummary);
              if (!adjusted.verified) {
                if (
                  adjusted.behindDelta &&
                  eventSummary.currentVerified &&
                  eventSummary.currentTotalNanoAiu > 0
                ) {
                  return makeUsageResult(
                    true,
                    eventSummary.currentTotalNanoAiu,
                    'assistant.usage',
                  );
                }
                return hiddenUsage(adjusted.reason);
              }
              if (adjusted.totalNanoAiu > 0) {
                return makeUsageResult(
                  true,
                  adjusted.totalNanoAiu,
                  'rpc-delta',
                );
              }
              if (eventSummary.currentVerified) {
                if (eventSummary.currentTotalNanoAiu > 0) {
                  return makeUsageResult(
                    true,
                    eventSummary.currentTotalNanoAiu,
                    'assistant.usage',
                  );
                }
                return makeUsageResult(true, 0, 'rpc-delta');
              }
              if (eventSummary.hasBackground) {
                return hiddenUsage('no-usage');
              }
              if (eventSummary.hasEntries) {
                return hiddenUsage('incomplete');
              }
              return makeUsageResult(true, 0, 'rpc-delta');
            }

            if (eventSummary.attributionAmbiguous) {
              return hiddenUsage('incomplete');
            }
            if (eventSummary.currentVerified) {
              return makeUsageResult(
                true,
                eventSummary.currentTotalNanoAiu,
                'assistant.usage',
              );
            }

            const postSnapshot = control.lastSnapshotEvent;
            if (key && postSnapshot?.verified) {
              lastSnapshots.set(key, postSnapshot);
            }
            const snapshotBaseline = cachedSnapshot?.verified
              ? cachedSnapshot
              : options.freshSession === true
                ? { verified: true, totalNanoAiu: 0 }
                : null;
            if (
              snapshotBaseline?.verified &&
              postSnapshot?.verified &&
              postSnapshot.totalNanoAiu >= snapshotBaseline.totalNanoAiu
            ) {
              const rawSnapshotDelta =
                postSnapshot.totalNanoAiu - snapshotBaseline.totalNanoAiu;
              const adjusted = adjustCumulativeDelta(
                rawSnapshotDelta,
                eventSummary,
              );
              if (adjusted.verified) {
                if (
                  adjusted.totalNanoAiu === 0 &&
                  eventSummary.hasBackground &&
                  !eventSummary.currentVerified
                ) {
                  return hiddenUsage('no-usage');
                }
                return makeUsageResult(
                  true,
                  adjusted.totalNanoAiu,
                  'snapshot-delta',
                );
              }
              if (eventSummary.hasBackground) {
                return hiddenUsage('incomplete');
              }
            }

            return hiddenUsage(
              eventSummary.currentReason === 'incomplete'
                ? 'incomplete'
                : eventSummary.hasBackground
                  ? 'incomplete'
                  : 'no-usage',
            );
          } catch {
            return hiddenUsage('error');
          }
        })();
        return finishPromise;
      },
      cancel() {
        control.cancelled = true;
        cleanupControl(control);
        if (activeControl === control) {
          activeControl = null;
        }
      },
    };
    return turn;
  }

  function reset() {
    generation += 1;
    cancelActive();
    lastSnapshots.clear();
  }

  return Object.freeze({
    beginTurn,
    reset,
  });
}
