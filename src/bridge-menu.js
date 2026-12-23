export const MENU_EVENT_KEYS = Object.freeze({
  newSession: 'new_session',
  help: 'help',
});

export const MENU_HELP_TEXT = [
  '帮助',
  '可直接发送文字、图片或文件。',
  '需要把文件回传到当前聊天时，直接用自然语言说明文件即可，例如：“把周报.xlsx 发给我”。',
  '发送 /new 新建会话；发送 /sessions 查看本次启动后的会话并恢复。',
].join('\n');

const MENU_TASKS = new Map([
  [MENU_EVENT_KEYS.newSession, Object.freeze({ kind: 'menu_reset' })],
  [MENU_EVENT_KEYS.help, Object.freeze({ kind: 'menu_help' })],
]);

export function taskForMenuKey(eventKey) {
  const task = MENU_TASKS.get(eventKey);
  return task ? { ...task } : null;
}
