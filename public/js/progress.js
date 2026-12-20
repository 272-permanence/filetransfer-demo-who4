// progress.js —— 进度显示与计算（D 负责讲解的部分）。
// 作用：统一格式化字节/百分比、更新进度条；上传总进度的公式也放在这里，四个模块共用一套。
// 关键函数：FT.uploadTotals —— 总进度 = 已成功分片字节 + 正在上传分片已上传字节，再除以文件总大小。
// 失败路径：某个分片失败时状态是 failed，不计入已成功字节；总进度会停在失败前的值，重试成功后继续涨，不会归零。
(function () {
  'use strict';
  const FT = (window.FT = window.FT || {});

  FT.fmtBytes = function (bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  };

  FT.pct = function (ratio) {
    const r = Math.max(0, Math.min(1, Number(ratio) || 0));
    return `${(r * 100).toFixed(1)}%`;
  };

  FT.setBar = function (el, ratio) {
    if (!el) return;
    const r = Math.max(0, Math.min(1, Number(ratio) || 0));
    el.style.width = `${r * 100}%`;
  };

  // 【讲解：上传总进度公式——success 分片按整片大小计入，uploading 分片按 onprogress 的 loaded 计入】
  // 失败片不计入，所以失败时总进度停在原位；重试成功后才继续涨，不会归零。
  FT.uploadTotals = function (chunks, totalSize) {
    let done = 0;
    (chunks || []).forEach((c) => {
      if (c.status === 'success') done += c.size;
      else if (c.status === 'uploading') done += Math.min(c.loaded || 0, c.size);
    });
    const total = Number(totalSize) || 0;
    return { done, total, ratio: total ? done / total : 0 };
  };

  // 【讲解：高并发下载总进度——把各段已收字节相加，再除以文件总大小】
  FT.downloadTotals = function (segments, totalSize) {
    let done = 0;
    (segments || []).forEach((s) => {
      done += Math.min(s.loaded || 0, s.size || 0);
    });
    const total = Number(totalSize) || 0;
    return { done, total, ratio: total ? done / total : 0 };
  };

  FT.STATUS_TEXT = {
    pending: '待传',
    queued: '排队',
    uploading: '上传中',
    downloading: '下载中',
    success: '成功',
    failed: '失败',
    paused: '已暂停',
    retrying: '重试中',
    stopped: '已停止',
    waiting: '限流等待',
  };
})();
