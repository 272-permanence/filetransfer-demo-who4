// api.js —— 前端公共请求层 + 请求日志。
// 作用：把所有请求统一走这里，日志区才能看到方法、URL、关键请求头（Range/X-Chunk-Index…）、响应码（尤其是 206/400/429）。
// 关键函数：FT.api.json（fetch，适合 precheck/merge）、FT.api.uploadBlob（XHR，带 upload.onprogress）、
//          FT.api.rangeDownload（XHR + Range 头 + arraybuffer，支持 onprogress）。
// 失败路径：网络错误记为 ERR、主动暂停记为 ABORT、HTTP 错误照常返回 status，页面日志一眼能看出来。
(function () {
  'use strict';

  const FT = (window.FT = window.FT || {});

  FT.bus = {
    handlers: {},
    on(event, fn) {
      (this.handlers[event] = this.handlers[event] || []).push(fn);
    },
    emit(event, payload) {
      (this.handlers[event] || []).forEach((fn) => {
        try {
          fn(payload);
        } catch (err) {
          console.error(err);
        }
      });
    },
  };

  FT.sleep = function (ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  };

  FT.demoSlow = function () {
    const el = document.getElementById('demoSlow');
    return el ? el.checked : true;
  };

  FT.toast = function (message, type) {
    const box = document.getElementById('toast');
    if (!box) return;
    box.textContent = message;
    box.className = 'toast show ' + (type || 'info');
    clearTimeout(box._timer);
    box._timer = setTimeout(() => {
      box.className = 'toast';
    }, 2600);
  };

  function clock() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  const REQ_HEADERS = [
    'Range',
    'X-Chunk-Index',
    'X-Chunk-Md5',
    'X-File-Hash',
    'X-File-Name',
    'X-Total-Chunks',
    'X-Total-Size',
    'X-Chunk-Size',
    'X-Simulate-Bad',
    'X-Simulate-Fail',
  ];
  const RES_HEADERS = ['Content-Range', 'Content-Length', 'Accept-Ranges', 'Retry-After'];

  function headerText(obj, keys) {
    if (!obj) return '';
    const parts = [];
    keys.forEach((key) => {
      const realKey = Object.keys(obj).find((k) => k.toLowerCase() === key.toLowerCase());
      if (!realKey) return;
      let value = obj[realKey];
      if (typeof value === 'number') value = String(value);
      if (key === 'X-Chunk-Md5' || key === 'X-File-Hash') {
        value = String(value).slice(0, 8) + '…';
      }
      if (key === 'X-File-Name') {
        try {
          value = decodeURIComponent(value);
        } catch (err) {
          /* 保持原样 */
        }
      }
      parts.push(`${key}: ${value}`);
    });
    return parts.join(' · ');
  }

  function parseHeaders(raw) {
    const out = {};
    if (!raw) return out;
    raw.split(/\r?\n/).forEach((line) => {
      const idx = line.indexOf(':');
      if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    });
    return out;
  }

  function summarize(data) {
    if (!data || typeof data !== 'object') return '';
    if (data.ok === false) {
      const idx = data.chunkIndex !== undefined ? ` chunkIndex=${data.chunkIndex}` : '';
      return `${data.reason || 'FAILED'}${idx}${data.message ? ' · ' + data.message : ''}`;
    }
    if (data.file) {
      return `file=${data.file.displayName || data.file.name} · ${data.file.size} B`;
    }
    if (data.chunkIndex !== undefined) {
      return `chunk #${data.chunkIndex} · ${data.size} B · 已收 ${data.receivedCount} 片`;
    }
    if (data.received) {
      return `已收 ${data.received.length} 片 · 缺 ${data.missing ? data.missing.length : '?'} 片`;
    }
    return '';
  }

  FT.logRequest = function (entry) {
    const list = document.getElementById('clientLog');
    const count = document.getElementById('clientLogCount');
    if (!list) return;

    const item = document.createElement('div');
    const status = entry.status;
    let tone = 'ok';
    if (status === 'ERR' || status === 'ABORT' || (typeof status === 'number' && status >= 400)) tone = 'bad';
    if (status === 206) tone = 'range';
    if (status === 429) tone = 'limit';
    item.className = 'log-item ' + tone;

    const head = document.createElement('div');
    head.className = 'log-head';
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = entry.time || clock();
    const method = document.createElement('span');
    method.className = 'log-method';
    method.textContent = entry.method || 'GET';
    const path = document.createElement('span');
    path.className = 'log-path';
    path.textContent = entry.path || '';
    const code = document.createElement('span');
    code.className = 'log-code';
    code.textContent = String(status);
    const dur = document.createElement('span');
    dur.className = 'log-dur';
    dur.textContent = entry.duration ? `${entry.duration}ms` : '';
    head.append(time, method, path, code, dur);

    item.appendChild(head);

    const reqLine = document.createElement('div');
    reqLine.className = 'log-sub';
    const reqText = headerText(entry.reqHeaders, REQ_HEADERS);
    reqLine.textContent = '请求头：' + (reqText || '—');
    item.appendChild(reqLine);

    const resHead = headerText(entry.resHeaders, RES_HEADERS);
    if (resHead) {
      const resLine = document.createElement('div');
      resLine.className = 'log-sub';
      resLine.textContent = '响应头：' + resHead;
      item.appendChild(resLine);
    }

    const note = entry.note || summarize(entry.data) || entry.error || '';
    if (note) {
      const noteLine = document.createElement('div');
      noteLine.className = 'log-note';
      noteLine.textContent = '响应：' + note;
      item.appendChild(noteLine);
    }

    list.insertBefore(item, list.firstChild);
    while (list.children.length > 400) list.removeChild(list.lastChild);
    if (count) count.textContent = String(list.children.length);
  };

  function logFail(path, method, started, reqHeaders, err) {
    const aborted = err && err.aborted;
    FT.logRequest({
      time: clock(),
      method,
      path,
      status: aborted ? 'ABORT' : 'ERR',
      duration: Math.round(performance.now() - started),
      reqHeaders,
      note: aborted ? '请求被主动中止（暂停）' : err && err.message ? err.message : '网络错误',
    });
  }

  FT.api = {
    // 普通 JSON 请求：precheck / merge / 文件列表 / 健康检查
    async json(method, path, body, opts) {
      const options = opts || {};
      const started = performance.now();
      const headers = Object.assign({}, options.headers);
      const init = { method, headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }

      let res;
      let text = '';
      try {
        res = await fetch(path, init);
        text = await res.text();
      } catch (err) {
        if (!options.silent) logFail(path, method, started, headers, err);
        throw err;
      }

      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (err) {
          data = { raw: text };
        }
      }

      if (!options.silent) {
        FT.logRequest({
          time: clock(),
          method,
          path,
          status: res.status,
          duration: Math.round(performance.now() - started),
          reqHeaders: body !== undefined ? headers : {},
          data,
        });
      }
      return { status: res.status, ok: res.ok, data };
    },

    // 【讲解：上传进度只能用 XHR，fetch 没有 upload.onprogress 事件】
    // xhr.upload.onprogress 不断回调"已发出字节"，前端拿它算当前分片和总进度。
    uploadBlob(options) {
      const xhr = new XMLHttpRequest();
      const started = performance.now();
      const headers = Object.assign({}, options.headers);
      xhr.open('POST', options.path, true);

      Object.keys(headers).forEach((key) => {
        xhr.setRequestHeader(key, headers[key]);
      });

      if (xhr.upload && typeof options.onProgress === 'function') {
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) options.onProgress(event.loaded, event.total);
        };
      }

      const promise = new Promise((resolve, reject) => {
        xhr.onload = () => {
          let data = null;
          try {
            data = JSON.parse(xhr.responseText || '{}');
          } catch (err) {
            data = { raw: xhr.responseText };
          }
          FT.logRequest({
            time: clock(),
            method: 'POST',
            path: options.path,
            status: xhr.status,
            duration: Math.round(performance.now() - started),
            reqHeaders: headers,
            data,
            note: options.note,
          });
          resolve({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, data });
        };
        xhr.onerror = () => {
          logFail(options.path, 'POST', started, headers, new Error('网络错误'));
          reject(new Error('网络错误'));
        };
        xhr.onabort = () => {
          logFail(options.path, 'POST', started, headers, { aborted: true });
          const err = new Error('已暂停');
          reject(err);
        };
      });

      xhr.send(options.blob);
      return { xhr, promise };
    },

    // 【讲解：Range 下载用 XHR，responseType=arraybuffer，方便最后拼 Blob】
    // 请求头 Range: bytes=start-end 告诉服务端要哪一段；服务端回 206 + Content-Range。
    rangeDownload(options) {
      const xhr = new XMLHttpRequest();
      const started = performance.now();
      const headers = { Range: `bytes=${options.start}-${options.end}` };
      const path = options.path;
      xhr.open('GET', path, true);
      xhr.responseType = 'arraybuffer';
      Object.keys(headers).forEach((key) => {
        xhr.setRequestHeader(key, headers[key]);
      });

      // 下载进度用 xhr.onprogress（注意不是 xhr.upload.onprogress）
      if (typeof options.onProgress === 'function') {
        xhr.onprogress = (event) => {
          options.onProgress(event.loaded, event.total);
        };
      }

      const promise = new Promise((resolve, reject) => {
        xhr.onload = () => {
          const resHeaders = parseHeaders(xhr.getAllResponseHeaders());
          let data = null; // 429 时 body 是 JSON 的二进制，演示里不需要解析
          FT.logRequest({
            time: clock(),
            method: 'GET',
            path,
            status: xhr.status,
            duration: Math.round(performance.now() - started),
            reqHeaders: headers,
            resHeaders,
            note:
              xhr.status === 206
                ? `206 Partial Content · ${resHeaders['Content-Range'] || ''}`
                : xhr.status === 429
                ? `429 超出服务端并发上限，稍后排队重试 · Retry-After: ${resHeaders['Retry-After'] || '1'}`
                : `HTTP ${xhr.status}`,
          });
          resolve({ status: xhr.status, headers: resHeaders, data: xhr.response });
        };
        xhr.onerror = () => {
          logFail(path, 'GET', started, headers, new Error('网络错误'));
          reject(new Error('网络错误'));
        };
        xhr.onabort = () => {
          logFail(path, 'GET', started, headers, { aborted: true });
          const err = new Error('已暂停');
          reject(err);
        };
      });

      xhr.send();
      return { xhr, promise };
    },
  };

  // 供调试：在控制台直接看 FT
  window.FT = FT;
})();
