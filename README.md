# 文件上传与下载演示 Demo

期中作业用的最小可运行 Demo：大文件分片上传 / 坏片重传 / 小文件批量上传 / 上传与下载断点续传 / 进度条 / 高并发 Range 下载。

技术栈：前端原生 HTML + CSS + JavaScript；后端 Node.js + Express；文件存本地磁盘。**没有**登录、权限、数据库、Redis、云存储。

## 快速开始

```bash
cd D:\projects\filetransfer
npm install
npm run make:demo     # 生成 demo-files\big-100MB.bin 和 15 个小文件（只需一次）
npm start             # 或 npm run dev
```

浏览器打开 <http://localhost:3000>。

- 需要 Node.js 18+（本项目已在 Node 24 上验证）。
- 页面右上角有“生成 100MB 演示文件”按钮，会在服务端 `files/` 下生成 `demo-big-100MB.bin`，用于直接演示下载。
- 端口被占用时可换端口：PowerShell 里执行 `$env:PORT=3001; npm start`。

## 目录结构

```
filetransfer/
├─ server.js                 # 入口：初始化目录、挂 /api 路由、静态页面、统一错误处理
├─ src/
│  ├─ config.js              # 端口、目录、分片大小上限、下载并发上限、慢速演示参数
│  ├─ logger.js              # 内存日志（前端轮询 /api/logs 展示）
│  ├─ storage.js             # 路径安全、meta 读写、已收分片扫描、成品文件定位
│  ├─ precheck.js            # POST /api/precheck：返回服务端已收分片清单（断点续传权威来源）
│  ├─ chunk-upload.js        # POST /api/upload/chunk：先校验 chunkMd5 再落盘，坏片返回 chunkIndex
│  ├─ merge.js               # POST /api/merge：按序合并 + 整文件 MD5 校验
│  ├─ batch-upload.js        # POST /api/upload/small：单个小文件整文件上传（供批量队列逐个调用）
│  ├─ download-range.js      # GET /api/download：Range → 206 / 416 / 429，慢速流
│  ├─ concurrency-limit.js   # 服务端内存并发计数器（默认上限 4）
│  └─ routes.js              # 汇总路由 + /health、/logs、/files、生成演示文件
├─ public/
│  ├─ index.html             # 单页界面（A 分片 / B 批量 / B 续传 / C 下载 / C 并发 / D 日志）
│  ├─ css/style.css
│  └─ js/
│     ├─ md5.js              # 浏览器端增量 MD5（与 Node crypto 结果一致）
│     ├─ api.js              # XHR 封装、请求日志、toast
│     ├─ progress.js         # 进度条 / 字节格式化 / 状态文案
│     ├─ upload-chunk.js     # A：File.slice 分片、分片 MD5、坏片重试、合并
│     ├─ batch-upload.js     # B：批量队列 + 并发上限 + 单文件状态机
│     ├─ upload-resume.js    # B：precheck 对比 localStorage，只补缺失分片
│     ├─ download-range.js   # C：单段 Range 断点续传（offset + 206）
│     ├─ concurrent-download.js # C：多 Range 分段 + 并发池
│     └─ main.js             # 文件列表、日志轮询、服务端并发徽章
├─ scripts/make-demo-files.js
├─ demo-files/               # 录屏用文件（make:demo 生成）
├─ uploads/                  # 临时分片：uploads/<fileHash>/0000.part + meta.json
└─ files/                    # 合并后的成品：files/<fileHash>__<文件名> + .meta.json
```

## 接口一览

