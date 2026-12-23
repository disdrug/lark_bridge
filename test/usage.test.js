import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createUsageTracker,
  formatUsageNotice,
  getUsagePromptGuidance,
  USAGE_PROMPT_GUIDANCE,
} from '../src/usage.js';

const CREDIT = 1_000_000_000;

function complete(totalNanoAiu) {
  return { totalNanoAiu, aiCreditsStatus: 'complete' };
}

function createFakeSession({
  sessionId = 'session-test',
  snapshots = [],
  onError = false,
} = {}) {
  const handlers = new Map();
  let snapshotIndex = 0;
  let unsubscribeCalls = 0;

  const session = {
    sessionId,
    emittedTypes: [],
    get unsubscribeCalls() {
      return unsubscribeCalls;
    },
    rpc: {
      usage: {
        async getMetrics() {
          if (snapshotIndex >= snapshots.length) {
            throw new Error('no snapshot');
          }
          const next = snapshots[snapshotIndex];
          snapshotIndex += 1;
          return typeof next === 'function' ? next() : next;
        },
      },
    },
    on(type, handler) {
      if (onError) {
        throw new Error('subscription failed');
      }
      session.emittedTypes.push(type);
      const entries = handlers.get(type) ?? [];
      entries.push(handler);
      handlers.set(type, entries);
      return () => {
        unsubscribeCalls += 1;
        const current = handlers.get(type) ?? [];
        handlers.set(
          type,
          current.filter((entry) => entry !== handler),
        );
      };
    },
    emit(type, event) {
      for (const handler of [...(handlers.get(type) ?? [])]) {
        handler(event);
      }
    },
  };
  return session;
}

function exactUsageEvent({
  id = 'event-1',
  usageId = 'usage-1',
  sourceSessionId = 'source-1',
  sequence = 1,
  totalNanoAiu = CREDIT,
  status = 'complete',
  placement = 'copilotUsage',
  agentId,
  interactionType,
} = {}) {
  const data = {};
  if (interactionType !== undefined) {
    data.interactionType = interactionType;
  }
  if (status !== undefined) {
    data.aiCreditsStatus = status;
  }
  if (placement === 'copilotUsage') {
    data.copilotUsage = { totalNanoAiu };
  } else if (placement === 'legacyTopLevel') {
    data.totalNanoAiu = totalNanoAiu;
  } else if (placement === 'snakeCase') {
    data.copilot_usage = { total_nano_aiu: totalNanoAiu };
  }
  if (usageId !== undefined) {
    data.accounting = {
      usageId,
      sourceSessionId,
      sequence,
    };
  }
  const event = {
    id,
    type: 'assistant.usage',
    data,
  };
  if (agentId) {
    event.agentId = agentId;
  }
  return event;
}

function snapshotEvent(type, totalNanoAiu, { status, snakeCase = false } = {}) {
  const data = snakeCase
    ? { total_nano_aiu: totalNanoAiu }
    : { totalNanoAiu };
  if (status) {
    data.aiCreditsStatus = status;
  }
  return { id: `${type}-event`, type, data };
}

