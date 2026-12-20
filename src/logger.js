// 服务端内存日志：前端请求日志之外的“服务端视角”，重点记录下载并发计数、429、坏片、合并校验。
// 只保存在内存里，重启即清空，够演示用。
const entries = [];
let seq = 0;
const MAX_ENTRIES = 800;

function add(type, message, data) {
  seq += 1;
  const entry = Object.assign(
    {
      seq,
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      type,
      message,
    },
    data || {}
  );
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  console.log(`[server #${entry.seq}] ${message}`, data || '');
  return entry;
}

function list(since) {
  const from = Number(since) || 0;
  return {
    seq,
    logs: entries.filter((item) => item.seq > from),
  };
}

module.exports = { add, list };
