// download-range.js —— 下载断点续传（C 负责讲解）。
// 作用：前端记录 offset，继续时发 Range: bytes=offset-，后端返回 206 + Content-Range；这里把每段收到的数据存起来最后拼成 Blob。
// 关键函数：startDownload（循环请求 8MB 一段，累计 offset）、pause（中止当前请求但保留已完成 offset）。
// 失败路径：暂停后日志里能看到下一次请求头 Range: bytes=<offset>-、响应 206；如果服务端并发满会返回 429，前端会等待后重试。
(function () {
  'use strict';
  const FT = window.FT;
  const SEG_BYTES = 8 * 1024 * 1024;

  const state = (FT.downloadResume = {
    selected: null,
    displayName: '',
    size: 0,
    md5: null,
    offset: 0,
    parts: [],
    running: false,
    paused: false,
    xhr: null,
  });

  let els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function init() {
    els = {
      select: byId('dlFile'),
      slow: byId('dlSlow'),
      start: byId('btnDlStart'),
      pause: byId('btnDlPause'),
      reset: byId('btnDlReset'),
      bar: byId('dlBar'),
      text: byId('dlText'),
      offset: byId('dlOffset'),
      result: byId('dlResult'),
    };

    els.select.addEventListener('change', () => selectFile(els.select.value));
    els.start.addEventListener('click', () => startDownload());
    els.pause.addEventListener('click', () => pauseDownload());
    els.reset.addEventListener('click', () => resetDownload(true));
    render();
  }

  async function selectFile(name) {
    resetDownload(false);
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
      state.offset = 0;
      state.parts = [];
      els.result.className = 'result';
      els.result.textContent = '';
      render();
    } catch (err) {
      FT.toast('读取文件大小失败：' + err.message, 'bad');
    }
  }

  function render() {
    if (!state.selected) {
      els.text.textContent = '0 / 0';
      els.offset.textContent = '当前 offset: 0 B';
      FT.setBar(els.bar, 0);
      return;
    }
    const ratio = state.size ? state.offset / state.size : 0;
    FT.setBar(els.bar, ratio);
    els.text.textContent = `${FT.fmtBytes(state.offset)} / ${FT.fmtBytes(state.size)} (${FT.pct(ratio)})`;
    els.offset.textContent =
      `当前 offset: ${FT.fmtBytes(state.offset)}（继续时请求头 Range: bytes=${state.offset}-）` +
      (state.md5 ? ` · 服务端 MD5 ${state.md5.slice(0, 12)}…` : '');
  }

  function endpoint() {
    return (
      '/api/download?file=' +
      encodeURIComponent(state.selected) +
      (els.slow && els.slow.checked ? '&slow=1' : '')
    );
  }

  // 【讲解：每次只请求 8MB 一段，循环直到 offset 到达文件末尾】
  // start = 当前 offset，end = min(start+8MB-1, size-1)；服务端回 206 后才把 offset 推进到 end+1。
  async function startDownload() {
    if (!state.selected) {
      FT.toast('请先选择一个服务器上的文件', 'warn');
      return;
    }
    if (state.running) return;
    if (state.offset >= state.size) {
      FT.toast('这个文件已经下载完成，点“重置”可重新开始', 'warn');
      return;
    }

    state.running = true;
    state.paused = false;
    els.result.className = 'result';
    els.result.textContent = '';
    let attempts = 0;

    while (state.running && state.offset < state.size) {
      const start = state.offset;
      const end = Math.min(start + SEG_BYTES - 1, state.size - 1);
      const { xhr, promise } = FT.api.rangeDownload({
        path: endpoint(),
        start,
        end,
        // 【讲解：当前进度 = 本段起点 + 本段已收到字节，进度条从 offset 继续涨，不归零】
        onProgress(loaded) {
          renderOffset(start + Math.min(loaded, end - start + 1));
        },
      });
      state.xhr = xhr;

      let res;
      try {
        res = await promise;
      } catch (err) {
        state.xhr = null;
        if (state.paused || err.message === '已暂停') break;
        els.result.className = 'result bad';
        els.result.textContent = '下载中断：' + err.message;
        break;
      }
      state.xhr = null;
      if (state.paused) break;

      if (res.status === 429) {
        attempts += 1;
        if (attempts > 30) {
          els.result.className = 'result bad';
          els.result.textContent = '服务端持续返回 429，已放弃本次下载';
          break;
        }
        els.result.className = 'result warn';
        els.result.textContent = '服务端并发已满（429），稍后自动重试…';
        await FT.sleep(400);
        continue;
      }

      // 【讲解：必须是 206 才说明服务端真按 Range 返回了片段；返回 200 就是忽略了 Range，拼起来会错位】
      if (res.status !== 206) {
        els.result.className = 'result bad';
        els.result.textContent = `期望 206 Partial Content，实际收到 ${res.status}`;
        break;
      }

      // 整段成功才推进 offset，所以暂停丢掉的那一小段会重下，但绝不会拼出半个字节的文件
      attempts = 0;
      state.parts.push(res.data);
      state.offset = end + 1;
      render();
    }

    state.running = false;

    if (state.offset >= state.size) {
      finishDownload();
    } else if (state.paused) {
      els.result.className = 'result warn';
      els.result.textContent = `已暂停，offset 保留在 ${FT.fmtBytes(state.offset)}，继续时从该位置请求`;
      render();
    }
  }

  function renderOffset(value) {
    const shown = Math.min(value, state.size);
    FT.setBar(els.bar, state.size ? shown / state.size : 0);
    els.text.textContent = `${FT.fmtBytes(shown)} / ${FT.fmtBytes(state.size)} (${FT.pct(shown / state.size)})`;
  }

  // 【讲解：所有段按顺序拼成 Blob，比较 blob.size 与文件总大小，校验通过才触发保存】
  function finishDownload() {
    const blob = new Blob(state.parts, { type: 'application/octet-stream' });
    const ok = blob.size === state.size;
    els.result.className = 'result ' + (ok ? 'good' : 'bad');
    els.result.textContent = ok
      ? `下载完成：${FT.fmtBytes(blob.size)} · 文件大小校验通过 · 服务端 MD5 ${state.md5 ? state.md5.slice(0, 12) + '…' : '—'}`
      : `下载完成但大小不一致：收到 ${FT.fmtBytes(blob.size)}，应为 ${FT.fmtBytes(state.size)}`;

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = state.displayName || 'download.bin';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);

    state.parts = [];
    state.offset = state.size;
    renderOffset(state.size);
    render();
  }

  // 【讲解：暂停只 abort 当前这个 8MB 请求，已收好的 offset 保留；继续时把 offset 拼进 Range 头】
  function pauseDownload() {
    if (!state.running) {
      FT.toast('当前没有正在进行的下载', 'warn');
      return;
    }
    state.paused = true;
    if (state.xhr) {
      try {
        state.xhr.abort();
      } catch (err) {
        /* ignore */
      }
    }
    FT.toast('已暂停下载，offset 已保留；继续时会带 Range 头', 'info');
  }

  function resetDownload(showToast) {
    if (state.xhr) {
      try {
        state.xhr.abort();
      } catch (err) {
        /* ignore */
      }
    }
    state.running = false;
    state.paused = false;
    state.xhr = null;
    state.offset = 0;
    state.parts = [];
    if (showToast) {
      els.result.className = 'result';
      els.result.textContent = '';
      FT.toast('已重置下载进度', 'warn');
    }
    render();
  }

  state.selectFile = selectFile;
  state.startDownload = startDownload;
  state.pauseDownload = pauseDownload;
  state.resetDownload = resetDownload;

  init();
})();
