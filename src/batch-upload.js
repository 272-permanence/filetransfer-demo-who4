// batch-upload.js —— 小文件整体上传接口。
// 作用：给“批量上传队列”的每个小文件提供一个独立请求，一个文件失败不影响其他文件。
// 关键函数：POST /upload/small。接收整个小文件，校验整文件 MD5 后写入 files/<hash>__<文件名>。
// 失败路径：勾选“让下一个文件失败” → 服务端返回 500 SIMULATED_FAILURE，前端只让这一个队列项变红，点重试即可。
const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const router = express.Router();
const config = require('./config');
const storage = require('./storage');
const logger = require('./logger');

const rawParser = express.raw({ type: () => true, limit: config.MAX_SMALL_FILE_BYTES });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

router.post('/upload/small', rawParser, async (req, res, next) => {
  try {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const fileHash = String(req.get('x-file-hash') || '').toLowerCase();
    const simulateFail = String(req.get('x-simulate-fail') || '') === '1';

    let fileName = 'unnamed.bin';
    try {
      fileName = storage.safeName(decodeURIComponent(String(req.get('x-file-name') || 'unnamed.bin')));
    } catch (err) {
      fileName = storage.safeName(req.get('x-file-name'));
    }

    if (simulateFail) {
      logger.add('batch', `小文件 ${fileName} 上传失败（按演示要求模拟 500）`);
      return res.status(500).json({
        ok: false,
        reason: 'SIMULATED_FAILURE',
        message: '按演示要求模拟该文件上传失败',
      });
    }

    if (!storage.isMd5(fileHash)) {
      return res.status(400).json({ ok: false, reason: 'BAD_FILE_HASH' });
    }
    if (body.length === 0) {
      return res.status(400).json({ ok: false, reason: 'EMPTY_FILE' });
    }

    const actualMd5 = crypto.createHash('md5').update(body).digest('hex');
    if (actualMd5 !== fileHash) {
      logger.add('batch', `小文件 ${fileName} MD5 不匹配`);
      return res.status(400).json({
        ok: false,
        reason: 'FILE_MD5_MISMATCH',
        expected: fileHash,
        actual: actualMd5,
        message: '整文件 MD5 校验失败',
      });
    }

    const storedName = storage.storedNameFor(fileHash, fileName);
    const targetPath = storage.resolveStoredFile(storedName).path;
    const tmpPath = `${targetPath}.tmp`;
    await fs.promises.writeFile(tmpPath, body);
    await fs.promises.rename(tmpPath, targetPath);

    storage.writeFileMeta(storedName, {
      name: storedName,
      displayName: fileName,
      fileHash,
      size: body.length,
      md5: actualMd5,
      source: 'small',
      createdAt: new Date().toISOString(),
    });

    logger.add('batch', `小文件 ${fileName} 上传成功（${body.length}B）`);

    const delayMs = Math.min(Number(req.query.delayMs) || 0, 2000);
    if (delayMs > 0) await sleep(delayMs);

    res.json({
      ok: true,
      file: {
        name: storedName,
        displayName: fileName,
        size: body.length,
        md5: actualMd5,
        downloadUrl: `/api/download?file=${encodeURIComponent(storedName)}`,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
