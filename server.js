// server.js —— 程序入口：初始化目录、装配 Express、挂 /api 路由和静态页面。
// 作用：一条命令启动本地服务（默认 http://localhost:3000），前端单页在 public/ 下。
// 关键代码：express.json + /api 路由 + express.static；上传接口在路由内部用 express.raw 解析二进制。
// 失败路径：请求体过大 → 413；JSON 格式错误 → 400；其他异常统一 500，前端日志里能看到状态码。
const express = require('express');
const config = require('./src/config');
const storage = require('./src/storage');
const logger = require('./src/logger');

storage.ensureDirs();

const app = express();
app.disable('x-powered-by');

app.use(express.json({ limit: '2mb' }));

// 所有业务接口都在 /api 下，各模块路由自行注册
app.use('/api', require('./src/routes'));

app.use(express.static(config.PUBLIC_DIR, { index: 'index.html' }));

app.use((req, res) => {
  res.status(404).json({ ok: false, reason: 'NOT_FOUND', path: req.path });
});

// 统一错误出口：参数解析失败、请求体过大等都会走到这里
app.use((err, req, res, next) => {
  // 前端“暂停/中止上传”会掐断请求体，raw-body 抛 request.aborted；这属于正常演示操作，不打印堆栈
  if (err && (err.type === 'request.aborted' || err.code === 'ECONNABORTED')) {
    logger.add('error', `客户端中断请求：${req.method} ${req.originalUrl}`);
    if (!res.headersSent) return res.status(499).json({ ok: false, reason: 'CLIENT_ABORTED' });
    return;
  }
  if (err && err.type === 'entity.too.large') {
    logger.add('error', `请求体过大：${req.method} ${req.originalUrl}`);
    return res.status(413).json({ ok: false, reason: 'PAYLOAD_TOO_LARGE', message: '请求体超过限制' });
  }
  if (err && err.type === 'entity.parse.failed') {
    logger.add('error', `JSON 解析失败：${req.method} ${req.originalUrl}`);
    return res.status(400).json({ ok: false, reason: 'BAD_JSON' });
  }
  console.error(err);
  logger.add('error', `服务端异常：${err.message}`);
  res.status(500).json({ ok: false, reason: 'SERVER_ERROR', message: err.message });
});

app.listen(config.PORT, () => {
  console.log('');
  console.log('  文件上传与下载演示 Demo 已启动');
  console.log(`  页面： http://localhost:${config.PORT}`);
  console.log(`  上传临时分片目录： ${config.UPLOAD_DIR}`);
  console.log(`  合并后文件目录：   ${config.FILES_DIR}`);
  console.log(`  服务端下载并发上限：${config.MAX_DOWNLOAD_CONCURRENCY}`);
  console.log('');
});
