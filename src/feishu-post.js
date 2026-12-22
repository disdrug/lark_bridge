// 飞书会把 files 放在外层、post 或语言节点。仅选择一个语种，避免重复下载。
export function parseFeishuPost(payload) {
  const post = payload.post ?? payload;
  if (!post || typeof post !== 'object' || Array.isArray(post)) {
    throw new Error('invalid_post');
  }
  const body = [post, post.zh_cn, post.en_us, post.ja_jp, ...Object.values(post)]
    .find((entry) => Array.isArray(entry?.content) || Array.isArray(entry?.content_v2))
    ?? post;
  const lines = typeof body.title === 'string' && body.title ? [body.title] : [];
  // 链接标签和代码块仍送给模型阅读，但不能给回传工具授权。
  const captions = [...lines];
  const resources = new Map();

  function add(type, key, name) {
    if (typeof key !== 'string' || !key) throw new Error('invalid_post_resource');
    const existing = resources.get(key);
    if (existing && existing.type !== type) throw new Error('ambiguous_post_resource');
    if (!existing) resources.set(key, { type, key, name });
  }

  for (const files of new Set([payload.files, post.files, body.files])) {
    if (files == null) continue;
    if (!Array.isArray(files)) throw new Error('invalid_post_files');
    for (const file of files) {
      if (file?.is_folder) throw new Error('unsupported_post_folder');
      add('file', file?.file_key, file?.file_name);
    }
  }

  // content_v2 通常重复 content，优先使用保留资源键的结构化版本。
  if (body.content != null && !Array.isArray(body.content)) {
    throw new Error('invalid_post_content');
  }
  const rows = body.content?.length ? body.content : body.content_v2 ?? [];
  if (!Array.isArray(rows)) throw new Error('invalid_post_content');
  for (const row of rows) {
    if (!Array.isArray(row)) throw new Error('invalid_post_row');
    let line = '';
    let caption = '';
    for (const element of row) {
      switch (element?.tag) {
        case 'text':
        case 'md':
          if (typeof element.text === 'string') {
            line += element.text;
            caption += element.text;
          }
          break;
        case 'a':
        case 'code_block':
          if (typeof element.text === 'string') line += element.text;
          caption += ' ';
          break;
        case 'img':
          add('image', element.image_key);
          break;
        case 'file':
          if (element.is_folder) throw new Error('unsupported_post_folder');
          add('file', element.file_key, element.file_name);
          break;
      }
    }
    lines.push(line);
    captions.push(caption);
  }
  return {
    text: lines.join('\n').trim(),
    caption: captions.join('\n').trim(),
    resources: [...resources.values()],
  };
}
