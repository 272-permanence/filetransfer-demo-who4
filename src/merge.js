// merge.js —— 分片合并 + 整文件 hash 校验。
// 作用：所有分片到齐后，按 chunkIndex 顺序拼接成完整文件，再算一次整文件 MD5，和前端传来的总 hash 比对。
// 关键函数：POST /merge。先检查缺片（缺就返回 missing 清单），拼接时边写边算 hash，最后对比 totalMd5。
// 失败路径：缺片 → 409 CHUNKS_MISSING；拼接后 hash 与前端 totalMd5 不一致 → 400 TOTAL_HASH_MISMATCH（临时文件会删掉）。
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const router = express.Router();
const config = require('./config');
const storage = require('./storage');
const logger = require('./logger');

router.post('/merge', async (req, res, next) => {
  let tmpPath = null;
  try {
    const { fileHash, fileName, chunkSize, totalChunks, totalSize, totalMd5 } = req.body || {};

    if (!storage.isMd5(fileHash)) {
      return res.status(400).json({ ok: false, reason: 'BAD_FILE_HASH' });
    }
    if (!storage.isMd5(String(totalMd5 || '').toLowerCase())) {
      return res.status(400).json({ ok: false, reason: 'BAD_TOTAL_MD5' });
    }
    if (!Number.isInteger(chunkSize) || !Number.isInteger(totalChunks) || !Number.isInteger(totalSize)) {
      return res.status(400).json({ ok: false, reason: 'BAD_LAYOUT' });
    }

    const meta = storage.readMeta(fileHash);
    if (!meta) {
      return res.status(409).json({ ok: false, reason: 'NO_UPLOAD_SESSION', message: '没有收到过这个文件的分片，请先上传' });
    }

    const expectedSize = storage.expectedChunkSize;
    const missing = [];
    for (let i = 0; i < totalChunks; i += 1) {
      const p = storage.chunkPath(fileHash, i);
      try {
        const stat = fs.statSync(p);
        if (stat.size !== expectedSize(i, meta)) missing.push(i);
      } catch (err) {
        missing.push(i);
      }
    }
    if (missing.length > 0) {
      logger.add('merge', `合并失败：缺 ${missing.length} 片（${missing.slice(0, 8).join(',')}...）`);
      return res.status(409).json({
        ok: false,
        reason: 'CHUNKS_MISSING',
        missing,
        message: '还有分片没有上传完成，不能合并',
      });
    }

    const storedName = storage.storedNameFor(fileHash, fileName || meta.fileName);
    const targetPath = path.join(config.FILES_DIR, storedName);
    tmpPath = path.join(config.FILES_DIR, `${storedName}.merging`);

    const hash = crypto.createHash('md5');
    const handle = await fs.promises.open(tmpPath, 'w');
    let position = 0;
    try {
      for (let i = 0; i < totalChunks; i += 1) {
        const buf = await fs.promises.readFile(storage.chunkPath(fileHash, i));
        hash.update(buf);
        await handle.write(buf, 0, buf.length, position);
        position += buf.length;
      }
    } finally {
      await handle.close();
    }

    const actualMd5 = hash.digest('hex');
    const actualSize = position;

    if (actualSize !== totalSize || actualMd5 !== String(totalMd5).toLowerCase()) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      tmpPath = null;
      logger.add('merge', `合并校验失败：size ${actualSize}/${totalSize}，md5 ${actualMd5.slice(0, 8)}/…`);
      return res.status(400).json({
        ok: false,
        reason: 'TOTAL_HASH_MISMATCH',
        expected: { size: totalSize, md5: String(totalMd5).toLowerCase() },
        actual: { size: actualSize, md5: actualMd5 },
        message: '拼接后的整文件校验不通过，已删除临时文件',
      });
    }

    await fs.promises.rename(tmpPath, targetPath);
    tmpPath = null;

    const displayName = storage.safeName(fileName || meta.fileName);
    storage.writeFileMeta(storedName, {
      name: storedName,
      displayName,
      fileHash,
      size: actualSize,
      md5: actualMd5,
      source: 'chunk',
      totalChunks,
      chunkSize,
      createdAt: new Date().toISOString(),
    });

    // 合并成功，清掉 uploads/<hash> 临时分片目录
    await fs.promises.rm(storage.chunkDir(fileHash), { recursive: true, force: true });

    logger.add('merge', `合并成功：${displayName}（${actualSize}B，MD5 一致）`, {
      fileHash: fileHash.slice(0, 8),
    });

    res.json({
      ok: true,
      file: {
        name: storedName,
        displayName,
        size: actualSize,
        md5: actualMd5,
        downloadUrl: `/api/download?file=${encodeURIComponent(storedName)}`,
      },
      verify: {
        clientTotalMd5: String(totalMd5).toLowerCase(),
        serverMd5: actualMd5,
        hashMatch: actualMd5 === String(totalMd5).toLowerCase(),
        expectedSize: totalSize,
        actualSize,
        sizeMatch: actualSize === totalSize,
      },
    });
  } catch (err) {
    if (tmpPath) await fs.promises.unlink(tmpPath).catch(() => {});
    next(err);
  }
});

module.exports = router;