| 方法 | 路径 | 关键参数 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/precheck` | JSON：`fileHash`、`fileName`、`chunkSize`、`totalChunks`、`totalSize` | 返回 `received`（已收序号）、`receivedBytes`、`missing`（缺失序号）、`merged` |
| POST | `/api/upload/chunk` | 二进制 body；请求头 `X-File-Hash`、`X-Chunk-Index`、`X-Chunk-Md5`、`X-Total-Chunks`、`X-Total-Size`、`X-Chunk-Size`、`X-File-Name`（URL 编码）；可选 `X-Simulate-Bad: 1`；可选查询 `delayMs` | 成功返回 `ok/chunkIndex/size`；失败返回 400 + `chunkIndex` + `reason` |
| POST | `/api/merge` | JSON：`fileHash`、`fileName`、`chunkSize`、`totalChunks`、`totalSize`、`totalMd5` | 缺片 409；按序拼接并校验整文件 MD5，返回 `verify.hashMatch` |
| POST | `/api/upload/small` | 二进制 body；`X-File-Hash`、`X-File-Name`；可选 `X-Simulate-Fail: 1` | 单个小文件上传；模拟失败返回 500 |
| GET | `/api/download` | `file`；请求头 `Range: bytes=start-end`；可选 `slow=1` | 200 或 206（含 `Content-Range`、`Content-Length`、`Accept-Ranges`）；越界 416；并发超限 429 |
| GET | `/api/download/meta` | `file` | 文件大小、MD5、是否支持 Range |
| GET | `/api/download/status` | `file`、`offset` | 断点状态（剩余字节、能否续传） |
| GET | `/api/files` | — | 成品文件列表（下载下拉框用） |
| GET | `/api/logs` | `since` | 服务端日志增量（含并发计数） |
| GET | `/api/health` | — | 当前下载并发 `active/max` |
| POST | `/api/debug/make-testfile` | — | 生成 100MB 演示文件到 `files/` |

约定：分片序号从 0 开始；分片文件名 `NNNN.part`；合并成品名 `<fileHash>__<安全文件名>`。

## 推荐录屏顺序

1. **A 分片 + 坏片重传**：选 `demo-files/big-100MB.bin`，分片 5MB → 出现 20 片；正常传几片；勾选“模拟坏片”并设为第 7 片 → 第 7 片红色失败、其余成功；点“重试失败分片”→ 只传第 7 片；点“合并并校验”→ 总 MD5 一致。
2. **B 批量上传**：一次选 `demo-files/` 里 10~20 个小文件，并发上限 3；勾选“让下一个文件失败”→ 只有一个文件变红，点行内“重试”单独补传；观察队列并发数始终 ≤ 3。
3. **B 上传断点续传**：大文件传到一半点“暂停”（或真的刷新页面）；重新选同一文件 → 点“调用 /precheck”，绿色为服务端已收、红色为缺失；点“只传缺失分片”补完再合并。
4. **C 下载断点续传**：下载区选成品文件，开启“慢速演示”，下到一半点“暂停”→ 看 `offset`；点继续 → 请求日志出现 `Range: bytes=<offset>-` 与 `206 Partial Content`；完成后提示大小校验通过。
5. **C 高并发下载**：并发数填 4 → 四个分段并行推进、总进度上涨；把并发数改成 8~10 → 日志出现 429 与“限流等待”，服务端日志 `active=4/4`；完成后校验文件大小。
6. **D 进度条 + 日志**：全程展示双栏日志（请求头 / 状态码 / 服务端 active），最后回看进度条暂停不归零、继续从断点增长。

## 可手动触发的失败路径

| 现象 | 触发方式 | 预期 |
| --- | --- | --- |
| 坏片重传 | 勾选“模拟坏片”，序号填 7 | `/api/upload/chunk` 返回 400 `SIMULATED_BAD_CHUNK` + `chunkIndex=7`，前端只重传该片 |
| 缺片合并 | 暂停后直接点“合并并校验” | 409 `CHUNKS_MISSING` + 缺失清单 |
| 小文件失败 | 勾选“让下一个文件失败”再开始批量上传 | 该文件 500 `SIMULATED_FAILURE`，其他文件继续完成，可单独重试 |
| 下载并发超限 | 并发数调到 8 以上 | 429 `DOWNLOAD_CONCURRENCY_LIMIT`，前端标记“限流等待”后自动重试 |
| Range 越界 | 手动 `curl -H "Range: bytes=999999999-" ...` | 416 + `Content-Range: bytes */<size>` |
| 分片过大 | 改前端分片为 10MB 以上仍低于 20MB 上限；超过 `MAX_CHUNK_BYTES` | 413 `PAYLOAD_TOO_LARGE` |

## 想改一个参数再讲解（答辩常用）

- 分片大小：`public/index.html` 的 `#chunkSize`（演示时直接改，1/2/5/10MB）。
- 服务端下载并发上限：`src/config.js` 的 `MAX_DOWNLOAD_CONCURRENCY`（默认 4），改完重启。
- 分片 body 上限：`src/config.js` 的 `MAX_CHUNK_BYTES`（默认 20MB）。
- 慢速演示速度：`src/config.js` 的 `SLOW_BLOCK_BYTES / SLOW_BLOCK_DELAY_MS`（默认 1MB / 100ms ≈ 10MB/s）。
- 批量上传并发：页面 `#batchConcurrency`（1~6，默认 3）。

## 常见问题

- **429 太多**：把并发数降到 ≤ 4，或调大 `MAX_DOWNLOAD_CONCURRENCY` 后重启。
- **看不到进度条动**：确认勾选“演示节流 / 慢速演示”，并把分片大小调小。
- **想重新演示续传**：清空 `uploads/`、`files/` 下的测试文件，刷新页面；`files/` 里的演示大文件可保留。
- **刷新后不知道传到哪**：以“调用 /precheck”的结果为准；localStorage 只是前端旧记录，不可信。
- **文件名乱码**：前端一律 `encodeURIComponent` 后放 `X-File-Name`，服务端解码；直接调接口时注意编码。
