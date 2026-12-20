// chunk-upload.js —— 大文件分片接收。
// 作用：接收前端 File.slice 切出来的一片（原始二进制 body，元数据放请求头），
//      先算这一片的 MD5 与前端传来的 X-Chunk-Md5 对比，通过才落盘，失败立刻返回 chunkIndex。
// 关键函数：POST /upload/chunk。坏片重传的关键就是：失败时“只返回这一片序号”，前端也只重传这一片。
// 失败路径：打开页面上的“模拟坏片”并指向第 7 片 → 服务端返回 400 + chunkIndex=7，不写文件；重试即可成功。
const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const router = express.Router();
const config = require('./config');
const storage = require('./storage');
const logger = require('./logger');

const rawParser = express.raw({ type: () => true, limit: config.MAX_CHUNK_BYTES });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeFileName(value) {
  try {
    return storage.safeName(decodeURIComponent(String(value || 'unnamed.bin')));
  } catch (err) {
    return storage.safeName(value);
  }
}

router.post('/upload/chunk', rawParser, async (req, res, next) => {
  try {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const fileHash = String(req.get('x-file-hash') || '').toLowerCase();
    const chunkIndex = Number(req.get('x-chunk-index'));
    const chunkMd5 = String(req.get('x-chunk-md5') || '').toLowerCase();
    const totalChunks = Number(req.get('x-total-chunks'));
    const totalSize = Number(req.get('x-total-size'));
    const chunkSize = Number(req.get('x-chunk-size'));
    const fileName = decodeFileName(req.get('x-file-name'));

    if (!storage.isMd5(fileHash)) {
      return res.status(400).json({ ok: false, chunkIndex, reason: 'BAD_FILE_HASH' });
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !Number.isInteger(totalChunks) || totalChunks <= 0) {
      return res.status(400).json({ ok: false, chunkIndex, reason: 'BAD_CHUNK_INDEX' });
    }
    if (!storage.isMd5(chunkMd5)) {
      return res.status(400).json({ ok: false, chunkIndex, reason: 'BAD_CHUNK_MD5' });
    }
    if (body.length === 0) {
      return res.status(400).json({ ok: false, chunkIndex, reason: 'EMPTY_BODY' });
    }

    let meta = storage.readMeta(fileHash);
    if (!meta) {
      // 正常流程前端会先 precheck；这里兜底建 meta，避免直接调接口时崩掉
      meta = {
        fileHash,
        fileName,
        chunkSize,
        totalChunks,
        totalSize,
        createdAt: new Date().toISOString(),
      };
      storage.writeMeta(fileHash, meta);
    }

    if (chunkIndex >= meta.totalChunks) {
      return res.status(400).json({ ok: false, chunkIndex, reason: 'CHUNK_INDEX_OUT_OF_RANGE' });
    }

    const expectedSize = storage.expectedChunkSize(chunkIndex, meta);
    if (body.length !== expectedSize) {
      logger.add('upload', `分片 #${chunkIndex} 大小不符：收到 ${body.length}B，应为 ${expectedSize}B`);
      return res.status(400).json({
        ok: false,
        chunkIndex,
        reason: 'CHUNK_SIZE_MISMATCH',
        message: `收到 ${body.length} 字节，期望 ${expectedSize} 字节`,
      });
    }

    const actualMd5 = crypto.createHash('md5').update(body).digest('hex');
    const simulateBad = String(req.get('x-simulate-bad') || '') === '1';

    // 模拟“传输中损坏”：前端仍发正确 MD5，但服务端故意判定这一片校验失败
    if (actualMd5 !== chunkMd5 || simulateBad) {
      logger.add('upload', `分片 #${chunkIndex} 被拒绝：${simulateBad ? '模拟坏片' : 'MD5 不匹配'}`, {
        fileHash: fileHash.slice(0, 8),
        expectedMd5: chunkMd5,
        actualMd5,
        simulateBad,
      });
      return res.status(400).json({
        ok: false,
        chunkIndex,
        reason: simulateBad ? 'SIMULATED_BAD_CHUNK' : 'CHUNK_MD5_MISMATCH',
        expectedMd5: chunkMd5,
        actualMd5,
        message: simulateBad ? '按演示要求判定该分片 MD5 不匹配' : '分片 MD5 校验失败，请只重传这一片',
      });
    }

    fs.mkdirSync(storage.chunkDir(fileHash), { recursive: true });
    const finalPath = storage.chunkPath(fileHash, chunkIndex);
    const tmpPath = `${finalPath}.tmp`;
    // 【讲解：先写 .tmp 再 rename 原子落盘——写到一半被中断不会留下半片，续传时 precheck 扫不到这片】
    await fs.promises.writeFile(tmpPath, body);
    await fs.promises.rename(tmpPath, finalPath); // 校验通过才落盘（先写 tmp 再原子改名）

    const { received, receivedBytes } = storage.receivedChunks(meta);

    logger.add('upload', `分片 #${chunkIndex} 校验通过并落盘（${body.length}B），已收 ${received.length}/${meta.totalChunks}`, {
      fileHash: fileHash.slice(0, 8),
    });

    const delayMs = Math.min(Number(req.query.delayMs) || 0, 2000);
    if (delayMs > 0) await sleep(delayMs);

    res.json({
      ok: true,
      chunkIndex,
      size: body.length,
      receivedCount: received.length,
      receivedBytes,
      totalChunks: meta.totalChunks,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
