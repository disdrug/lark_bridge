export const MENU_EVENT_KEYS = Object.freeze({
  newSession: 'new_session',
  help: 'help',
});

export const MENU_HELP_TEXT = [
  '帮助',
  '可直接发送文字、图片或文件。',
  '需要把文件回传到当前聊天时，可以说：“把周报.xlsx 发给我”。',
].join('\n');

const MENU_TASKS = new Map([
  [MENU_EVENT_KEYS.newSession, Object.freeze({ kind: 'menu_reset' })],
  [MENU_EVENT_KEYS.help, Object.freeze({ kind: 'menu_help' })],
]);

export function taskForMenuKey(eventKey) {
  const task = MENU_TASKS.get(eventKey);
  return task ? { ...task } : null;
}
