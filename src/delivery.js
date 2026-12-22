import { isSendPath } from './files.js';

export function parseSendCommand(text) {
  const command = text.trim();
  if (!/^\/send(?:\s|$)/.test(command)) {
    return null;
  }

  if (!command.startsWith('/send ')) {
    return { valid: false };
  }

  const relativePath = command.slice('/send '.length);
  return isSendPath(relativePath) ? { valid: true, relativePath } : { valid: false };
}

// 仅使用本轮本人正文判断回传意图。模型可以选择文件，不能改变收件人。
// 先处理引述和否定，再检查请求，以免“不要发给我”命中“发给我”。
export function requestsDelivery(text) {
  const words = text
    .normalize('NFKC')
    .replace(/^[ \t]*>.*$/gmu, ' ')
    .replace(/“[^“”]*”|‘[^‘’]*’|「[^「」]*」|"[^"]*"|`[^`]*`/gu, ' ')
    .replace(/能不能|可不可以/gu, '请')
    .replace(/\s+/gu, ' ')
    .trim();

  if (!words || /\/send\b|\b(?:don['’]t|do not|never|how (?:to|can|do)|no need to)\b/iu.test(words)) return false;
  if (/(?:不[要用必许能想需]|无需|别|勿|禁止|如何|怎么).{0,30}(?:发|传|寄|给我|下载)/u.test(words)) return false;

  return [
    /(?:发|传|寄)(?:送|回|还|一份|一下|一遍|个)?(?:给我|我|过来|回来|来|到这里|到飞书|到这个对话|到我手机)/u,
    /回传|给我(?:发|传|寄|一份|个|下载)|(?:把|将).{1,100}给我|(?:发|传)(?:一?下|一份|一遍|个)/u,
    /(?:给我|我要|我想要|我需要|来一份|请发).{0,60}(?:原件|原图|副本|附件|文件|表格|文档|ppt|xlsx|pdf)/iu,
    /(?:我要|我想|请让我)下载|\b(?:send|share|upload|attach|resend|download)\b/iu,
  ].some((pattern) => pattern.test(words));
}
