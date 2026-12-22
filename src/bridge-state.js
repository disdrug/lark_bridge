import { createHash } from 'node:crypto';
import path from 'node:path';
import { checkStateDirectory, readSmallFile, writePrivateJson } from './private-files.js';

function hashMessageId(messageId) {
  return createHash('sha256').update(messageId, 'utf8').digest('hex');
}

export function createDedupeStore({
  statePath,
  ttlMs,
  maxEntries,
  now,
  warn,
}) {
  let seen = new Map();
  const pending = new Set();
  let writeChain = Promise.resolve();

  function prune(entries) {
    const currentTime = now();
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= currentTime) {
        entries.delete(key);
      }
    }

    if (entries.size <= maxEntries) {
      return;
    }

    const ordered = [...entries].sort((a, b) => a[1] - b[1]);
    for (let index = 0; index < ordered.length - maxEntries; index += 1) {
      entries.delete(ordered[index][0]);
    }
  }

  async function load() {
    if (!statePath) {
      return;
    }

    let raw;
    try {
      // 每项仅含 64 位十六进制摘要和到期时间。降低上限后也能加载旧的默认快照。
      const limit = Math.max(10_000, maxEntries) * 128 + 1024;
      await checkStateDirectory(path.dirname(statePath));
      raw = await readSmallFile(statePath, limit);
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        return;
      }
      throw new Error('bridge_state_unreadable');
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('bridge_state_invalid');
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.entries)
    ) {
      throw new Error('bridge_state_invalid');
    }

    const currentTime = now();
    for (const entry of parsed.entries) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry.id) ||
        !Number.isFinite(entry.expiresAt)
      ) {
        throw new Error('bridge_state_invalid');
      }
      if (entry.expiresAt > currentTime) {
        seen.set(entry.id, entry.expiresAt);
      }
    }
    prune(seen);
  }

  async function persist(key, expiresAt) {
    // 只有本次写入成功才提交内存快照。写盘失败时保留上一版记录，
    // 让平台重投能重试，也避免把尚未写盘的其他任务提前标为已处理。
    try {
      const next = new Map(seen);
      next.set(key, expiresAt);
      prune(next);
      await writePrivateJson(statePath, {
        version: 1,
        entries: Array.from(next, ([id, expiresAt]) => ({ id, expiresAt })),
      });
      seen = next;
      return true;
    } catch {
      warn('dedupe_persist_failed');
      return false;
    } finally {
      pending.delete(key);
    }
  }

  function checkAndMark(messageId) {
    const key = hashMessageId(messageId);
    const currentTime = now();
    if (pending.has(key) || seen.get(key) > currentTime) {
      return { duplicate: true };
    }

    const expiresAt = currentTime + ttlMs;
    if (!statePath) {
      seen.set(key, expiresAt);
      prune(seen);
      return { duplicate: false, persisted: Promise.resolve(true) };
    }

    // 同步占位可拦住同一事件的并发副本。串行写入防止旧快照覆盖新记录。
    pending.add(key);
    writeChain = writeChain.then(() => persist(key, expiresAt));
    return { duplicate: false, persisted: writeChain };
  }

  return {
    load,
    checkAndMark,
    flush: () => writeChain,
  };
}

export function createRuntimeStatusStore({ statusPath, now, warn }) {
  if (!statusPath) {
    return {
      initialize: async () => {},
      setConnected: async () => {},
      recordTaskResult: async () => {},
      setPending: async () => {},
      markStopped: async () => {},
      flush: async () => {},
    };
  }

  const state = {
    connected: false,
    pendingCount: 0,
    failedCount: 0,
  };
  let dirty = false;
  let pumpPromise = null;

  function timestamp() {
    return new Date(now()).toISOString();
  }

  // 状态供诊断使用，可合并连续更新。去重记录则必须写成功后才能处理消息。
  function schedule() {
    dirty = true;
    if (pumpPromise) {
      return pumpPromise;
    }

    pumpPromise = Promise.resolve()
      .then(async () => {
        while (dirty) {
          dirty = false;
          const snapshot = { ...state };
          try {
            await writePrivateJson(statusPath, snapshot);
          } catch {
            warn('runtime_status_write_failed');
          }
        }
      })
      .finally(() => {
        pumpPromise = null;
        if (dirty) {
          void schedule();
        }
      });
    return pumpPromise;
  }

  function update(patch) {
    Object.assign(state, patch);
    return schedule();
  }

  async function initialize() {
    await update({
      connected: false,
      pendingCount: 0,
      failedCount: 0,
    });
  }

  function setConnected(connected) {
    if (state.connected === connected) {
      return pumpPromise ?? Promise.resolve();
    }
    if (connected) {
      state.connected = true;
      state.lastConnectedAt = timestamp();
    } else {
      state.connected = false;
      state.lastDisconnectedAt = timestamp();
    }
    return schedule();
  }

  function recordTaskResult(failureCategory, pendingCount) {
    const patch = { pendingCount };
    if (failureCategory) {
      patch.failedCount = state.failedCount + 1;
      patch.lastErrorCategory = failureCategory;
    }
    return update(patch);
  }

  function setPending(pendingCount) {
    return update({ pendingCount });
  }

  function markStopped() {
    const patch = { pendingCount: 0 };
    if (state.connected) {
      patch.connected = false;
      patch.lastDisconnectedAt = timestamp();
    }
    return update(patch);
  }

  async function flush() {
    while (pumpPromise) {
      await pumpPromise;
    }
  }

  return {
    initialize,
    setConnected,
    recordTaskResult,
    setPending,
    markStopped,
    flush,
  };
}
