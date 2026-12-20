// download-range.js —— 下载接口：HTTP Range / 206 / 断点续传 / 并发计数。
// 作用：支持 Range: bytes=offset-（或 bytes=start-end），返回 206 + Content-Range + Content-Length；
//      每个下载请求都经过 DownloadLimiter，超过上限返回 429；慢速模式用于录屏时看清进度。
// 关键函数：parseRange、GET /download、slowStream。释放计数放在 res 的 close/finish 事件里（等价于 finally）。
// 失败路径：请求不存在的文件 → 404；Range 越界 → 416；并发超过 4 → 429，前端段任务收到 429 后会排队重试。
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const config = require('./config');
const storage = require('./storage');
const logger = require('./logger');
const { limiter } = require('./concurrency-limit');

function parseRange(header, size) {
  const raw = String(header || '').trim();
  if (!raw.toLowerCase().startsWith('bytes=')) return { invalid: true };
  const spec = raw.slice(6);
  if (spec.includes(',')) return { invalid: true }; // 本 Demo 只支持单段 Range
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === '' && match[2] === '')) return { invalid: true };

  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { invalid: true };
    if (start > end || start >= size) return { invalid: true };
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 慢速流：按 1MB 一块读取 + 延迟，模拟真实网络速度，让进度条和 206 都能看清
async function slowStream(res, filePath, start, end) {
  let handle = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    let position = start;
    while (position <= end) {
      if (res.destroyed || res.writableEnded) break;
      const length = Math.min(config.SLOW_BLOCK_BYTES, end - position + 1);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, position);
      if (bytesRead <= 0) break;
      const piece = bytesRead === length ? buf : buf.subarray(0, bytesRead);
      position += bytesRead;
      if (!res.write(piece)) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
      await sleep(config.SLOW_BLOCK_DELAY_MS);
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  } catch (err) {
    if (!res.destroyed) res.destroy(err);
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function downloadMeta(target) {
  const meta = storage.readFileMeta(target.name);
  if (meta) return meta;
  let stat;
  try {
    stat = fs.statSync(target.path);
  } catch (err) {
    return null;
  }
  return { name: target.name, displayName: target.name, size: stat.size, md5: null };
}

router.get('/download/meta', (req, res) => {
  const target = storage.resolveStoredFile(req.query.file);
  if (!target) return res.status(400).json({ ok: false, reason: 'BAD_FILE_NAME' });

  const meta = downloadMeta(target);
  if (!meta || !fs.existsSync(target.path)) {
    return res.status(404).json({ ok: false, reason: 'FILE_NOT_FOUND' });
  }

  res.json({
    ok: true,
    file: {
      name: target.name,
      displayName: meta.displayName || target.name,
      size: meta.size,
      md5: meta.md5 || null,
      rangeSupported: true,
    },
  });
});

// 可选接口：查断点状态（前端也可以用 /download/meta + 自己记录的 offset）
router.get('/download/status', (req, res) => {
  const target = storage.resolveStoredFile(req.query.file);
  if (!target) return res.status(400).json({ ok: false, reason: 'BAD_FILE_NAME' });

  let stat;
  try {
    stat = fs.statSync(target.path);
  } catch (err) {
    return res.status(404).json({ ok: false, reason: 'FILE_NOT_FOUND' });
  }

  const offset = Math.max(0, Math.min(Number(req.query.offset) || 0, stat.size));
  res.json({
    ok: true,
    file: { name: target.name, size: stat.size },
    offset,
    remaining: stat.size - offset,
    canResume: offset < stat.size,
  });
});

router.get('/download', async (req, res) => {
  const target = storage.resolveStoredFile(req.query.file);
  if (!target) return res.status(400).json({ ok: false, reason: 'BAD_FILE_NAME' });

  let stat;
  try {
    stat = fs.statSync(target.path);
  } catch (err) {
    return res.status(404).json({ ok: false, reason: 'FILE_NOT_FOUND' });
  }
  if (!stat.isFile()) return res.status(404).json({ ok: false, reason: 'FILE_NOT_FOUND' });

  const size = stat.size;
  const meta = downloadMeta(target);
  const displayName = meta.displayName || target.name;

  let range = null;
  if (req.headers.range) {
    range = parseRange(req.headers.range, size);
    if (range.invalid) {
      logger.add('download', `Range 越界 416：${req.headers.range}`);
      return res
        .status(416)
        .set('Content-Range', `bytes */${size}`)
        .set('Accept-Ranges', 'bytes')
        .json({ ok: false, reason: 'RANGE_NOT_SATISFIABLE', size });
    }
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const contentLength = end - start + 1;
  const isHead = req.method === 'HEAD';

  // 【讲解：先抢并发名额，再设 200/206 响应头；抢不到直接返回 429 + Retry-After: 1】
  // 每个下载请求（包括每个 Range 段）都占一个名额，所以高并发 N 段会同时占 N 个。
  if (!isHead && !limiter.tryAcquire()) {
    const stats = limiter.stats();
    logger.add('download', `下载被限流 429：${target.name} range=bytes=${start}-${end}，active=${stats.active}/${stats.max}`);
    return res
      .status(429)
      .set('Retry-After', '1')
      .json({ ok: false, reason: 'DOWNLOAD_CONCURRENCY_LIMIT', active: stats.active, max: stats.max });
  }

  // 【讲解：206 的关键响应头——Content-Length 是本段长度，Content-Range 告诉前端"本段是多少到多少、文件总共多大"】
  // 前端拿 Content-Length 和总大小一除就是百分比；没有 Content-Range 就算不出百分比。
  res.set('Accept-Ranges', 'bytes');
  res.set('Content-Type', 'application/octet-stream');
  res.set(
    'Content-Disposition',
    `attachment; filename="download.bin"; filename*=UTF-8''${encodeURIComponent(displayName)}`
  );
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Length', String(contentLength));
  if (range) {
    res.status(206);
    res.set('Content-Range', `bytes ${start}-${end}/${size}`);
  } else {
    res.status(200);
  }

  if (isHead) {
    logger.add('download', `HEAD ${target.name}，size=${size}`);
    return res.end();
  }

  // 【讲解：释放计数挂在 close 和 finish 上——abort 会触发 close，正常结束触发 finish，计数一定能回落，不会泄漏】
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    limiter.release();
    const stats = limiter.stats();
    logger.add('download', `下载结束 ${target.name} range=bytes=${start}-${end}，active=${stats.active}/${stats.max}`);
  };
  res.on('close', release);
  res.on('finish', release);

  const stats = limiter.stats();
  logger.add(
    'download',
    `下载开始 ${target.name} range=bytes=${start}-${end}（${contentLength}B），active=${stats.active}/${stats.max}`,
    { range: req.headers.range || null, status: range ? 206 : 200 }
  );

  const slow = String(req.query.slow || '') === '1';
  if (slow) {
    await slowStream(res, target.path, start, end); // 这里内部 await 结束，close/finish 再释放名额
    return;
  }

  const stream = fs.createReadStream(target.path, { start, end });
  stream.on('error', (err) => {
    logger.add('download', `读取文件失败：${err.message}`);
    if (!res.destroyed) res.destroy(err);
  });
  stream.pipe(res);
});

module.exports = router;