test('RPC cumulative delta is authoritative and is not added to event usage', async () => {
  const session = createFakeSession({
    snapshots: [complete(5 * CREDIT), complete(8.5 * CREDIT)],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);

  session.emit(
    'assistant.usage',
    exactUsageEvent({ usageId: 'ignored-1', sequence: 1, totalNanoAiu: CREDIT }),
  );
  session.emit(
    'assistant.usage',
    exactUsageEvent({ usageId: 'ignored-2', sequence: 2, totalNanoAiu: 2 * CREDIT }),
  );

  const result = await turn.finish();
  assert.equal(result.verified, true);
  assert.equal(result.source, 'rpc-delta');
  assert.equal(result.totalNanoAiu, 3.5 * CREDIT);
  assert.equal(result.text, '本消息花费 3.5 credit');
  assert.equal(session.unsubscribeCalls, 4);
});

test('resumed session uses only the new-turn delta instead of the whole session total', async () => {
  const session = createFakeSession({
    snapshots: [complete(12 * CREDIT), complete(12.75 * CREDIT)],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  const result = await turn.finish();

  assert.equal(result.source, 'rpc-delta');
  assert.equal(result.totalNanoAiu, 0.75 * CREDIT);
  assert.equal(result.text, '本消息花费 0.75 credit');
});

test('assistant.usage fallback sums multiple calls and deduplicates replayed usage identities', async () => {
  const session = createFakeSession({
    snapshots: [
      { totalNanoAiu: 10 * CREDIT, aiCreditsStatus: 'partial' },
      { totalNanoAiu: 13 * CREDIT, aiCreditsStatus: 'partial' },
    ],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);

  const first = exactUsageEvent({
    id: 'first',
    usageId: 'usage-a',
    sequence: 1,
    totalNanoAiu: 1.25 * CREDIT,
  });
  session.emit('assistant.usage', first);
  session.emit('assistant.usage', { ...first, id: 'first-replayed-after-resume' });
  session.emit(
    'assistant.usage',
    exactUsageEvent({
      id: 'subagent-call',
      usageId: 'usage-b',
      sequence: 2,
      totalNanoAiu: 0.5 * CREDIT,
      agentId: 'subagent-1',
    }),
  );
  session.emit(
    'assistant.usage',
    exactUsageEvent({
      id: 'legacy-call',
      usageId: undefined,
      sourceSessionId: undefined,
      sequence: undefined,
      totalNanoAiu: 0.25 * CREDIT,
      status: undefined,
      placement: 'legacyTopLevel',
    }),
  );

  const result = await turn.finish();
  assert.equal(result.verified, true);
  assert.equal(result.source, 'assistant.usage');
  assert.equal(result.totalNanoAiu, 2 * CREDIT);
  assert.equal(result.text, '本消息花费 2 credit');
});

test('event fallback combines model calls and separately metered tool usage', async () => {
  const session = createFakeSession({ snapshots: [] });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  const rootCall = exactUsageEvent({
    id: 'root-call',
    usageId: 'usage-root',
    sequence: 1,
    totalNanoAiu: 1.25 * CREDIT,
    interactionType: 'conversation-agent',
  });
  session.emit('assistant.usage', rootCall);
  session.emit('assistant.usage', { ...rootCall, id: 'root-replay' });
  session.emit('assistant.usage', exactUsageEvent({
    id: 'subagent-call',
    usageId: 'usage-subagent',
    sequence: 2,
    totalNanoAiu: 0.25 * CREDIT,
    interactionType: 'conversation-subagent',
    agentId: 'subagent-1',
  }));

  const toolUsage = {
    accounting: {
      sourceSessionId: 'tool-source',
      usageId: 'usage-tool',
      sequence: 1,
    },
    requestId: 'tool-request-1',
    copilotUsage: { totalNanoAiu: 0.5 * CREDIT },
  };
  const toolEvent = {
    id: 'tool-complete',
    type: 'tool.execution_complete',
    agentId: 'subagent-1',
    data: {
      toolCallId: 'call-1',
      turnId: 'turn-1',
      toolUsage,
    },
  };
  session.emit('tool.execution_complete', toolEvent);
  session.emit('tool.execution_complete', { ...toolEvent, id: 'tool-replay' });
  session.emit('tool.execution_complete', {
    id: 'tool-without-metering',
    type: 'tool.execution_complete',
    data: { toolCallId: 'call-2', turnId: 'turn-2' },
  });

  const result = await turn.finish();
  assert.equal(result.verified, true);
  assert.equal(result.source, 'assistant.usage');
  assert.equal(result.totalNanoAiu, 2 * CREDIT);
  assert.equal(result.text, '本消息花费 2 credit');
});

test('RPC delta subtracts explicitly classified background usage', async () => {
  const session = createFakeSession({
    snapshots: [complete(5 * CREDIT), complete(9 * CREDIT)],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  session.emit('assistant.usage', exactUsageEvent({
    id: 'background',
    usageId: 'usage-background',
    totalNanoAiu: 1.5 * CREDIT,
    interactionType: 'conversation-background',
  }));
  session.emit('assistant.usage', exactUsageEvent({
    id: 'current',
    usageId: 'usage-current',
    totalNanoAiu: 2.5 * CREDIT,
    interactionType: 'conversation-agent',
  }));

  const result = await turn.finish();
  assert.equal(result.verified, true);
  assert.equal(result.source, 'rpc-delta');
  assert.equal(result.totalNanoAiu, 2.5 * CREDIT);
  assert.equal(result.text, '本消息花费 2.5 credit');
});

test('background usage that cannot be isolated or classified hides the result', async () => {
  const incompleteSession = createFakeSession({
    snapshots: [complete(5 * CREDIT), complete(8 * CREDIT)],
  });
  const tracker = createUsageTracker();
  const incompleteTurn = await tracker.beginTurn(incompleteSession);
  incompleteSession.emit('assistant.usage', exactUsageEvent({
    id: 'partial-background',
    usageId: 'usage-background',
    totalNanoAiu: CREDIT,
    status: 'partial',
    interactionType: 'conversation-background',
  }));
  const incomplete = await incompleteTurn.finish();
  assert.equal(incomplete.visible, false);
  assert.equal(incomplete.reason, 'incomplete');

  const ambiguousSession = createFakeSession({ snapshots: [] });
  const ambiguousTurn = await tracker.beginTurn(ambiguousSession);
  ambiguousSession.emit('assistant.usage', exactUsageEvent({
    id: 'background',
    usageId: 'usage-background',
    interactionType: 'conversation-background',
  }));
  ambiguousSession.emit('assistant.usage', exactUsageEvent({
    id: 'unclassified',
    usageId: 'usage-unclassified',
  }));
  const ambiguous = await ambiguousTurn.finish();
  assert.equal(ambiguous.visible, false);
  assert.equal(ambiguous.reason, 'incomplete');

  const unknownSession = createFakeSession({ snapshots: [] });
  const unknownTurn = await tracker.beginTurn(unknownSession);
  unknownSession.emit('assistant.usage', exactUsageEvent({
    id: 'unknown-type',
    usageId: 'usage-unknown',
    interactionType: 'conversation-future',
  }));
  const unknown = await unknownTurn.finish();
  assert.equal(unknown.visible, false);
  assert.equal(unknown.reason, 'incomplete');
});

test('delayed RPC accounting still uses isolated current-turn receipts', async () => {
  const session = createFakeSession({
    snapshots: [complete(5 * CREDIT), complete(5 * CREDIT)],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  session.emit('assistant.usage', exactUsageEvent({
    id: 'background',
    usageId: 'usage-background',
    totalNanoAiu: CREDIT,
    interactionType: 'conversation-background',
  }));
  session.emit('assistant.usage', exactUsageEvent({
    id: 'current',
    usageId: 'usage-current',
    totalNanoAiu: 2 * CREDIT,
    interactionType: 'conversation-compaction',
  }));

  const result = await turn.finish();
  assert.equal(result.verified, true);
  assert.equal(result.source, 'assistant.usage');
  assert.equal(result.totalNanoAiu, 2 * CREDIT);
  assert.equal(result.text, '本消息花费 2 credit');
});

test('explicit complete zero is shown while unavailable zero remains hidden', async () => {
  const zeroSession = createFakeSession({
    snapshots: [complete(0), complete(0)],
  });
  const tracker = createUsageTracker();
  const zeroTurn = await tracker.beginTurn(zeroSession);
  const zero = await zeroTurn.finish();
  assert.equal(zero.verified, true);
  assert.equal(zero.source, 'rpc-delta');
  assert.equal(zero.text, '本消息花费 0 credit');

  const unavailableSession = createFakeSession({
    snapshots: [
      { totalNanoAiu: 0, aiCreditsStatus: 'unavailable' },
      { totalNanoAiu: 0, aiCreditsStatus: 'unavailable' },
    ],
  });
  const unavailableTurn = await tracker.beginTurn(unavailableSession);
  const unavailable = await unavailableTurn.finish();
  assert.equal(unavailable.visible, false);
  assert.equal(unavailable.text, null);
});

test('a complete zero assistant.usage record is shown without an RPC snapshot', async () => {
  const session = createFakeSession({ snapshots: [] });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  session.emit(
    'assistant.usage',
    exactUsageEvent({ totalNanoAiu: 0, status: 'complete' }),
  );

  const result = await turn.finish();
  assert.equal(result.verified, true);
  assert.equal(result.source, 'assistant.usage');
  assert.equal(result.text, '本消息花费 0 credit');
});

test('sub-nano rounding does not turn tiny positive usage into zero or scientific notation', async () => {
  const session = createFakeSession({
    snapshots: [complete(0), complete(1)],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  const result = await turn.finish();

  assert.equal(result.verified, true);
  assert.equal(result.totalNanoAiu, 1);
  assert.equal(result.text, '本消息花费 0.000000001 credit');
});

test('legacy numeric fields work and legacy cost multipliers are never treated as credits', async () => {
  const legacySession = createFakeSession({
    snapshots: [
      { total_nano_aiu: String(CREDIT) },
      { total_nano_aiu: String(2.5 * CREDIT) },
    ],
  });
  const tracker = createUsageTracker();
  const legacyTurn = await tracker.beginTurn(legacySession);
  const legacy = await legacyTurn.finish();
  assert.equal(legacy.source, 'rpc-delta');
  assert.equal(legacy.text, '本消息花费 1.5 credit');

  const multiplierOnlySession = createFakeSession({ snapshots: [] });
  const multiplierTurn = await tracker.beginTurn(multiplierOnlySession);
  multiplierOnlySession.emit('assistant.usage', {
    id: 'multiplier-only',
    type: 'assistant.usage',
    data: {
      cost: 25,
      request_multiplier: 5,
      copilotUsage: {},
    },
  });
  const multiplierOnly = await multiplierTurn.finish();
  assert.equal(multiplierOnly.visible, false);
  assert.equal(multiplierOnly.text, null);
});

test('snapshot delta fallback uses one cumulative source and reset clears its baseline', async () => {
  const session = createFakeSession({ snapshots: [] });
  const tracker = createUsageTracker();

  const firstTurn = await tracker.beginTurn(session, { freshSession: true });
  session.emit(
    'session.usage_checkpoint',
    snapshotEvent('session.usage_checkpoint', 2 * CREDIT, {
      snakeCase: true,
    }),
  );
  const first = await firstTurn.finish();
  assert.equal(first.verified, true);
  assert.equal(first.source, 'snapshot-delta');
  assert.equal(first.text, '本消息花费 2 credit');

  const secondTurn = await tracker.beginTurn(session);
  session.emit(
    'session.shutdown',
    snapshotEvent('session.shutdown', 5 * CREDIT),
  );
  const second = await secondTurn.finish();
  assert.equal(second.source, 'snapshot-delta');
  assert.equal(second.text, '本消息花费 3 credit');

  tracker.reset();
  const thirdTurn = await tracker.beginTurn(session);
  session.emit(
    'session.usage_checkpoint',
    snapshotEvent('session.usage_checkpoint', 9 * CREDIT),
  );
  const third = await thirdTurn.finish();
  assert.equal(third.visible, false);
  assert.equal(third.text, null);
});

test('partial or missing source evidence is collapsed instead of displaying a subtotal', async () => {
  const session = createFakeSession({
    snapshots: [
      { totalNanoAiu: 4 * CREDIT, aiCreditsStatus: 'partial' },
      { totalNanoAiu: 6 * CREDIT, aiCreditsStatus: 'partial' },
    ],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  session.emit(
    'assistant.usage',
    exactUsageEvent({ usageId: 'exact', sequence: 1, totalNanoAiu: CREDIT }),
  );
  session.emit(
    'assistant.usage',
    exactUsageEvent({
      id: 'partial-price',
      usageId: 'partial',
      sequence: 2,
      totalNanoAiu: CREDIT,
      status: 'partial',
      placement: 'legacyTopLevel',
    }),
  );

  const result = await turn.finish();
  assert.equal(result.visible, false);
  assert.equal(result.text, null);
  assert.equal(result.reason, 'incomplete');
});

test('tracking failures and hung RPC calls degrade safely without affecting the turn', async () => {
  const brokenSession = {};
  Object.defineProperties(brokenSession, {
    sessionId: { get: () => 'broken-session' },
    rpc: {
      get() {
        throw new Error('broken rpc getter');
      },
    },
    on: {
      get() {
        return () => {
          throw new Error('broken subscription');
        };
      },
    },
  });
  const tracker = createUsageTracker({ rpcTimeoutMs: 15 });
  const brokenTurn = await tracker.beginTurn(brokenSession);
  const broken = await brokenTurn.finish();
  assert.equal(broken.visible, false);
  assert.equal(broken.text, null);

  const timedSession = createFakeSession({ snapshots: [] });
  timedSession.rpc.usage.getMetrics = () => new Promise(() => {});
  const started = Date.now();
  const hungTurn = await tracker.beginTurn(timedSession);
  timedSession.emit(
    'assistant.usage',
    exactUsageEvent({ usageId: 'after-timeout', totalNanoAiu: CREDIT }),
  );
  const hung = await hungTurn.finish();
  assert.ok(Date.now() - started < 500);
  assert.equal(hung.source, 'assistant.usage');
  assert.equal(hung.text, '本消息花费 1 credit');
});

test('reset during a pending baseline cancels the turn without subscribing', async () => {
  let resolveMetrics;
  const pending = new Promise((resolve) => {
    resolveMetrics = resolve;
  });
  const session = createFakeSession({ snapshots: [() => pending] });
  const tracker = createUsageTracker({ rpcTimeoutMs: 1_000 });

  const turnPromise = tracker.beginTurn(session);
  tracker.reset();
  resolveMetrics(complete(CREDIT));
  const turn = await turnPromise;
  const result = await turn.finish();

  assert.equal(result.visible, false);
  assert.equal(result.text, null);
  assert.equal(session.unsubscribeCalls, 0);
});

test('delayed RPC accounting cannot hide exact same-turn usage as zero', async () => {
  const session = createFakeSession({
    snapshots: [complete(4 * CREDIT), complete(4 * CREDIT)],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  session.emit(
    'assistant.usage',
    exactUsageEvent({ usageId: 'delayed', totalNanoAiu: 0.5 * CREDIT }),
  );

  const result = await turn.finish();
  assert.equal(result.source, 'assistant.usage');
  assert.equal(result.text, '本消息花费 0.5 credit');

  const incompleteSession = createFakeSession({
    snapshots: [complete(4 * CREDIT), complete(4 * CREDIT)],
  });
  const incompleteTurn = await tracker.beginTurn(incompleteSession);
  incompleteSession.emit(
    'assistant.usage',
    exactUsageEvent({
      id: 'delayed-unpriced',
      usageId: 'delayed-unpriced',
      totalNanoAiu: undefined,
      status: 'unavailable',
      placement: 'legacyTopLevel',
    }),
  );
  const incomplete = await incompleteTurn.finish();
  assert.equal(incomplete.visible, false);
  assert.equal(incomplete.text, null);
});

test('nested legacy event usage fields are accepted', async () => {
  const session = createFakeSession({ snapshots: [] });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session);
  session.emit('assistant.usage', {
    id: 'nested-legacy',
    type: 'assistant.usage',
    data: {
      usage: {
        copilotUsage: { totalNanoAiu: 0.125 * CREDIT },
      },
    },
  });

  const result = await turn.finish();
  assert.equal(result.source, 'assistant.usage');
  assert.equal(result.text, '本消息花费 0.125 credit');
});

test('exact event fallback is not added to or replaced by a cumulative snapshot', async () => {
  const session = createFakeSession({
    snapshots: [
      { totalNanoAiu: 9 * CREDIT, aiCreditsStatus: 'partial' },
      { totalNanoAiu: 12 * CREDIT, aiCreditsStatus: 'partial' },
    ],
  });
  const tracker = createUsageTracker();
  const turn = await tracker.beginTurn(session, { freshSession: true });
  session.emit(
    'assistant.usage',
    exactUsageEvent({ usageId: 'one-source', totalNanoAiu: CREDIT }),
  );
  session.emit(
    'session.usage_checkpoint',
    snapshotEvent('session.usage_checkpoint', 2 * CREDIT),
  );

  const result = await turn.finish();
  assert.equal(result.source, 'assistant.usage');
  assert.equal(result.totalNanoAiu, CREDIT);
  assert.equal(result.text, '本消息花费 1 credit');
});

test('formatting and prompt guidance fail closed and expose the /usage lookup path', () => {
  assert.equal(formatUsageNotice(null), null);
  assert.equal(
    formatUsageNotice({ verified: false, totalNanoAiu: CREDIT }),
    null,
  );
  assert.equal(
    formatUsageNotice({ verified: true, totalNanoAiu: Number.NaN }),
    null,
  );
  assert.equal(
    formatUsageNotice({ verified: true, totalNanoAiu: CREDIT }),
    '本消息花费 1 credit',
  );
  assert.equal(getUsagePromptGuidance(), USAGE_PROMPT_GUIDANCE);
  assert.match(USAGE_PROMPT_GUIDANCE, /\/usage/u);
  assert.match(USAGE_PROMPT_GUIDANCE, /本消息花费 xx credit/u);
});
