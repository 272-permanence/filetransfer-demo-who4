// precheck.js —— 上传断点续传的“权威清单”。
// 作用：上传前先问服务端“你到底收到了哪些分片”，前端只传缺失的，不能只信 localStorage。
// 关键函数：POST /precheck 的处理函数；它扫描 uploads/<fileHash>/ 下的 .part 文件并核对大小。
// 失败路径：fileHash 非法、分片参数对不上 → 400；同一个 hash 但总大小变了 → 409 META_MISMATCH。
const express = require('express');
const router = express.Router();
const fs = require('fs');
const storage = require('./storage');
const logger = require('./logger');

function validateLayout(body) {
  const { fileHash, fileName, chunkSize, totalChunks, totalSize } = body || {};
  if (!storage.isMd5(fileHash)) return 'BAD_FILE_HASH';
  if (!fileName || typeof fileName !== 'string') return 'BAD_FILE_NAME';
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) return 'BAD_CHUNK_SIZE';
  if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > 5000) return 'BAD_TOTAL_CHUNKS';
  if (!Number.isInteger(totalSize) || totalSize <= 0) return 'BAD_TOTAL_SIZE';
  if (chunkSize * (totalChunks - 1) >= totalSize || chunkSize * totalChunks < totalSize) {
    return 'BAD_CHUNK_LAYOUT';
  }
  return null;
}

router.post('/precheck', (req, res) => {
  const reason = validateLayout(req.body);
  if (reason) {
    logger.add('precheck', `预检失败：${reason}`);
    return res.status(400).json({ ok: false, reason });
  }

  const { fileHash, fileName, chunkSize, totalChunks, totalSize } = req.body;
  let meta = storage.readMeta(fileHash);

  if (meta && (meta.totalSize !== totalSize || meta.totalChunks !== totalChunks || meta.chunkSize !== chunkSize)) {
    logger.add('precheck', `预检失败：META_MISMATCH hash=${fileHash.slice(0, 8)}`);
    return res.status(409).json({
      ok: false,
      reason: 'META_MISMATCH',
      message: '服务端已存在同一 fileHash、但分片参数不同的记录，请换文件或清空 uploads 目录',
      server: meta,
    });
  }

  if (!meta) {
    meta = {
      fileHash,
      fileName: storage.safeName(fileName),
      chunkSize,
      totalChunks,
      totalSize,
      createdAt: new Date().toISOString(),
    };
    storage.writeMeta(fileHash, meta);
  }

  const { received, receivedBytes } = storage.receivedChunks(meta);
  const missing = [];
  for (let i = 0; i < totalChunks; i += 1) {
    if (!received.includes(i)) missing.push(i);
  }

  const storedName = storage.storedNameFor(fileHash, fileName);
  const merged = fs.existsSync(storage.resolveStoredFile(storedName).path);

  logger.add(
    'precheck',
    `预检 ${storage.safeName(fileName)}：已收 ${received.length}/${totalChunks} 片，缺 ${missing.length} 片`,
    { fileHash: fileHash.slice(0, 8), received: received.length, missing: missing.length }
  );

  res.json({
    ok: true,
    fileHash,
    fileName: storage.safeName(fileName),
    chunkSize,
    totalChunks,
    totalSize,
    received,
    receivedBytes,
    missing,
    merged,
    mergedFile: merged ? storedName : null,
  });
});

module.exports = router;
