/** Inherited byte-channel protocol shared by subprocess launchers and Node children. */

import { closeSync, createReadStream, createWriteStream } from 'node:fs'
import { Socket } from 'node:net'
import { Duplex } from 'node:stream'

/** Child descriptor reserved for the optional subprocess control channel. */
export const SUBPROCESS_CONTROL_FD = 7

/** Private launch marker consumed before a Node child executes application code. */
export const SUBPROCESS_CONTROL_ENV = 'DSH_SUBPROCESS_CONTROL' as const

/**
 * Consume the launch marker and open the inherited control pipe at fd 7.
 * The returned stream owns the descriptor. Call once before executing untrusted code;
 * messages remain untrusted even though the endpoint was inherited.
 * @returns a connected byte-mode duplex stream owned by the caller.
 * @throws when the marker is missing/invalid or the inherited descriptor cannot be opened.
 */
export function openInheritedControlChannel(): Duplex {
  const marker = process.env[SUBPROCESS_CONTROL_ENV]
  Reflect.deleteProperty(process.env, SUBPROCESS_CONTROL_ENV)
  if (marker !== 'pipe') throw new Error('subprocess control channel was not inherited')
  if (typeof process.versions.bun === 'string') return openBunInheritedControlChannel()
  return new Socket({ fd: SUBPROCESS_CONTROL_FD, readable: true, writable: true, allowHalfOpen: true })
}

/** Bun's `node:net.Socket({ fd })` does not read inherited socket FDs; use fs streams on the same duplex descriptor. */
function openBunInheritedControlChannel(): Duplex {
  const readable = createReadStream('', { fd: SUBPROCESS_CONTROL_FD, autoClose: false })
  const writable = createWriteStream('', { fd: SUBPROCESS_CONTROL_FD, autoClose: false })
  let fdClosed = false
  const closeFd = (): void => {
    if (fdClosed) return
    fdClosed = true
    try { closeSync(SUBPROCESS_CONTROL_FD) } catch (_alreadyClosed) { /* Another stream/runtime may have closed it. */ }
  }
  const channel = new Duplex({
    read: () => { readable.resume() },
    write: (chunk, encoding, callback) => { writable.write(chunk, encoding, callback) },
    final: (callback) => { writable.end(callback) },
    destroy: (error, callback) => {
      readable.destroy()
      writable.destroy()
      closeFd()
      callback(error)
    },
  })
  readable.on('data', (chunk: string | Buffer) => { if (!channel.push(chunk)) readable.pause() })
  readable.on('end', () => { channel.push(null) })
  readable.on('error', (error) => { channel.destroy(error) })
  writable.on('error', (error) => { channel.destroy(error) })
  return channel
}
