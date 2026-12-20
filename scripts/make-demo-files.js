// make-demo-files.js —— 生成录屏用的本地文件：1 个 100MB 大文件 + 15 个小文件。
// 用法：npm run make:demo，生成在项目根目录 demo-files/ 下。
// 大文件用于分片/断点续传/并发下载，小文件用于批量上传（可一次全选）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUT_DIR = path.resolve(__dirname, '..', 'demo-files');
const BIG = path.join(OUT_DIR, 'big-100MB.bin');
const SMALL_COUNT = 15;

async function writeBigFile() {
  if (fs.existsSync(BIG)) {
    console.log('已存在，跳过：', BIG);
    return;
  }
  const size = 100 * 1024 * 1024;
  const handle = await fs.promises.open(BIG, 'w');
  try {
    for (let pos = 0; pos < size; pos += 1024 * 1024) {
      const block = crypto.randomBytes(Math.min(1024 * 1024, size - pos));
      await handle.write(block, 0, block.length, pos);
    }
  } finally {
    await handle.close();
  }
  console.log('已生成：', BIG);
}

function writeSmallFiles() {
  for (let i = 1; i <= SMALL_COUNT; i += 1) {
    const name = `small-${String(i).padStart(2, '0')}.txt`;
    const file = path.join(OUT_DIR, name);
    const body =
      `这是第 ${i} 个演示小文件。\n` +
      `列代表本行字节数：${'x'.repeat(i * 120)}\n` +
      `用于演示批量上传队列：并发上限 3，某个文件失败后只重试它自己。\n`;
    fs.writeFileSync(file, body);
  }
  console.log(`已生成 ${SMALL_COUNT} 个小文件：${OUT_DIR}`);
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  await writeBigFile();
  writeSmallFiles();
  console.log('演示文件准备完成。');
})();
