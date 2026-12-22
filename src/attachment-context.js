export const ATTACHMENT_RECEIVED_TEXT = '已收到文件';

export function isWaitingForFileReply(text) {
  if (typeof text !== 'string') return false;
  const reply = text
    .normalize('NFKC')
    .replace(/[`*_#>\-]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!reply || /(?:已收到|已经收到|已发送|无需|不需要|不要|请勿).{0,16}(?:文件|文档|附件|图片|截图)/u.test(reply)) {
    return false;
  }
  return [
    /(?:请|麻烦)(?:你)?(?:先|再)?(?:发|发送|上传|传|提供)(?:一下|一份)?(?:给我|过来)?(?:相关|对应|原始|源|具体|这份)?(?:文件|文档|附件|图片|截图|表格)/u,
    /(?:请|麻烦)(?:你)?(?:把|将).{0,50}(?:发|发送|上传|传|提供)(?:一下)?(?:给我|过来)/u,
    /(?:需要|缺少)(?:你)?(?:提供|发送|上传)(?:相关|对应|原始|源)?(?:文件|文档|附件|图片|截图|表格)/u,
    /(?:发|发送|上传)(?:一下|一份)?(?:相关|对应|原始|源)?(?:文件|文档|附件|图片|截图|表格)(?:给我|过来)/u,
  ].some((pattern) => pattern.test(reply));
}

export function createAttachmentContext() {
  const pendingByChat = new Map();
  const roundsByChat = new Map();
  const roundsById = new Map();
  const awaitingFileByChat = new Map();
  let nextRoundId = 1;

  function takePending(chatId) {
    const attachments = pendingByChat.get(chatId) ?? [];
    pendingByChat.delete(chatId);
    return attachments;
  }

  function addPending(chatId, attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) {
      return 0;
    }
    const pending = pendingByChat.get(chatId) ?? [];
    pending.push(...attachments);
    pendingByChat.set(chatId, pending);
    return pending.length;
  }

  function beginRound(
    chatId,
    { text, caption = text, messageType, attachments = [] },
  ) {
    awaitingFileByChat.delete(chatId);
    const previous = roundsByChat.get(chatId);
    const carried = previous?.interrupted ? previous.attachments : [];
    const round = {
      id: nextRoundId,
      chatId,
      text,
      caption,
      messageType,
      attachments: [...takePending(chatId), ...carried, ...attachments],
      controller: null,
      interrupted: false,
      running: true,
      retryClaimed: false,
      deliveries: new Map(),
    };
    nextRoundId += 1;

    if (previous) {
      if (!previous.controller?.signal.aborted) {
        previous.controller?.abort();
      }
      roundsById.delete(previous.id);
    }
    roundsByChat.set(chatId, round);
    roundsById.set(round.id, round);
    return round;
  }

  function getRound(roundId) {
    return roundsById.get(roundId) ?? null;
  }

  function interruptRound(chatId) {
    const round = roundsByChat.get(chatId);
    if (!round) return null;
    round.interrupted = true;
    round.running = false;
    round.retryClaimed = false;
    if (round.controller && !round.controller.signal.aborted) {
      round.controller.abort();
    }
    return round.id;
  }

  function attachToRound(roundId, attachments) {
    const round = getRound(roundId);
    if (!round || !Array.isArray(attachments) || attachments.length === 0) {
      return false;
    }
    round.attachments.push(...attachments);
    return true;
  }

  function setRoundController(roundId, controller) {
    const round = getRound(roundId);
    if (
      !round ||
      round.interrupted ||
      !round.running ||
      roundsByChat.get(round.chatId) !== round
    ) {
      return false;
    }
    round.controller = controller;
    return true;
  }

  function releaseRoundController(roundId, controller) {
    const round = getRound(roundId);
    if (round?.controller === controller) {
      round.controller = null;
    }
  }

  function isRoundRunning(roundId, controller) {
    const round = getRound(roundId);
    return Boolean(
      round &&
        round.running &&
        !round.interrupted &&
        roundsByChat.get(round.chatId) === round &&
        (!controller || controller.signal.aborted === false),
    );
  }

  function completeRound(roundId) {
    const round = getRound(roundId);
    if (!round) return true;
    if (round.interrupted) return false;
    roundsById.delete(roundId);
    if (roundsByChat.get(round.chatId) === round) {
      roundsByChat.delete(round.chatId);
    }
    return true;
  }

  function dropRound(roundId) {
    const round = getRound(roundId);
    if (!round) return;
    roundsById.delete(roundId);
    if (roundsByChat.get(round.chatId) === round) {
      roundsByChat.delete(round.chatId);
    }
  }

  function claimRetry(chatId) {
    const round = roundsByChat.get(chatId);
    if (!round || !round.interrupted || round.running || round.retryClaimed) {
      return null;
    }
    round.retryClaimed = true;
    return round;
  }

  function startRetry(roundId) {
    const round = getRound(roundId);
    if (
      !round ||
      !round.interrupted ||
      !round.retryClaimed ||
      roundsByChat.get(round.chatId) !== round
    ) {
      return null;
    }
    round.retryClaimed = false;
    round.interrupted = false;
    round.running = true;
    round.controller = null;
    return round;
  }

  function releaseRetry(roundId) {
    const round = getRound(roundId);
    if (round?.retryClaimed) {
      round.retryClaimed = false;
    }
  }

  function runDelivery(roundId, relativePath, operation) {
    const round = getRound(roundId);
    if (!round) return Promise.resolve(operation());
    const existing = round.deliveries.get(relativePath);
    if (existing) return existing.promise;

    const entry = { promise: null };
    entry.promise = Promise.resolve()
      .then(operation)
      .then(
        (result) => {
          if (
            result !== 'sent' &&
            result !== 'delivery_unknown' &&
            round.deliveries.get(relativePath) === entry
          ) {
            round.deliveries.delete(relativePath);
          }
          return result;
        },
        (error) => {
          if (round.deliveries.get(relativePath) === entry) {
            round.deliveries.delete(relativePath);
          }
          throw error;
        },
      );
    round.deliveries.set(relativePath, entry);
    return entry.promise;
  }

  function setAwaitingFile(chatId, task) {
    awaitingFileByChat.delete(chatId);
    if (task && typeof task.text === 'string' && task.text.trim()) {
      awaitingFileByChat.set(chatId, { ...task });
    }
  }

  function claimAwaitingFile(chatId) {
    const task = awaitingFileByChat.get(chatId);
    awaitingFileByChat.delete(chatId);
    return task ?? null;
  }

  function hasAwaitingFile(chatId) {
    return awaitingFileByChat.has(chatId);
  }

  function abortAll() {
    for (const round of roundsById.values()) {
      if (round.controller && !round.controller.signal.aborted) {
        round.controller.abort();
      }
    }
  }

  function clearAll() {
    for (const round of roundsById.values()) {
      if (round.controller && !round.controller.signal.aborted) {
        round.controller.abort();
      }
    }
    pendingByChat.clear();
    roundsByChat.clear();
    roundsById.clear();
    awaitingFileByChat.clear();
  }

  function pendingCount(chatId) {
    return (pendingByChat.get(chatId) ?? []).length;
  }

  return {
    addPending,
    pendingCount,
    beginRound,
    interruptRound,
    attachToRound,
    setRoundController,
    releaseRoundController,
    isRoundRunning,
    completeRound,
    dropRound,
    claimRetry,
    startRetry,
    releaseRetry,
    runDelivery,
    setAwaitingFile,
    claimAwaitingFile,
    hasAwaitingFile,
    abortAll,
    clearAll,
  };
}
