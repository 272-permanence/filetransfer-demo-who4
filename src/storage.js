// 存储工具：分片目录、meta.json、成品文件命名与路径校验。
// 其他后端模块只通过这里读写磁盘，避免各自拼路径出错。
const fs = require('fs');
const path = require('path');
const config = require('./config');

const HASH_RE = /^[a-f0-9]{32}$/;

function ensureDirs() {
  fs.mkdirSync(config.UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(config.FILES_DIR, { recursive: true });
}

function isMd5(value) {
  return typeof value === 'string' && HASH_RE.test(value);
}

// 文件名只保留最后一段，并去掉 Windows/Unix 下非法的路径字符
function safeName(name) {
  const base = path.basename(String(name || 'unnamed.bin'))
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim();
  return (base || 'unnamed.bin').slice(0, 120);
}

function chunkDir(fileHash) {
  return path.join(config.UPLOAD_DIR, fileHash);
}

function chunkPath(fileHash, index) {
  return path.join(chunkDir(fileHash), `${String(index).padStart(4, '0')}.part`);
}

function metaPath(fileHash) {
  return path.join(chunkDir(fileHash), 'meta.json');
}

function readMeta(fileHash) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(fileHash), 'utf8'));
  } catch (err) {
    return null;
  }
}

function writeMeta(fileHash, meta) {
  fs.mkdirSync(chunkDir(fileHash), { recursive: true });
  fs.writeFileSync(metaPath(fileHash), JSON.stringify(meta, null, 2));
}

function expectedChunkSize(index, meta) {
  if (index === meta.totalChunks - 1) {
    return meta.totalSize - meta.chunkSize * (meta.totalChunks - 1);
  }
  return meta.chunkSize;
}

// 扫描临时目录，返回“真正完整存在”的分片序号。
// 只认大小与预期一致的分片，防止半截文件被当成已收。
function receivedChunks(meta) {
  const received = [];
  let receivedBytes = 0;
  for (let i = 0; i < meta.totalChunks; i += 1) {
    try {
      const stat = fs.statSync(chunkPath(meta.fileHash, i));
      const expected = expectedChunkSize(i, meta);
      if (stat.size === expected) {
        received.push(i);
        receivedBytes += stat.size;
      }
    } catch (err) {
      // 文件不存在就是没收到，忽略
    }
  }
  return { received, receivedBytes };
}

function storedNameFor(fileHash, fileName) {
  return `${fileHash}__${safeName(fileName)}`;
}

function fileMetaPath(storedName) {
  return path.join(config.FILES_DIR, `${storedName}.meta.json`);
}

function writeFileMeta(storedName, data) {
  fs.writeFileSync(fileMetaPath(storedName), JSON.stringify(data, null, 2));
}

function readFileMeta(storedName) {
  try {
    return JSON.parse(fs.readFileSync(fileMetaPath(storedName), 'utf8'));
  } catch (err) {
    return null;
  }
}

// 下载接口只接受 files/ 下的纯文件名，防止 ../ 越权
function resolveStoredFile(name) {
  const base = path.basename(String(name || ''));
  if (!base || base === '.' || base.startsWith('.')) return null;
  const full = path.join(config.FILES_DIR, base);
  if (!full.startsWith(config.FILES_DIR + path.sep)) return null;
  return { name: base, path: full };
}

module.exports = {
  ensureDirs,
  isMd5,
  safeName,
  chunkDir,
  chunkPath,
  metaPath,
  readMeta,
  writeMeta,
  expectedChunkSize,
  receivedChunks,
  storedNameFor,
  writeFileMeta,
  readFileMeta,
  resolveStoredFile,
};
