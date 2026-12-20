// upload-resume.js —— 上传断点续传面板（B 负责讲解）。
// 作用：演示“前端 localStorage 记录不可信，以服务端 precheck 清单为准”。
// 关键函数：runPrecheck —— 调 /api/precheck 拿 received 清单，算出缺失分片；继续上传时只传缺失项。
// 失败路径：刷新页面后前端状态全丢，只有 localStorage 里残留的旧记录；重新选择同一文件点“只传缺失分片”，
//          预检会显示服务端已收到前 N 片，队列自动跳过它们，总进度不会从 0 开始。
(function () {
  'use strict';
  const FT = window.FT;
  let els = {};

  function byId(id) {
    return document.getElementById(id);
  }

  function init() {
    els = {
      ls: byId('lsRecord'),
      server: byId('precheckInfo'),
      missing: byId('missingList'),
      precheck: byId('btnPrecheck'),
      resume: byId('btnResumeUpload'),
      clear: byId('btnClearLS'),
    };

    els.precheck.addEventListener('click', () => runPrecheck());
    els.resume.addEventListener('click', () => FT.bigUpload.startUpload());
    els.clear.addEventListener('click', () => {
      try {
        localStorage.removeItem('ft:lastUpload');
      } catch (err) {
        /* ignore */
      }
      renderLocal();
      FT.toast('已清空前端 localStorage 记录（服务端分片不受影响）', 'warn');
    });

    FT.bus.on('precheck', (payload) => renderServer(payload.data, payload.ls));
    renderLocal();
  }

  function renderLocal() {
    const record = FT.bigUpload.readLocal ? FT.bigUpload.readLocal() : null;
    if (!record) {
      els.ls.className = 'mini empty';
      els.ls.textContent = '暂无本地记录（刷新页面后这里就是“前端以为的状态”，不能当真）';
      return;
    }
    els.ls.className = 'mini';
    els.ls.textContent =
      `文件 ${record.fileName} · 大小 ${FT.fmtBytes(record.size)} · 分片 ${record.totalChunks} × ` +
      `${FT.fmtBytes(record.chunkSize)} · 前端记录已收 ${(record.received || []).length} 片 · ` +
      `更新于 ${record.updatedAt || '—'}`;
  }

  function chip(text, tone) {
    const span = document.createElement('span');
    span.className = 'chip ' + tone;
    span.textContent = String(text);
    return span;
  }

  function renderServer(data, ls) {
    if (!data) return;
    els.server.className = 'mini';
    els.server.textContent =
      `fileHash ${data.fileHash.slice(0, 12)}… · 服务端已收 ${data.received.length}/${data.totalChunks} 片` +
      `（${FT.fmtBytes(data.receivedBytes)}）· 缺失 ${data.missing.length} 片` +
      (data.merged ? ' · 服务端已有合并后的成品文件' : '');
    els.missing.innerHTML = '';
    data.received.forEach((i) => els.missing.appendChild(chip(i, 'green')));
    data.missing.forEach((i) => els.missing.appendChild(chip(i, 'red')));

    const localCount = ls && ls.received ? ls.received.length : 0;
    if (localCount !== data.received.length) {
      els.server.textContent +=
        ` · 注意：localStorage 记的是 ${localCount} 片，和服务端不一致，续传以服务端为准`;
    }
  }

  async function runPrecheck() {
    if (!FT.bigUpload.file) {
      FT.toast('请先在 A 面板选择一个大文件', 'warn');
      return;
    }
    try {
      const data = await FT.bigUpload.precheckNow();
      renderServer(data, FT.bigUpload.readLocal());
      FT.toast(`预检完成：服务端已有 ${data.received.length} 片，缺 ${data.missing.length} 片`, 'info');
    } catch (err) {
      FT.toast('预检失败：' + (err.message || err), 'bad');
    }
  }

  init();
})();
