import { taskForMenuKey } from './bridge-menu.js';

const SUPPORTED_TYPES = new Set(['text', 'image', 'file', 'post']);
const SAFE_IDENTIFIER = /^[A-Za-z0-9_-]{1,160}$/;
const SAFE_EVENT_ID = /^[A-Za-z0-9_.:-]{1,512}$/;

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

// 先确认发送者和会话，再看正文。返回值只保留队列需要的字段，
// 日志只能使用固定的拒绝原因，避免透传 SDK 事件或用户标识。
export function classifyMessage({ sender, message }, owner, maxContentChars) {
  if (!sender || typeof sender !== 'object') return { reason: 'invalid' };
  if (sender.sender_type !== 'user') {
    return { reason: 'unauthorized', stage: 'not_user' };
  }
  if (message?.chat_type !== 'p2p') {
    return { reason: 'unauthorized', stage: 'not_private_chat' };
  }

  const openId = sender.sender_id?.open_id;
  if (openId !== owner) {
    const present = typeof openId === 'string' && openId.length > 0;
    return { reason: 'unauthorized', stage: present ? 'open_id_mismatch' : 'open_id_missing' };
  }

  const { message_id: messageId, chat_id: chatId } = message;
  if (!matches(messageId, SAFE_IDENTIFIER) || !matches(chatId, SAFE_IDENTIFIER)) {
    return { reason: 'invalid' };
  }

  // 本人的不支持消息也入队，沿用去重和顺序回复，但不保留超限正文。
  const { message_type: messageType, content } = message;
  const reject = (reason) => ({ id: messageId, task: { kind: 'reject', chatId, reason } });
  if (!SUPPORTED_TYPES.has(messageType)) return reject('unsupported');
  if (typeof content !== 'string') return reject('invalid');
  if (content.length > maxContentChars) return reject('too_large');

  const kind = messageType === 'text' ? 'text' : 'attachment';
  return { id: messageId, task: { kind, chatId, messageId, messageType, content } };
}

export function classifyMenu(event, owner) {
  const task = taskForMenuKey(event.event_key);
  if (!task) return { reason: 'unsupported_key' };
  if (!matches(event.event_id, SAFE_EVENT_ID)) return { reason: 'invalid' };

  // 菜单只信任 operator_id。外层同名字段若存在必须一致，不能单独作凭据。
  const operator = event.operator;
  const identity = operator?.operator_id;
  const openId = identity?.open_id;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity) ||
      typeof openId !== 'string' || !openId ||
      (Object.hasOwn(operator, 'open_id') && operator.open_id !== openId)) {
    return { reason: 'unauthorized', stage: 'operator_id_invalid' };
  }
  if (openId !== owner) return { reason: 'unauthorized', stage: 'open_id_mismatch' };

  // 消息 ID 不允许冒号，因此菜单与消息不会互相吞掉对方的去重记录。
  return { id: `menu:${event.event_id}`, task };
}
