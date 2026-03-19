import { deserialize, serialize } from 'node:v8'

if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = (value) => deserialize(serialize(value))
}

if (typeof AbortSignal !== 'undefined' && !AbortSignal.prototype.throwIfAborted) {
  AbortSignal.prototype.throwIfAborted = function throwIfAborted() {
    if (this.aborted) {
      throw this.reason instanceof Error ? this.reason : new Error(this.reason ?? 'This operation was aborted')
    }
  }
}

await import('../node_modules/eslint/bin/eslint.js')
