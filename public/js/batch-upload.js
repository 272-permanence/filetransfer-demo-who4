// batch-upload.js —— 小文件批量上传队列（B 负责讲解）。
// 作用：一次选 10~20 个小文件，用“队列 + 并发上限（默认 3）”逐个调度，而不是 Promise.all 一把梭。
// 关键函数：pump（取一个排队项、空出名额再取下一个）、processItem（单文件状态机）。
// 失败路径：勾选“让下一个文件失败” → 该文件收到 500 SIMULATED_FAILURE，只有它变红，其他文件继续完成；点行内“重试”单独补传。
(function () {
  'use strict';
  const FT = window.FT;

  const state = (FT.batch = {
    items: [],
    running: false,
    active: 0,
    seq: 0,
  });

  let els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function init() {
    els = {
      input: byId('smallFiles'),
      concurrency: byId('batchConcurrency'),
      simFail: byId('simBatchFail'),
      start: byId('btnBatchStart'),
      clear: byId('btnBatchClear'),
      summary: byId('batchSummary'),
      list: byId('batchList'),
    };

    els.input.addEventListener('change', () => {
      addFiles(Array.from(els.input.files || []));
      els.input.value = '';
    });
    els.start.addEventListener('click', () => startBatch());
    els.clear.addEventListener('click', () => clearAll());
    renderSummary();
  }

  function addFiles(files) {
    if (!files.length) return;
    files.forEach((file) => {
      state.seq += 1;
      const item = {
        id: state.seq,
        file,
        name: file.name,
        size: file.size,
        status: 'queued',
        progress: 0,
        error: null,
        xhr: null,
        el: null,
      };
      state.items.push(item);
      createRow(item);
    });
    renderSummary();
    FT.toast(`已加入队列：${files.length} 个文件`, 'info');
  }

  function createRow(item) {
    const row = document.createElement('div');
    row.className = 'queue-row queued';
    row.innerHTML =
      '<div class="queue-main">' +
      '<span class="queue-name"></span>' +
      '<span class="queue-size"></span>' +
      '<span class="chip status">排队</span>' +
      '<button class="btn tiny" type="button">重试</button>' +
      '</div>' +
      '<div class="mini-bar"><div class="mini-fill"></div></div>' +
      '<div class="queue-sub"></div>';

    row.querySelector('.queue-name').textContent = item.name;
    row.querySelector('.queue-size').textContent = FT.fmtBytes(item.size);
    const btn = row.querySelector('button');
    btn.disabled = true;
    btn.addEventListener('click', () => retryItem(item));

    els.list.appendChild(row);
    item.el = row;
    updateRow(item);
  }

  function updateRow(item) {
    if (!item.el) return;
    const row = item.el;
    row.className = 'queue-row ' + item.status;
    const status = row.querySelector('.chip.status');
    status.className = 'chip status ' + item.status;
    status.textContent = FT.STATUS_TEXT[item.status] || item.status;
    const fill = row.querySelector('.mini-fill');
    const ratio = item.status === 'success' ? 1 : item.progress || 0;
    FT.setBar(fill, ratio);
    const sub = row.querySelector('.queue-sub');
    sub.textContent =
      item.status === 'failed'
        ? '失败原因：' + (item.error || '未知')
        : item.status === 'success'
        ? '已完成 100%'
        : `进度 ${FT.pct(ratio)}`;
    const btn = row.querySelector('button');
    btn.disabled = item.status !== 'failed';
    btn.textContent = item.status === 'retrying' ? '重试中' : '重试';
  }

  function renderSummary() {
    const counts = { queued: 0, uploading: 0, success: 0, failed: 0 };
    state.items.forEach((i) => {
      if (i.status === 'retrying') counts.uploading += 1;
      else if (counts[i.status] !== undefined) counts[i.status] += 1;
    });
    els.summary.textContent =
      `共 ${state.items.length} 个 · 排队 ${counts.queued} · 上传中 ${state.active} · ` +
      `成功 ${counts.success} · 失败 ${counts.failed} · 并发上限 ${els.concurrency.value}`;
  }

  function pump() {
    while (state.running) {
      const limit = Math.max(1, Math.min(6, Number(els.concurrency.value) || 1));
      els.concurrency.value = String(limit);
      if (state.active >= limit) return;

      const next = state.items.find((i) => i.status === 'queued');
      if (!next) {
        if (state.active === 0) {
          state.running = false;
          renderSummary();
        }
        return;
      }
      state.active += 1;
      processItem(next).finally(() => {
        state.active -= 1;
        renderSummary();
        pump();
      });
    }
  }

  function startBatch() {
    if (!state.items.length) {
      FT.toast('请先选择若干个小文件', 'warn');
      return;
    }
    if (state.items.every((i) => i.status === 'success')) {
      FT.toast('队列里的文件都已经上传成功了', 'warn');
      return;
    }
    state.running = true;
    renderSummary();
    pump();
  }

  async function processItem(item) {
    item.status = 'uploading';
    item.progress = 0;
    item.error = null;
    updateRow(item);
    renderSummary();

    let simulateFail = false;
    if (els.simFail.checked) {
      simulateFail = true;
      els.simFail.checked = false; // 只让这一个失败，方便演示重试
    }

    try {
      const md5 = Md5.hashHex(await item.file.arrayBuffer());
      const headers = {
        'X-File-Hash': md5,
        'X-File-Name': encodeURIComponent(item.name),
      };
      if (simulateFail) headers['X-Simulate-Fail'] = '1';

      const path = '/api/upload/small' + (FT.demoSlow() ? '?delayMs=200' : '');
      const { xhr, promise } = FT.api.uploadBlob({
        path,
        blob: item.file,
        headers,
        onProgress(loaded, total) {
          item.progress = total ? loaded / total : 0;
          updateRow(item);
        },
      });
      item.xhr = xhr;
      const res = await promise;
      item.xhr = null;

      if (res.data && res.data.ok) {
        item.status = 'success';
        item.progress = 1;
      } else {
        item.status = 'failed';
        item.error = (res.data && (res.data.reason || res.data.message)) || `HTTP ${res.status}`;
      }
    } catch (err) {
      item.xhr = null;
      item.status = 'failed';
      item.error = err.message || 'NETWORK_ERROR';
    }

    updateRow(item);
    renderSummary();
  }

  function retryItem(item) {
    if (item.status !== 'failed') return;
    item.status = 'retrying';
    item.error = null;
    item.progress = 0;
    updateRow(item);
    // 状态机：失败 → 重试中 → 排队，然后重新进入并发调度
    item.status = 'queued';
    updateRow(item);
    state.running = true;
    renderSummary();
    pump();
  }

  function clearAll() {
    if (state.active > 0) {
      FT.toast('还有文件在上传，等它们结束或刷新页面后再清空', 'warn');
      return;
    }
    state.items.forEach((i) => {
      if (i.el) i.el.remove();
    });
    state.items = [];
    state.running = false;
    renderSummary();
  }

  state.startBatch = startBatch;
  state.clearAll = clearAll;

  init();
})();
