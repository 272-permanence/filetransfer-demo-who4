// main.js —— 页面接线：文件列表、服务端日志轮询、健康状态、清空日志。
// 作用：把四个模块的产物（合并后的文件、批量上传的小文件）汇总到下载下拉框，并轮询服务端日志把并发计数显示出来。
// 关键函数：refreshFiles、pollLogs、pollHealth。日志轮询请求本身静默，不污染“请求日志”面板。
// 失败路径：服务端没起来时顶部状态变红、日志区提示，点“刷新文件列表”可重新拉取。
(function () {
  'use strict';
  const FT = window.FT;

  let lastSeq = 0;
  let polling = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function setServerBadge(ok, text) {
    const el = byId('serverState');
    if (!el) return;
    el.className = 'badge ' + (ok ? 'ok' : 'bad');
    el.textContent = text;
  }

  function fillSelect(select, files) {
    if (!select) return;
    const previous = select.value;
    select.innerHTML = '';
    if (!files.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无文件，点“生成 100MB 演示文件”';
      select.appendChild(opt);
      return;
    }
    files.forEach((f) => {
      const opt = document.createElement('option');
      opt.value = f.name;
      opt.textContent = `${f.displayName} · ${FT.fmtBytes(f.size)}`;
      select.appendChild(opt);
    });
    if (files.some((f) => f.name === previous)) {
      select.value = previous;
    } else {
      select.value = files[0].name;
      select.dispatchEvent(new Event('change'));
    }
  }

  async function refreshFiles() {
    try {
      const res = await FT.api.json('GET', '/api/files', undefined, { silent: true });
      if (!res.data || !res.data.ok) throw new Error('FILES_FAILED');
      const files = res.data.files;
      fillSelect(byId('dlFile'), files);
      fillSelect(byId('cdFile'), files);
      return files;
    } catch (err) {
      FT.toast('获取服务器文件列表失败：' + err.message, 'bad');
      return [];
    }
  }

  function appendServerLog(entry) {
    const box = byId('serverLog');
    const count = byId('serverLogCount');
    if (!box) return;
    const item = document.createElement('div');
    item.className = 'log-item server ' + (entry.type || 'info');
    const head = document.createElement('div');
    head.className = 'log-head';
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = entry.time || '';
    const seq = document.createElement('span');
    seq.className = 'log-seq';
    seq.textContent = `#${entry.seq}`;
    const type = document.createElement('span');
    type.className = 'log-type';
    type.textContent = entry.type || 'log';
    head.append(time, seq, type);
    const msg = document.createElement('div');
    msg.className = 'log-msg';
    msg.textContent = entry.message;
    item.append(head, msg);
    box.appendChild(item);
    while (box.children.length > 400) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
    if (count) count.textContent = String(box.children.length);
  }

  async function pollLogs() {
    if (polling) return;
    polling = true;
    try {
      const res = await FT.api.json('GET', `/api/logs?since=${lastSeq}`, undefined, { silent: true });
      if (res.data && res.data.ok) {
        res.data.logs.forEach(appendServerLog);
        lastSeq = res.data.seq;
      }
      setServerBadge(true, '服务端在线');
    } catch (err) {
      setServerBadge(false, '服务端离线');
    } finally {
      polling = false;
    }
  }

  async function pollHealth() {
    try {
      const res = await FT.api.json('GET', '/api/health', undefined, { silent: true });
      if (!res.data || !res.data.ok) throw new Error('HEALTH_FAILED');
      const c = res.data.concurrency;
      setServerBadge(true, '服务端在线');
      const el = byId('serverConc');
      if (el) {
        el.textContent = `服务端下载并发 ${c.active}/${c.max}`;
        el.className = 'badge ' + (c.active >= c.max ? 'bad' : 'ok');
      }
    } catch (err) {
      setServerBadge(false, '服务端离线');
    }
  }

  function clearLogs() {
    const client = byId('clientLog');
    const server = byId('serverLog');
    if (client) client.innerHTML = '';
    if (server) server.innerHTML = '';
    const a = byId('clientLogCount');
    const b = byId('serverLogCount');
    if (a) a.textContent = '0';
    if (b) b.textContent = '0';
  }

  async function makeTestFile() {
    const btn = byId('btnMakeTest');
    btn.disabled = true;
    btn.textContent = '生成中…（约 100MB）';
    try {
      const res = await FT.api.json('POST', '/api/debug/make-testfile');
      if (!res.data || !res.data.ok) throw new Error((res.data && res.data.reason) || 'MAKE_FAILED');
      FT.toast(
        res.data.existed ? '演示文件已存在，直接用于下载' : '已生成 100MB 演示文件',
        'good'
      );
      await refreshFiles();
      const target = res.data.file.name;
      [byId('dlFile'), byId('cdFile')].forEach((sel) => {
        if (sel) {
          sel.value = target;
          sel.dispatchEvent(new Event('change'));
        }
      });
    } catch (err) {
      FT.toast('生成演示文件失败：' + err.message, 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = '生成 100MB 演示文件';
    }
  }

  function init() {
    byId('btnMakeTest').addEventListener('click', makeTestFile);
    byId('btnFilesRefresh').addEventListener('click', () => {
      refreshFiles().then((files) => FT.toast(`已刷新文件列表：${files.length} 个`, 'info'));
    });
    byId('btnClearLog').addEventListener('click', clearLogs);
    FT.bus.on('files-changed', () => refreshFiles());

    refreshFiles();
    pollHealth();
    pollLogs();
    setInterval(pollHealth, 1500);
    setInterval(pollLogs, 1200);
  }

  FT.refreshFiles = refreshFiles;
  init();
})();
