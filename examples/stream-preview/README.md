# 流水预览（Stream Preview）

浏览器里流式渲染超大文本（日志 / 流水）的最小示例：边收边渲染，缓冲硬顶 2 MB，
末尾没有换行符的最后一行照算，上传中断时报得出未落地字节数，断点续传不重复渲染。

## 运行

```sh
# 验收基准（Node，无需任何依赖）
node examples/stream-preview/bench.mjs

# 浏览器演示：直接双击打开，或起个静态服务
npx serve examples/stream-preview
```

## 设计要点

- **O(1) 提交**：每块数据只做一次 `indexOf` 扫描和至多两次切片，行片段存数组，
  合批时一次 `join` 交给 `commit`；绝不 `innerHTML +=`（那是逐块渲染 39.7 秒的根因，
  每次重解析全部内容是 O(n²)）。页面侧用 `append(text)` 追加文本节点，布局增量进行。
- **缓冲硬顶 2 MB**：写入前先检查 `pending + incoming > maxBufferBytes` 则先合批，
  峰值缓冲（含末尾半行）任何时刻都不超过上限；超长单行按部分行（partial）提前落地。
- **慢速流按时间合批**：超过 `maxFlushInterval`（默认 100 ms）未合批则强制合一次，
  界面一秒只跳十来次，缓冲自然远低于上限。
- **末尾半行**：未换行的残尾（carry）跨块保留，`end()` 时即使文件没有最后一个
  换行符也计为一行——1000 行就是 1000 行。
- **中断可交代**：`interrupt(reason)` 返回并回调完整快照，
  `pendingBytes = bytesReceived - bytesCommitted` 即未落地字节数；已提交的行单调递增，
  用 `new StreamPreview({ initialBytes, initialLines })` 从 `bytesCommitted`
  字节偏移续传，已渲染的行一条不重复、一条不丢。

## API

```js
const preview = new StreamPreview({
  maxBufferBytes: 2 * 1024 * 1024, // 缓冲硬顶
  maxFlushInterval: 100, // 慢速流合批间隔（ms）
  initialBytes: 0, // 续传：已提交的字节偏移
  initialLines: 0, // 续传：已渲染的行数
  commit(text, meta) {}, // meta: { bytes, lines, flushes, reason, endsMidLine }
  onProgress(stats) {},
  onInterrupted(stats) {}
})

preview.write(chunk) // string | Uint8Array | ArrayBuffer
preview.end() // 正常结束，冲刷残尾
preview.interrupt(reason) // 中断：返回含 pendingBytes 的快照
preview.stats() // { bytesReceived, bytesCommitted, pendingBytes, lines, flushes, peakBufferBytes, elapsedMs }
```

## 验收口径（bench.mjs 全部断言）

| 指标 | 基线（逐块渲染） | 本实现 |
| --- | --- | --- |
| 160 MB 渲染 | 39.7 s | < 1.2 s（实测约 0.3 s） |
| 峰值缓冲 | 0.31 MB（但 2559 次刷新） | ≤ 2 MB 硬顶 |
| 末尾无换行 1000 行 | 读出 999 行 | 1000 行，内容逐字节一致 |
| 中断未落地字节 | 无声丢失 | `pendingBytes` 精确报出 |
| 续传 | 进度卡住、可能重复 | 字节偏移续传，内容逐字节一致 |
