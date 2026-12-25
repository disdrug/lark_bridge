const MAX_ORIGINAL_MESSAGE_CHARS = 256 * 1024;
const URL_PATTERN = /https:\/\/[^\s<>"'`\\，。！？；：、（）【】《》“”‘’]+/giu;
const TRAILING_PUNCTUATION = /[.,!?;:)\]}，。！？、；：）】》]+$/u;

function isDocumentUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u0020\u007f]/u.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password &&
      /^\/(?:docx|wiki)\/[A-Za-z0-9_-]+\/?$/u.test(url.pathname);
  } catch {
    return false;
  }
}

// 只读取飞书原始本人消息中可见的正文和链接，不读取附件、上下文或模型生成的内容。
export function extractOwnerDocumentUrls(ownerMessage) {
  const allowed = new Set();
  if (!ownerMessage || typeof ownerMessage !== 'object' || Array.isArray(ownerMessage) ||
      ownerMessage.source !== 'feishu-owner-raw-v1' ||
      typeof ownerMessage.rawContent !== 'string' ||
      ownerMessage.rawContent.length > MAX_ORIGINAL_MESSAGE_CHARS) return allowed;
  let payload;
  try { payload = JSON.parse(ownerMessage.rawContent); } catch { return allowed; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return allowed;

  function addText(text) {
    if (typeof text !== 'string') return;
    for (const match of text.matchAll(URL_PATTERN)) {
      const candidate = match[0].replace(TRAILING_PUNCTUATION, '');
      if (isDocumentUrl(candidate)) allowed.add(candidate);
    }
  }
  function addHref(href) {
    if (isDocumentUrl(href)) allowed.add(href);
  }

  if (ownerMessage.messageType === 'text') {
    addText(payload.text);
  } else if (ownerMessage.messageType === 'post') {
    const post = payload.post ?? payload;
    if (!post || typeof post !== 'object' || Array.isArray(post)) return allowed;
    const body = [post, post.zh_cn, post.en_us, post.ja_jp]
      .find((entry) => Array.isArray(entry?.content) || Array.isArray(entry?.content_v2));
    if (!body) return allowed;
    addText(body.title);
    const rows = body.content?.length ? body.content : body.content_v2;
    if (!Array.isArray(rows)) return allowed;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      for (const item of row) {
        if (item?.tag === 'text' || item?.tag === 'md') addText(item.text);
        else if (item?.tag === 'a') {
          addHref(item.href);
          addText(item.text);
        }
      }
    }
  }
  return allowed;
}

// 原生附件不能绕过群工具白名单；群附件由桥接提示用户在私聊处理。
export function prepareGroupPrompt(prompt) {
  if (typeof prompt !== 'string') return prompt;
  let parsed;
  try { parsed = JSON.parse(prompt); } catch { return prompt; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      !Object.hasOwn(parsed, 'attachments')) return prompt;
  return JSON.stringify({ ...parsed, attachments: [] });
}
