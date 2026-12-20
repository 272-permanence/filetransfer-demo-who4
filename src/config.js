// 全局配置：所有目录、上限、节流参数都集中在这里，方便演示时改一个参数再解释。
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

module.exports = {
  PORT: Number(process.env.PORT || 3000),
  ROOT_DIR,
  PUBLIC_DIR: path.join(ROOT_DIR, 'public'),
  // uploads/ 存临时分片，files/ 存合并后的成品文件
  UPLOAD_DIR: path.join(ROOT_DIR, 'uploads'),
  FILES_DIR: path.join(ROOT_DIR, 'files'),

  // 【讲解：服务端下载并发上限 = 4，演示 429 时把前端并发数调到 8 即可触发】
  MAX_DOWNLOAD_CONCURRENCY: 4,

  MAX_CHUNK_BYTES: 20 * 1024 * 1024,
  MAX_SMALL_FILE_BYTES: 30 * 1024 * 1024,

  // 慢速演示：每个 1MB 数据块延迟 100ms，约 10MB/s，方便录屏看到进度条
  SLOW_BLOCK_BYTES: 1024 * 1024,
  SLOW_BLOCK_DELAY_MS: 100,

  DEMO_BIG_FILE_NAME: 'demo-big-100MB.bin',
  DEMO_BIG_FILE_SIZE: 100 * 1024 * 1024,
};
