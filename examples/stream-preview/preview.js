;(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.StreamPreview = factory()
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict'

  const hasBuffer = typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function'
  const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null
  const utf8Length = hasBuffer ? (text) => Buffer.byteLength(text, 'utf8') : (text) => textEncoder.encode(text).length
  const defaultNow =
    typeof performance === 'object' && performance !== null && typeof performance.now === 'function'
      ? () => performance.now()
      : () => Date.now()

  const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024
  const DEFAULT_MAX_FLUSH_INTERVAL = 100

  class StreamPreview {
    constructor(options = {}) {
      this.maxBufferBytes = options.maxBufferBytes > 0 ? options.maxBufferBytes : DEFAULT_MAX_BUFFER_BYTES
      this.maxFlushInterval = options.maxFlushInterval > 0 ? options.maxFlushInterval : DEFAULT_MAX_FLUSH_INTERVAL
      this.commit = typeof options.commit === 'function' ? options.commit : () => {}
      this.onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
      this.onInterrupted = typeof options.onInterrupted === 'function' ? options.onInterrupted : null
      this.now = typeof options.now === 'function' ? options.now : defaultNow

      const initialBytes = options.initialBytes > 0 ? options.initialBytes : 0
      this.bytesReceived = initialBytes
      this.bytesCommitted = initialBytes
      this.lines = options.initialLines > 0 ? options.initialLines : 0
      this.flushes = 0
      this.peakBufferBytes = 0

      this._decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null
      this._parts = []
      this._partsBytes = 0
      this._carry = ''
      this._carryBytes = 0
      this._linesPending = 0
      this._ended = false
      this._timer = null
      this._startedAt = this.now()
      this._lastFlushAt = this._startedAt
    }

    get closed() {
      return this._ended
    }

    get pendingBytes() {
      return this.bytesReceived - this.bytesCommitted
    }

    write(chunk) {
      if (this._ended) throw new Error('StreamPreview is closed')
      if (chunk === null || chunk === undefined) return
      let text
      if (typeof chunk === 'string') {
        text = chunk
      } else if (chunk instanceof ArrayBuffer) {
        text = this._decoder.decode(new Uint8Array(chunk), { stream: true })
      } else if (ArrayBuffer.isView(chunk)) {
        text = this._decoder.decode(chunk, { stream: true })
      } else {
        text = String(chunk)
      }
      if (text.length === 0) return
      // A UTF-16 code unit never encodes to more than 3 UTF-8 bytes, so slicing
      // at maxBufferBytes / 3 chars guarantees every piece stays under the cap.
      const maxChars = Math.max(1, Math.floor(this.maxBufferBytes / 3))
      if (text.length <= maxChars) {
        this._absorbText(text)
        return
      }
      for (let offset = 0; offset < text.length; offset += maxChars) {
        this._absorbText(text.slice(offset, offset + maxChars))
      }
    }

    end() {
      if (this._ended) return this.stats()
      if (this._decoder) {
        const rest = this._decoder.decode()
        if (rest.length > 0) this._absorbText(rest)
      }
      // The final line counts even when the stream does not end with a newline.
      if (this._carry.length > 0) this._linesPending += 1
      this._ended = true
      this._clearTimer()
      this._flush('end')
      return this.stats()
    }

    interrupt(reason) {
      if (this._ended) return this.stats()
      this._ended = true
      this._clearTimer()
      const snapshot = this.stats()
      snapshot.interrupted = true
      snapshot.reason = reason
      if (this.onInterrupted) this.onInterrupted(snapshot)
      return snapshot
    }

    stats() {
      return {
        bytesReceived: this.bytesReceived,
        bytesCommitted: this.bytesCommitted,
        pendingBytes: this.pendingBytes,
        lines: this.lines,
        flushes: this.flushes,
        peakBufferBytes: this.peakBufferBytes,
        elapsedMs: this.now() - this._startedAt
      }
    }

    _absorbText(text) {
      const textBytes = utf8Length(text)
      this.bytesReceived += textBytes

      // Pre-flush so pending bytes can never exceed the cap after this piece.
      if (this.pendingBytes > 0 && this.pendingBytes + textBytes > this.maxBufferBytes) {
        this._flush('size')
      }
      const now = this.now()
      if (this.pendingBytes > 0 && now - this._lastFlushAt >= this.maxFlushInterval) {
        this._flush('interval')
      }

      let lastNewline = -1
      let lines = 0
      let scan = -1
      while ((scan = text.indexOf('\n', scan + 1)) !== -1) {
        lines += 1
        lastNewline = scan
      }

      if (lines === 0) {
        this._carry += text
        this._carryBytes += textBytes
      } else {
        const tail = text.slice(lastNewline + 1)
        const tailBytes = utf8Length(tail)
        if (this._carry.length > 0) {
          this._parts.push(this._carry)
          this._partsBytes += this._carryBytes
          this._carry = ''
          this._carryBytes = 0
        }
        this._parts.push(text.slice(0, lastNewline + 1))
        this._partsBytes += textBytes - tailBytes
        this._linesPending += lines
        if (tail.length > 0) {
          this._carry = tail
          this._carryBytes = tailBytes
        }
      }

      const pending = this._partsBytes + this._carryBytes
      if (pending > this.peakBufferBytes) this.peakBufferBytes = pending
      this._armTimer()
    }

    _flush(reason) {
      this._clearTimer()
      if (this._parts.length === 0 && this._carry.length === 0) {
        this._lastFlushAt = this.now()
        return
      }
      if (this._carry.length > 0) {
        this._parts.push(this._carry)
        this._partsBytes += this._carryBytes
        this._carry = ''
        this._carryBytes = 0
      }
      const text = this._parts.length === 1 ? this._parts[0] : this._parts.join('')
      const bytes = this._partsBytes
      const lines = this._linesPending
      this._parts = []
      this._partsBytes = 0
      this._linesPending = 0
      this.bytesCommitted += bytes
      this.lines += lines
      this.flushes += 1
      this._lastFlushAt = this.now()
      this.commit(text, {
        bytes,
        lines,
        flushes: this.flushes,
        reason,
        endsMidLine: text.charCodeAt(text.length - 1) !== 10
      })
      if (this.onProgress) this.onProgress(this.stats())
    }

    _armTimer() {
      if (this._timer !== null || this._ended || this.pendingBytes === 0) return
      const timer = setTimeout(() => {
        this._timer = null
        if (!this._ended && this.pendingBytes > 0) this._flush('interval')
      }, this.maxFlushInterval)
      if (typeof timer.unref === 'function') timer.unref()
      this._timer = timer
    }

    _clearTimer() {
      if (this._timer !== null) {
        clearTimeout(this._timer)
        this._timer = null
      }
    }
  }

  StreamPreview.DEFAULT_MAX_BUFFER_BYTES = DEFAULT_MAX_BUFFER_BYTES
  StreamPreview.DEFAULT_MAX_FLUSH_INTERVAL = DEFAULT_MAX_FLUSH_INTERVAL

  return StreamPreview
})
