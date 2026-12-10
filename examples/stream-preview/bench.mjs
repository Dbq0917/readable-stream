import { performance } from 'node:perf_hooks'
import StreamPreview from './preview.js'

const MIB = 1024 * 1024
const TOTAL = 160 * MIB
const CHUNK = 64 * 1024
const LINE = 'x'.repeat(127) + '\n' // 128 bytes per line

let failures = 0

function check(label, ok, detail) {
  const mark = ok ? 'PASS' : 'FAIL'
  if (!ok) failures += 1
  console.log(`  [${mark}] ${label}${detail ? ` — ${detail}` : ''}`)
}

function fmtBytes(n) {
  return `${(n / MIB).toFixed(2)} MB`
}

function buildBuffer() {
  const buf = Buffer.alloc(TOTAL)
  const lineBuf = Buffer.from(LINE)
  for (let off = 0; off < TOTAL; off += lineBuf.length) {
    lineBuf.copy(buf, off, 0, Math.min(lineBuf.length, TOTAL - off))
  }
  return buf
}

async function scenarioSpeed() {
  console.log('\n[1] 160 MB 全量渲染（64 KB 块）')
  const buf = buildBuffer()
  const expectedLines = TOTAL / LINE.length
  let sinkBytes = 0
  let sinkLines = 0
  const preview = new StreamPreview({
    commit(text, meta) {
      sinkBytes += meta.bytes
      sinkLines += meta.lines
    }
  })
  const start = performance.now()
  for (let off = 0; off < buf.length; off += CHUNK) {
    preview.write(buf.subarray(off, Math.min(off + CHUNK, buf.length)))
  }
  const stats = preview.end()
  const elapsed = performance.now() - start
  console.log(
    `  耗时 ${elapsed.toFixed(0)} ms | 峰值缓冲 ${fmtBytes(stats.peakBufferBytes)} | ` +
      `刷新 ${stats.flushes} 次 | 行数 ${stats.lines}`
  )
  check('耗时 ≤ 1400 ms（目标 1200 ms）', elapsed <= 1400, `${elapsed.toFixed(0)} ms`)
  check('峰值缓冲 ≤ 2 MB', stats.peakBufferBytes <= 2 * MIB, fmtBytes(stats.peakBufferBytes))
  check('行数完整', stats.lines === expectedLines, `${stats.lines}/${expectedLines}`)
  check('字节全部落地', stats.bytesCommitted === TOTAL && sinkBytes === TOTAL, fmtBytes(stats.bytesCommitted))
  check('提交行数与接收一致', sinkLines === expectedLines)
  check('无残留', stats.pendingBytes === 0)
}

function scenarioMissingTrailingNewline() {
  console.log('\n[2] 末尾无换行符的 1000 行')
  const text = Array.from({ length: 1000 }, (_, i) => `line-${i}`).join('\n')
  let received = ''
  const preview = new StreamPreview({
    commit(chunk) {
      received += chunk
    }
  })
  // Odd-sized splits to force lines to span chunk boundaries.
  for (let off = 0; off < text.length; off += 777) {
    preview.write(text.slice(off, off + 777))
  }
  const stats = preview.end()
  check('1000 行一条不少', stats.lines === 1000, `${stats.lines}/1000`)
  check('内容逐字节一致', received === text)
}

async function scenarioInterrupt() {
  console.log('\n[3] 上传中断 + 断点续传')
  const lines = 100 * 1024
  const content = Buffer.from(LINE.repeat(lines))
  const totalBytes = content.length
  let received = ''
  const sink = (chunk) => {
    received += chunk
  }
  let interruptStats = null
  const first = new StreamPreview({
    commit: sink,
    onInterrupted(stats) {
      interruptStats = stats
    }
  })
  const abortAfterChunks = 800
  let off = 0
  for (let i = 0; i < abortAfterChunks; i++) {
    first.write(content.subarray(off, off + CHUNK))
    off += CHUNK
  }
  const snapshot = first.interrupt(new Error('upload aborted'))
  const pending = snapshot.pendingBytes
  console.log(
    `  中断时已渲染 ${snapshot.lines} 行 | 未落地 ${pending} 字节 | 已提交 ${fmtBytes(snapshot.bytesCommitted)}`
  )
  check('中断回调触发', interruptStats !== null)
  check('未落地字节报得出数', pending > 0 && pending === snapshot.bytesReceived - snapshot.bytesCommitted, `${pending}`)
  check('已渲染行数即提交行数', snapshot.lines > 0 && snapshot.bytesCommitted + pending === snapshot.bytesReceived)

  // Resume from the exact byte offset; rendered lines must not repeat.
  const resumed = new StreamPreview({
    initialBytes: snapshot.bytesCommitted,
    initialLines: snapshot.lines,
    commit: sink
  })
  for (let rest = snapshot.bytesCommitted; rest < totalBytes; rest += CHUNK) {
    resumed.write(content.subarray(rest, Math.min(rest + CHUNK, totalBytes)))
  }
  const finalStats = resumed.end()
  check('续传后行数完整', finalStats.lines === lines, `${finalStats.lines}/${lines}`)
  check('续传后字节完整', finalStats.bytesCommitted === totalBytes, fmtBytes(finalStats.bytesCommitted))
  check(
    '全程无重复无丢失（内容逐字节一致）',
    received === content.toString('utf8'),
    `${received.length}/${totalBytes} 字符`
  )
}

async function scenarioTrickle() {
  console.log('\n[4] 慢速流按时间刷新（约 10 次/秒）')
  const chunk = 'y'.repeat(63) + '\n'
  let commits = 0
  const preview = new StreamPreview({
    commit() {
      commits += 1
    }
  })
  const start = performance.now()
  for (let i = 0; i < 30; i++) {
    preview.write(chunk.repeat(16)) // 1 KB per write
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const stats = preview.end()
  const elapsed = performance.now() - start
  console.log(`  ${elapsed.toFixed(0)} ms 内刷新 ${stats.flushes} 次`)
  check('按间隔合批而不是逐块刷', stats.flushes >= 3 && stats.flushes <= 15, `${stats.flushes} 次`)
  check('慢速流峰值缓冲远低于上限', stats.peakBufferBytes <= 2 * MIB, fmtBytes(stats.peakBufferBytes))
  check('行数完整', stats.lines === 30 * 16, `${stats.lines}/${30 * 16}`)
}

await scenarioSpeed()
scenarioMissingTrailingNewline()
await scenarioInterrupt()
await scenarioTrickle()

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项未通过`)
process.exit(failures === 0 ? 0 : 1)
