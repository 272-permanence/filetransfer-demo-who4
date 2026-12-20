// concurrent-download.js —— 高并发 Range 下载（C 负责讲解）。
// 作用：把一个大文件按字节切成 N 段，用“并发池”同时下载 N 个 Range 请求，每段记录自己的进度，全部完成后按顺序拼成 Blob。
// 关键函数：startConcurrent（切段 + runPool）、downloadSegment（单段 Range + 429 排队重试）、finish。
// 失败路径：并发数调到 8（服务端上限 4）→ 部分段收到 429，页面段状态显示“限流等待”，服务端日志 active=4/4；
//          限流段会在 500ms 后重试，其他段结束后自动补上，最终仍能拼出完整文件并校验大小。
(function () {
  'use strict';
  const FT = window.FT;

  const state = (FT.concurrentDownload = {
    selected: null,
    displayName: '',
    size: 0,
    md5: null,
    segments: [],
    running: false,
    stopped: false,
    xhrs: new Set(),
  });

  let els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function init() {
    els = {
      select: byId('cdFile'),
      concurrency: byId('cdConcurrency'),
      slow: byId('cdSlow'),
      start: byId('btnCdStart'),
      stop: byId('btnCdStop'),
      totalBar: byId('cdTotalBar'),
      totalText: byId('cdTotalText'),
      segments: byId('cdSegments'),
      result: byId('cdResult'),
    };

    els.select.addEventListener('change', () => selectFile(els.select.value));
    els.start.addEventListener('click', () => startConcurrent());
    els.stop.addEventListener('click', () => stopAll());
    render();
  }

  async function selectFile(name) {
    resetState();
    state.selected = name || null;
    if (!name) {
      render();
      return;
    }
    try {
      const res = await FT.api.json('GET', '/api/download/meta?file=' + encodeURIComponent(name));
      if (!res.data || !res.data.ok) throw new Error((res.data && res.data.reason) || 'META_FAILED');
      state.displayName = res.data.file.displayName;
      state.size = res.data.file.size;
      state.md5 = res.data.file.md5;
      render();
    } catch (err) {
      FT.toast('读取文件大小失败：' + err.message, 'bad');
    }
  }

  function render() {
    if (!state.size) {
      els.totalText.textContent = '0 / 0';
      FT.setBar(els.totalBar, 0);
      return;
    }
    const t = FT.downloadTotals(state.segments, state.size);
    FT.setBar(els.totalBar, t.ratio);
    els.totalText.textContent = `${FT.fmtBytes(t.done)} / ${FT.fmtBytes(t.total)} (${FT.pct(t.ratio)})`;
  }

  function endpoint() {
    return (
      '/api/download?file=' +
      encodeURIComponent(state.selected) +
      (els.slow && els.slow.checked ? '&slow=1' : '')
    );
  }

  function renderSegments() {
    els.segments.innerHTML = '';
    state.segments.forEach((seg) => {
      const card = document.createElement('div');
      card.className = 'seg-card queued';
      card.innerHTML =
        `<div class="seg-top"><span>段 ${seg.index + 1}</span><span class="seg-status">排队</span></div>` +
        `<div class="seg-range"></div>` +
        `<div class="mini-bar"><div class="mini-fill"></div></div>` +
        `<div class="seg-sub"></div>`;
      card.querySelector('.seg-range').textContent =
        `bytes=${seg.start}-${seg.end} · ${FT.fmtBytes(seg.size)}`;
      els.segments.appendChild(card);
      seg.el = card;
      updateSegment(seg);
    });
  }

  function updateSegment(seg) {
    if (!seg.el) return;
    seg.el.className = 'seg-card ' + seg.status;
    const status = seg.el.querySelector('.seg-status');
    status.textContent = FT.STATUS_TEXT[seg.status] || seg.status;
    const ratio = seg.status === 'success' ? 1 : (seg.loaded || 0) / seg.size;
    FT.setBar(seg.el.querySelector('.mini-fill'), ratio);
    const sub = seg.el.querySelector('.seg-sub');
    sub.textContent =
      seg.status === 'waiting'
        ? '429 限流，等待重试…'
        : seg.status === 'failed'
        ? '失败：' + (seg.error || '')
        : `${FT.fmtBytes(seg.loaded || 0)} / ${FT.fmtBytes(seg.size)}`;
  }

  // 【讲解：并发池——只开 min(limit, tasks.length) 个 worker，完成一个再补一个】
  // 不用 Promise.all 一把全发，否则会瞬间打满连接和内存。
  async function runPool(tasks, limit) {
    let cursor = 0;
    const workers = [];
    const workerCount = Math.min(limit, tasks.length);
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(
        (async () => {
          while (state.running && !state.stopped) {
            const task = tasks[cursor];
            cursor += 1;
            if (!task) return;
            await downloadSegment(task);
          }
        })()
      );
    }
    await Promise.all(workers);
  }

  async function downloadSegment(seg) {
    while (state.running && !state.stopped) {
      seg.status = 'downloading';
      seg.loaded = 0;
      updateSegment(seg);
      render();

      // 【讲解：每段各带自己的 Range 头，onprogress 更新本段已收字节】
      const { xhr, promise } = FT.api.rangeDownload({
        path: endpoint(),
        start: seg.start,
        end: seg.end,
        onProgress(loaded) {
          seg.loaded = Math.min(loaded, seg.size);
          updateSegment(seg);
          render();
        },
      });
      state.xhrs.add(xhr);

      let res;
      try {
        res = await promise;
      } catch (err) {
        state.xhrs.delete(xhr);
        if (state.stopped || !state.running) {
          seg.status = 'stopped';
          updateSegment(seg);
          return;
        }
        seg.status = 'failed';
        seg.error = err.message;
        updateSegment(seg);
        return;
      }
      state.xhrs.delete(xhr);

      // 【讲解：429 不是错误，是暂时没名额；把段标成 waiting，等 500ms 重试，超过 40 次才放弃】
      if (res.status === 429) {
        seg.attempts = (seg.attempts || 0) + 1;
        seg.status = 'waiting';
        seg.loaded = 0;
        updateSegment(seg);
        render();
        if (seg.attempts > 40) {
          seg.status = 'failed';
          seg.error = '429 重试次数过多';
          updateSegment(seg);
          return;
        }
        await FT.sleep(500);
        continue;
      }

      // 【讲解：必须是 206 才说明服务端真按 Range 返回了片段，否则拼起来会错位】
      if (res.status !== 206) {
        seg.status = 'failed';
        seg.error = 'HTTP ' + res.status;
        updateSegment(seg);
        return;
      }

      seg.buffer = res.data;
      seg.loaded = seg.size;
      seg.status = 'success';
      updateSegment(seg);
      render();
      return;
    }
  }

  async function startConcurrent() {
    if (!state.selected) {
      FT.toast('请先选择一个服务器上的文件', 'warn');
      return;
    }
    if (state.running) {
      FT.toast('并发下载正在进行', 'warn');
      return;
    }

    // 【讲解：并发数限制在 1~12；partSize = ceil(size/n)，循环算出每段的 start/end】
    const n = Math.max(1, Math.min(12, Number(els.concurrency.value) || 4));
    els.concurrency.value = String(n);

    state.stopped = false;
    state.running = true;
    els.result.className = 'result';
    els.result.textContent = '';

    const partSize = Math.ceil(state.size / n);
    state.segments = [];
    for (let i = 0; i < n; i += 1) {
      const start = i * partSize;
      if (start >= state.size) break;
      const end = Math.min(state.size - 1, start + partSize - 1);
      state.segments.push({
        index: i,
        start,
        end,
        size: end - start + 1,
        loaded: 0,
        status: 'queued',
        buffer: null,
        attempts: 0,
        el: null,
      });
    }
    renderSegments();
    render();

    const startedAt = performance.now();
    await runPool(state.segments.slice(), n);
    state.running = false;

    if (state.stopped) {
      els.result.className = 'result warn';
      els.result.textContent = '已停止并发下载（已完成的分段数据已丢弃）';
      return;
    }

    const failed = state.segments.filter((s) => s.status !== 'success');
    if (failed.length) {
      els.result.className = 'result bad';
      els.result.textContent = `有 ${failed.length} 段没有完成：${failed.map((s) => '段' + (s.index + 1)).join('、')}`;
      return;
    }

    finish(startedAt);
  }

  // 【讲解：按段顺序 map 出 buffer 拼成 Blob，再比较 blob.size === state.size 校验大小】
  function finish(startedAt) {
    const blob = new Blob(
      state.segments.map((s) => s.buffer),
      { type: 'application/octet-stream' }
    );
    const seconds = Math.max((performance.now() - startedAt) / 1000, 0.001);
    const speed = (blob.size / 1024 / 1024) / seconds;
    const ok = blob.size === state.size;

    els.result.className = 'result ' + (ok ? 'good' : 'bad');
    els.result.textContent = ok
      ? `并发下载完成：${state.segments.length} 段 · ${FT.fmtBytes(blob.size)} · 大小校验通过 · ` +
        `耗时 ${seconds.toFixed(2)}s（约 ${speed.toFixed(1)} MB/s）`
      : `大小不一致：收到 ${FT.fmtBytes(blob.size)}，应为 ${FT.fmtBytes(state.size)}`;

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = state.displayName || 'download.bin';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);

    state.segments.forEach((s) => {
      s.buffer = null;
    });
    render();
  }

  function stopAll() {
    if (!state.running) {
      FT.toast('当前没有进行中的并发下载', 'warn');
      return;
    }
    state.stopped = true;
    state.running = false;
    state.xhrs.forEach((xhr) => {
      try {
        xhr.abort();
      } catch (err) {
        /* ignore */
      }
    });
    state.xhrs.clear();
    state.segments.forEach((s) => {
      if (s.status !== 'success') {
        s.status = 'stopped';
        updateSegment(s);
      }
    });
    FT.toast('已停止并发下载', 'warn');
  }

  function resetState() {
    state.segments = [];
    state.running = false;
    state.stopped = false;
    state.xhrs.forEach((xhr) => {
      try {
        xhr.abort();
      } catch (err) {
        /* ignore */
      }
    });
    state.xhrs.clear();
    state.size = 0;
    state.md5 = null;
    state.displayName = '';
    if (els.segments) els.segments.innerHTML = '';
    if (els.result) {
      els.result.className = 'result';
      els.result.textContent = '';
    }
  }

  state.startConcurrent = startConcurrent;
  state.stopAll = stopAll;

  init();
})();
