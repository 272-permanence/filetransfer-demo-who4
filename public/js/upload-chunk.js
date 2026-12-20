// upload-chunk.js —— 大文件分片上传、坏片重传、合并（A 负责讲解）。
// 作用：File.slice 按 5MB 切片 → 每片算 MD5 → 逐片 POST /upload/chunk → 服务端校验通过才落盘；
//      全部到齐后调 /merge 按序拼接并校验整文件 hash；坏片只重传失败的那一片。
// 关键函数：prepareFile（切片+算总 hash）、uploadOne（单分片 XHR）、startUpload（预检+队列）、merge。
// 失败路径：勾选“模拟坏片”指向第 7 片 → 该片 400 SIMULATED_BAD_CHUNK → 页面变红，其他片继续完成；
//          点“重试失败分片”只重传第 7 片（坏片开关会自动关闭），成功后合并校验通过。
(function () {
  'use strict';
  const FT = window.FT;
  const LS_KEY = 'ft:lastUpload';
  const state = (FT.bigUpload = {
    file: null,
    fileHash: null,
    chunkSize: 0,
    totalChunks: 0,
    chunks: [],
    received: [],
    running: false,
    paused: false,
    hashing: false,
    currentXhr: null,
    currentIndex: -1,
    hashToken: 0,
  });

  let els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function mbText(bytes) {
    return `${(Number(bytes) / 1024 / 1024).toFixed(1)} MB`;
  }

  function chunkStatusText(c) {
    if (c.status === 'success') return '成功';
    if (c.status === 'uploading') return c.loaded >= c.size ? '校验中…' : '上传中';
    if (c.status === 'failed') return '失败';
    return '待传';
  }

  function init() {
    els = {
      input: byId('bigFile'),
      chunkSize: byId('chunkSize'),
      simBad: byId('simBad'),
      simIndex: byId('simIndex'),
      start: byId('btnBigStart'),
      pause: byId('btnBigPause'),
      retry: byId('btnBigRetry'),
      merge: byId('btnBigMerge'),
      reset: byId('btnBigReset'),
      info: byId('bigInfo'),
      totalBar: byId('bigTotalBar'),
      totalText: byId('bigTotalText'),
      chunkBar: byId('bigChunkBar'),
      chunkText: byId('bigChunkText'),
      receivedText: byId('bigReceivedText'),
      receivedList: byId('bigReceivedList'),
      grid: byId('chunkGrid'),
      mergeResult: byId('mergeResult'),
    };

    els.input.addEventListener('change', () => {
      const file = els.input.files && els.input.files[0];
      if (file) prepareFile(file);
    });
    els.chunkSize.addEventListener('change', () => {
      if (state.file && !state.running && !state.hashing) prepareFile(state.file);
    });
    els.start.addEventListener('click', () => state.startUpload());
    els.pause.addEventListener('click', () => state.pauseUpload());
    els.retry.addEventListener('click', () => state.retryFailed());
    els.merge.addEventListener('click', () => state.mergeNow());
    els.reset.addEventListener('click', () => state.resetAll());
    renderInfo();
  }

  function resetState(keepFile) {
    state.hashToken += 1;
    if (state.currentXhr) {
      try {
        state.currentXhr.abort();
      } catch (err) {
        /* ignore */
      }
    }
    state.currentXhr = null;
    state.running = false;
    state.paused = false;
    state.hashing = false;
    state.chunks = [];
    state.received = [];
    state.currentIndex = -1;
    if (!keepFile) {
      state.file = null;
      state.fileHash = null;
    }
    els.grid.innerHTML = '';
    els.receivedList.innerHTML = '';
    els.receivedText.textContent = '0 片';
    els.mergeResult.textContent = '';
    els.mergeResult.className = 'result';
    FT.setBar(els.totalBar, 0);
    FT.setBar(els.chunkBar, 0);
    els.totalText.textContent = '0 / 0';
    els.chunkText.textContent = '等待开始';
  }

  // 【讲解：选文件时就把总大小、总片数算出来，进度条不必等上传完才知道分母】
  // 这里只是生成分片的"元数据清单"（每片的 start/end/size），真正的 file.slice 惰性发生在 uploadOne 里。
  async function prepareFile(file) {
    if (state.running) {
      FT.toast('当前正在上传，请先暂停再换文件', 'warn');
      return;
    }
    if (!file.size) {
      FT.toast('这个文件是空的，换一个吧', 'warn');
      return;
    }

    resetState(false);
    state.file = file;
    // 按 chunkSize（默认 5MB）算总片数：100MB / 5MB = 20 片
    const mb = Number(els.chunkSize.value) || 5;
    state.chunkSize = mb * 1024 * 1024;
    state.totalChunks = Math.ceil(file.size / state.chunkSize);
    state.chunks = [];
    // 只记录每片的字节区间，不在这里切二进制；切片放到 uploadOne 里按需切，省内存
    for (let i = 0; i < state.totalChunks; i += 1) {
      const start = i * state.chunkSize;
      const end = Math.min(file.size, start + state.chunkSize);
      state.chunks.push({
        index: i,
        start,
        end,
        size: end - start,
        status: 'pending',
        loaded: 0,
        error: null,
        el: null,
      });
    }

    renderGrid();
    renderInfo();
    renderTotals();
    // 算整文件 MD5，合并时服务端要用它校验整文件一致性
    await computeFileHash(file);
  }

  async function computeFileHash(file) {
    const token = ++state.hashToken;
    state.hashing = true;
    renderInfo();
    els.chunkText.textContent = '计算整文件 MD5…';

    try {
      const md5 = new Md5();
      const step = 2 * 1024 * 1024;
      for (let pos = 0; pos < file.size; pos += step) {
        const buf = await file.slice(pos, Math.min(pos + step, file.size)).arrayBuffer();
        md5.append(new Uint8Array(buf));
        if (token !== state.hashToken) return;
        FT.setBar(els.chunkBar, Math.min(pos + step, file.size) / file.size);
        els.chunkText.textContent = `计算整文件 MD5… ${FT.pct(Math.min(pos + step, file.size) / file.size)}`;
        await FT.sleep(0);
      }
      if (token !== state.hashToken) return;
      state.fileHash = md5.hex();
      state.hashing = false;
      FT.setBar(els.chunkBar, 0);
      els.chunkText.textContent = '等待开始';
      renderInfo();
      renderTotals();
    } catch (err) {
      state.hashing = false;
      renderInfo();
      FT.toast('计算文件指纹失败：' + err.message, 'bad');
    }
  }

  function renderInfo() {
    if (!state.file) {
      els.info.textContent = '未选择文件';
      els.info.className = 'fileinfo';
      return;
    }
    const f = state.file;
    if (state.hashing) {
      els.info.textContent = `${f.name} · ${mbText(f.size)} · ${state.totalChunks} 片 · 正在计算总 MD5…`;
      return;
    }
    els.info.textContent =
      `${f.name} · ${mbText(f.size)} · ${state.totalChunks} 片 × ${mbText(state.chunkSize)} · ` +
      `总 MD5 ${state.fileHash ? state.fileHash.slice(0, 12) + '…' : '—'}`;
  }

  function renderGrid() {
    els.grid.innerHTML = '';
    state.chunks.forEach((c) => {
      const card = document.createElement('div');
      card.className = 'chunk-card pending';
      card.innerHTML =
        `<div class="chunk-top"><span class="chunk-no">#${c.index}</span>` +
        `<span class="chunk-status">待传</span></div>` +
        `<div class="mini-bar"><div class="mini-fill"></div></div>` +
        `<div class="chunk-sub">0 / ${mbText(c.size)}</div>`;
      els.grid.appendChild(card);
      c.el = card;
      updateCard(c);
    });
  }

  function updateCard(c) {
    if (!c.el) return;
    const failed = c.status === 'failed';
    c.el.className = 'chunk-card ' + c.status + (failed ? ' is-error' : '');
    const status = c.el.querySelector('.chunk-status');
    status.textContent = chunkStatusText(c);
    const fill = c.el.querySelector('.mini-fill');
    const ratio = c.status === 'success' ? 1 : c.status === 'uploading' ? (c.loaded || 0) / c.size : 0;
    FT.setBar(fill, ratio);
    const sub = c.el.querySelector('.chunk-sub');
    const loaded = c.status === 'success' ? c.size : c.loaded || 0;
    sub.textContent = failed && c.error ? c.error : `${mbText(loaded)} / ${mbText(c.size)}`;
    c.el.title = c.error || '';
  }

  // 【讲解：总进度 = 已成功分片的整片字节 + 当前正在传分片已发出的字节，再除以文件总大小】
  // 不按"已成功片数 / 总片数"算，那样失败或暂停时进度会跳；按字节算才真实。
  function renderTotals() {
    if (state.hashing || !state.file) {
      if (!state.file) {
        els.totalText.textContent = '0 / 0';
        FT.setBar(els.totalBar, 0);
        FT.setBar(els.chunkBar, 0);
      }
      return;
    }
    const t = FT.uploadTotals(state.chunks, state.file.size);
    FT.setBar(els.totalBar, t.ratio);
    els.totalText.textContent = `${mbText(t.done)} / ${mbText(t.total)} (${FT.pct(t.ratio)})`;

    const current = state.currentIndex >= 0 ? state.chunks[state.currentIndex] : null;
    if (current && current.status === 'uploading') {
      FT.setBar(els.chunkBar, (current.loaded || 0) / current.size);
      els.chunkText.textContent = `第 ${current.index + 1}/${state.totalChunks} 片 · ${mbText(current.loaded || 0)} / ${mbText(current.size)}`;
    } else if (!state.running && !state.paused) {
      FT.setBar(els.chunkBar, 0);
    }
  }

  function renderReceived() {
    const list = state.received.slice().sort((a, b) => a - b);
    let bytes = 0;
    list.forEach((i) => {
      if (state.chunks[i]) bytes += state.chunks[i].size;
    });
    els.receivedText.textContent = `已收 ${list.length} / ${state.totalChunks} 片 · ${mbText(bytes)}`;
    els.receivedList.innerHTML = '';
    list.forEach((i) => {
      const chip = document.createElement('span');
      chip.className = 'chip green';
      chip.textContent = String(i);
      els.receivedList.appendChild(chip);
    });
  }

  function saveLocal(data) {
    try {
      localStorage.setItem(
        LS_KEY,
        JSON.stringify({
          fileHash: data.fileHash,
          fileName: data.fileName,
          size: data.totalSize,
          chunkSize: data.chunkSize,
          totalChunks: data.totalChunks,
          received: data.received,
          updatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        })
      );
    } catch (err) {
      /* localStorage 不可用时忽略，服务端清单才是准的 */
    }
  }

  async function precheck() {
    const res = await FT.api.json('POST', '/api/precheck', {
      fileHash: state.fileHash,
      fileName: state.file.name,
      chunkSize: state.chunkSize,
      totalChunks: state.totalChunks,
      totalSize: state.file.size,
    });
    if (!res.data || !res.data.ok) {
      throw new Error((res.data && res.data.reason) || 'PRECHECK_FAILED');
    }
    const data = res.data;
    state.received = data.received.slice();
    data.received.forEach((i) => {
      const c = state.chunks[i];
      if (c) {
        c.status = 'success';
        c.loaded = c.size;
      }
    });
    saveLocal(data);
    renderGrid();
    renderTotals();
    renderReceived();
    FT.bus.emit('precheck', { data, ls: readLocal() });
    return data;
  }

  function readLocal() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    } catch (err) {
      return null;
    }
  }

  async function uploadOne(c) {
    c.status = 'uploading';
    c.loaded = 0;
    c.error = null;
    state.currentIndex = c.index;
    updateCard(c);
    renderTotals();

    try {
      // 真正的 file.slice 在这里：按需切出当前分片的二进制，避免一次性把整个文件切进内存
      const blob = state.file.slice(c.start, c.end);
      const chunkMd5 = Md5.hashHex(await blob.arrayBuffer());

      const headers = {
        'X-File-Hash': state.fileHash,
        'X-Chunk-Index': String(c.index),
        'X-Chunk-Md5': chunkMd5,
        'X-File-Name': encodeURIComponent(state.file.name),
        'X-Total-Chunks': String(state.totalChunks),
        'X-Total-Size': String(state.file.size),
        'X-Chunk-Size': String(state.chunkSize),
      };
      const simIndex = Number(els.simIndex.value);
      if (els.simBad.checked && Number.isInteger(simIndex) && simIndex === c.index) {
        headers['X-Simulate-Bad'] = '1';
      }

      const path = '/api/upload/chunk' + (FT.demoSlow() ? '?delayMs=250' : '');
      // 【讲解：上传进度必须走 XMLHttpRequest，因为 fetch 没有 upload.onprogress 事件】
      // onProgress 里把"已发出字节"写回 c.loaded，renderTotals 用它算总进度。
      const { xhr, promise } = FT.api.uploadBlob({
        path,
        blob,
        headers,
        onProgress(loaded) {
          c.loaded = Math.min(loaded, c.size);
          updateCard(c);
          renderTotals();
        },
      });
      state.currentXhr = xhr;
      const res = await promise;
      state.currentXhr = null;

      if (res.data && res.data.ok) {
        c.status = 'success';
        c.loaded = c.size;
        if (!state.received.includes(c.index)) state.received.push(c.index);
      } else {
        c.status = 'failed';
        c.error = (res.data && res.data.reason) || 'HTTP ' + res.status;
        if (res.data && res.data.reason === 'SIMULATED_BAD_CHUNK') {
          els.simBad.checked = false;
          FT.toast(`第 ${c.index} 片被服务端判定 MD5 不匹配，已自动关闭坏片模拟；点“重试失败分片”即可只重传这一片`, 'bad');
        } else {
          FT.toast(`第 ${c.index} 片上传失败：${c.error}`, 'bad');
        }
      }
    } catch (err) {
      state.currentXhr = null;
      if (err && err.message === '已暂停') {
        c.status = 'pending';
        c.error = '已暂停';
      } else {
        c.status = 'failed';
        c.error = err.message || 'NETWORK_ERROR';
      }
    }

    updateCard(c);
    renderTotals();
    renderReceived();
  }

  async function startUpload(onlyIndices) {
    if (!state.file) {
      FT.toast('请先选择一个大文件', 'warn');
      return;
    }
    if (state.hashing || !state.fileHash) {
      FT.toast('正在计算文件 MD5，稍等一下', 'warn');
      return;
    }
    if (state.running) {
      FT.toast('上传已经在进行中', 'warn');
      return;
    }

    state.running = true;
    state.paused = false;
    els.start.textContent = '上传中…';

    try {
      // 【讲解：继续上传时先调 precheck，以服务端已收清单为准，不信前端 localStorage】
      await precheck();
      let queue;
      if (onlyIndices && onlyIndices.length) {
        queue = onlyIndices.map((i) => state.chunks[i]).filter((c) => c && c.status !== 'success');
      } else {
        // 过滤掉已经成功的分片，只传缺失/失败的，这就是断点续传
        queue = state.chunks.filter((c) => c.status !== 'success');
      }

      if (!queue.length) {
        els.info.textContent = '服务端已经收齐全部分片，可直接点“合并并校验”';
        return;
      }

      // 逐片顺序上传；暂停时 break，已成功的片不会重传
      for (const c of queue) {
        if (!state.running || state.paused) break;
        await uploadOne(c);
      }

      const left = state.chunks.filter((c) => c.status !== 'success');
      if (!left.length) {
        els.info.textContent = '全部 ' + state.totalChunks + ' 片已上传，可点“合并并校验”';
      } else if (state.paused) {
        els.info.textContent = `已暂停：已完成 ${state.totalChunks - left.length} 片，继续时只传缺失分片`;
      } else {
        els.info.textContent = `上传结束：还有 ${left.length} 片失败，可点“重试失败分片”`;
      }
    } catch (err) {
      FT.toast('上传中断：' + (err.message || err), 'bad');
    } finally {
      state.running = false;
      state.currentIndex = -1;
      els.start.textContent = '开始上传';
      renderTotals();
    }
  }

  // 【讲解：暂停只 abort 当前这一片的 XHR，已成功的片已经在服务端落盘，进度不归零】
  // 继续时 startUpload 会先 precheck，从服务端拿到真实已收清单，只补缺失分片。
  function pauseUpload() {
    if (!state.running) {
      FT.toast('当前没有正在进行的上传', 'warn');
      return;
    }
    state.paused = true;
    if (state.currentXhr) {
      try {
        state.currentXhr.abort();
      } catch (err) {
        /* ignore */
      }
    }
    FT.toast('已暂停：已完成的分片保留在服务端，继续时不会归零', 'info');
  }

  function retryFailed() {
    const failed = state.chunks.filter((c) => c.status === 'failed').map((c) => c.index);
    if (!failed.length) {
      FT.toast('没有失败的分片', 'warn');
      return;
    }
    FT.toast(`只重传失败分片：${failed.join(', ')}`, 'info');
    state.startUpload(failed);
  }

  async function mergeNow() {
    if (!state.file || !state.fileHash) {
      FT.toast('请先选择并上传文件', 'warn');
      return;
    }
    if (state.running) {
      FT.toast('上传还在进行，先暂停或等它结束', 'warn');
      return;
    }
    const left = state.chunks.filter((c) => c.status !== 'success');
    if (left.length) {
      FT.toast(`还有 ${left.length} 片没有成功，不能合并`, 'bad');
      return;
    }

    const res = await FT.api.json('POST', '/api/merge', {
      fileHash: state.fileHash,
      fileName: state.file.name,
      chunkSize: state.chunkSize,
      totalChunks: state.totalChunks,
      totalSize: state.file.size,
      totalMd5: state.fileHash,
    });
    const data = res.data;
    if (!data || !data.ok) {
      els.mergeResult.className = 'result bad';
      els.mergeResult.textContent = '合并失败：' + ((data && data.reason) || 'HTTP ' + res.status);
      return;
    }

    const v = data.verify;
    const ok = v.hashMatch && v.sizeMatch;
    els.mergeResult.className = 'result ' + (ok ? 'good' : 'bad');
    els.mergeResult.textContent = ok
      ? `合并成功：${data.file.displayName} · ${mbText(data.file.size)} · 整文件 MD5 一致（${data.file.md5.slice(0, 12)}…）`
      : `合并后校验不一致：前端 ${v.clientTotalMd5.slice(0, 12)}… / 服务端 ${v.serverMd5.slice(0, 12)}…`;
    FT.toast(ok ? '合并完成，整文件 hash 校验通过' : '整文件 hash 校验失败', ok ? 'good' : 'bad');
    FT.bus.emit('files-changed');
  }

  function resetAll() {
    resetState(false);
    els.info.textContent = '未选择文件';
    els.input.value = '';
    els.start.textContent = '开始上传';
    els.info.className = 'fileinfo';
    renderInfo();
  }

  state.startUpload = startUpload;
  state.pauseUpload = pauseUpload;
  state.retryFailed = retryFailed;
  state.mergeNow = mergeNow;
  state.resetAll = resetAll;
  state.precheckNow = precheck;
  state.readLocal = readLocal;

  init();
})();
