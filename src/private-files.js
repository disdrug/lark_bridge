import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

// 只供配置和小型状态文件使用。限制实际读取量，不能只信任打开前的文件大小。
// O_NONBLOCK 避免文件被换成管道后一直等待。O_NOFOLLOW 拒绝末级符号链接。
export async function readSmallFile(filePath, maxBytes, { fsApi = fs, expected } = {}) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await fsApi.open(filePath, flags);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw new Error('invalid_private_file');
    }
    // 配置的权限检查和实际读取必须指向同一个、未经替换的文件。
    if (expected && !sameSnapshot(expected, info)) {
      throw new Error('private_file_changed');
    }

    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) throw new Error('private_file_truncated');
      offset += bytesRead;
    }
    if (!sameSnapshot(info, await handle.stat())) {
      throw new Error('private_file_changed');
    }
    return data.toString('utf8');
  } finally {
    await handle.close();
  }
}

function sameSnapshot(before, after) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.ctimeMs === after.ctimeMs &&
    before.size === after.size &&
    before.mode === after.mode &&
    before.uid === after.uid &&
    before.nlink === after.nlink
  );
}

// 读取、写入、清除会话记录都不能沿着被替换的状态目录访问其他位置。
export async function checkStateDirectory(directory, fsApi = fs) {
  const parent = await fsApi.lstat(directory);
  if (!parent.isDirectory()) throw new Error('invalid_state_directory');
}

// 在同一目录创建临时文件，关闭后原子替换。创建失败时绝不清理别人的文件。
export async function writePrivateJson(filePath, payload, fsApi = fs) {
  const directory = path.dirname(filePath);
  await fsApi.mkdir(directory, { recursive: true, mode: 0o700 });
  await checkStateDirectory(directory, fsApi);

  const temporary = `${filePath}.${randomBytes(12).toString('hex')}.tmp`;
  const handle = await fsApi.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(payload), 'utf8');
    } finally {
      await handle.close();
    }
    await fsApi.rename(temporary, filePath);
  } catch (error) {
    await fsApi.unlink(temporary).catch(() => {});
    throw error;
  }
}
