// concurrency-limit.js —— 服务端下载并发计数（内存版）。
// 作用：限制同时进行的下载请求数量，超过上限直接返回 429，下载结束在 finally 里减计数。
// 关键函数：tryAcquire() / release() / stats()；每个 Range 请求算一次并发，所以高并发下载的 N 段都会占名额。
// 失败路径：前端把并发数调到 8（服务端上限 4）→ 多出来的请求收到 429，页面日志里能看到 active=4/4。
const config = require('./config');

// 【讲解：内存版并发计数器——tryAcquire 抢到名额才 +1，release -1；每个 Range 请求算一次并发】
// 上限来自 config.MAX_DOWNLOAD_CONCURRENCY（默认 4）。前端把并发数调到 8 时，第 5 个起就抢不到，返回 429。
class DownloadLimiter {
  constructor(max) {
    this.max = max;
    this.active = 0;
  }

  // 抢到返回 true，名额满了返回 false
  tryAcquire() {
    if (this.active >= this.max) return false;
    this.active += 1;
    return true;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
  }

  stats() {
    return { active: this.active, max: this.max };
  }
}

const limiter = new DownloadLimiter(config.MAX_DOWNLOAD_CONCURRENCY);

module.exports = { DownloadLimiter, limiter };
