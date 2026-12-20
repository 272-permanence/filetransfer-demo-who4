// routes.js —— 把各模块路由拼起来，并提供几个演示辅助接口。
// 作用：统一挂到 /api 下；/api/files 给下载区提供文件列表，/api/debug/make-testfile 一键生成 100MB 演示文件，
//      /api/logs 给前端轮询服务端日志（里面有下载并发计数），/api/health 显示服务端当前并发。
// 关键函数：register()；生成文件时边写边算 MD5，写入 files/ 和对应的 .meta.json。
// 失败路径：文件列表为空或生成失败时返回 ok:false，前端会提示“先生成演示文件”。
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const router = express.Router();
const config = require('./config');
const storage = require('./storage');
const logger = require('./logger');
const { limiter } = require('./concurrency-limit');

router.use(require('./precheck'));
router.use(require('./chunk-upload'));
router.use(require('./merge'));
router.use(require('./batch-upload'));
router.use(require('./download-range'));

router.get('/health', (req, res) => {
  res.json({
    ok: true,
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    concurrency: limiter.stats(),
    maxChunkBytes: config.MAX_CHUNK_BYTES,
  });
});

router.get('/logs', (req, res) => {
  res.json(Object.assign({ ok: true }, logger.list(req.query.since)));
});

router.get('/files', (req, res, next) => {
  try {
    const names = fs
      .readdirSync(config.FILES_DIR)
      .filter((name) => !name.endsWith('.meta.json') && !name.endsWith('.merging'));

    const files = names
      .map((name) => {
        let stat;
        try {
          stat = fs.statSync(path.join(config.FILES_DIR, name));
        } catch (err) {
          return null;
        }
        const meta = storage.readFileMeta(name) || {};
        return {
          name,
          displayName: meta.displayName || name,
          size: stat.size,
          md5: meta.md5 || null,
          source: meta.source || null,
          mtime: stat.mtimeMs,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);

    res.json({ ok: true, files });
  } catch (err) {
    next(err);
  }
});

let generating = false;

router.post('/debug/make-testfile', async (req, res, next) => {
  try {
    const fileName = config.DEMO_BIG_FILE_NAME;
    const targetPath = path.join(config.FILES_DIR, fileName);
    if (fs.existsSync(targetPath)) {
      const stat = fs.statSync(targetPath);
      const meta = storage.readFileMeta(fileName) || {};
      return res.json({
        ok: true,
        existed: true,
        file: { name: fileName, displayName: fileName, size: stat.size, md5: meta.md5 || null },
      });
    }
    if (generating) return res.status(409).json({ ok: false, reason: 'GENERATING' });

    generating = true;
    const totalSize = config.DEMO_BIG_FILE_SIZE;
    const blockSize = 1024 * 1024;
    const hash = crypto.createHash('md5');
    const handle = await fs.promises.open(targetPath, 'w');
    try {
      for (let position = 0; position < totalSize; position += blockSize) {
        const size = Math.min(blockSize, totalSize - position);
        const buf = crypto.randomBytes(size);
        hash.update(buf);
        await handle.write(buf, 0, buf.length, position);
      }
    } finally {
      await handle.close();
      generating = false;
    }

    const md5 = hash.digest('hex');
    storage.writeFileMeta(fileName, {
      name: fileName,
      displayName: fileName,
      fileHash: md5,
      size: totalSize,
      md5,
      source: 'demo',
      createdAt: new Date().toISOString(),
    });
    logger.add('demo', `已生成演示文件 ${fileName}（${totalSize} 字节）`);

    res.json({
      ok: true,
      existed: false,
      file: { name: fileName, displayName: fileName, size: totalSize, md5 },
    });
  } catch (err) {
    generating = false;
    next(err);
  }
});

module.exports = router;
