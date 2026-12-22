import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'

// Carrying a CONNECT tunnel's bytes for the relay (relay.ts).
//
// Until the far end answers, what the client sent is kept. A network that lets the connection open
// and then cuts it off unanswered (how a site blocked there looks: a TLS reset) is swapped for the
// next way out, and the kept bytes are sent there, so the client sees one connection. One that is
// only slow keeps going beside the next. Nothing was served yet, so a TLS hello is safe to send
// again.

/** At most this much of what a client sends before the far end answers is kept to send again. */
const MAX_HELD_BYTES = 256 * 1024
/** The first byte of a TLS handshake record. */
const TLS_HANDSHAKE = 0x16

/** An open connection, and what is left to try after it. */
interface Attempt {
  socket: Socket
  rest: unknown[]
}

/** The connection that answered first, its first bytes, and whether one before it was cut off. */
export interface Answer<T extends Attempt> {
  opened: T
  first: Buffer
  cutOff: boolean
}

/**
 * Sends what `client` sends to `opened` until a far end answers, and gives the first that does.
 * A connection cut off before answering (closed or failed before a byte) is dropped and `next`
 * opens the way after it. One that leaves a TLS hello unanswered for `giveUpMs` is not dropped:
 * the next way out is opened beside it and whichever answers first wins. A VPN that needs a while
 * to reach a new host would otherwise lose to a blocked network that resets at once.
 * Null when there is no answer to give: every end is closed then. The relay's server keeps
 * half-open sockets, so a client that stops sending before any answer counts as gone: neither TLS
 * nor Telegram does that while waiting for one. The client is left paused, for joinTunnel.
 */
export function firstAnswer<T extends Attempt>(
  client: Duplex,
  head: Buffer,
  opened: T,
  next: (after: T) => Promise<T>,
  giveUpMs: number
): Promise<Answer<T> | null> {
  return new Promise((resolve) => {
    let held: Buffer[] | null = head.length > 0 ? [head] : []
    let heldBytes = head.length
    let firstSentAt = head.length > 0 ? Date.now() : 0
    let cutOff = false
    let done = false
    /** Opening the next way out right now. */
    let opening = false
    /** `next` found nothing more to open. */
    let exhausted = false
    /** The latest way out: the ways after it are the ones left to try. */
    let newest = opened
    let newestAt = 0
    let timer: NodeJS.Timeout | undefined
    /** Connections waiting for their answer, and how to stop listening to each. */
    const live = new Map<T, () => void>()

    const finish = (answer: Answer<T> | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      client.off('data', onClientData)
      client.off('close', onGone)
      client.off('end', onGone)
      for (const [attempt, detach] of live) {
        detach()
        if (attempt !== answer?.opened) attempt.socket.destroy()
      }
      if (answer) client.pause()
      else client.destroy()
      resolve(answer)
    }
    const onGone = (): void => finish(null)
    const noneLeft = (): boolean => live.size === 0 && !opening

    // A TLS hello waiting on the newest connection: after `giveUpMs` the next way out joins in.
    // Plain bytes are never given up on: a protocol may wait for a while before answering.
    const schedule = (): void => {
      clearTimeout(timer)
      timer = undefined
      if (done || opening || exhausted || !held || held[0]?.[0] !== TLS_HANDSHAKE) return
      if (newest.rest.length === 0) return
      const waited = Date.now() - Math.max(newestAt, firstSentAt)
      timer = setTimeout(() => void openNext(), Math.max(0, giveUpMs - waited))
    }

    const onClientData = (chunk: Buffer): void => {
      if (held) {
        if (held.length === 0) firstSentAt = Date.now()
        held.push(chunk)
        heldBytes += chunk.length
        if (heldBytes > MAX_HELD_BYTES) held = null
      }
      for (const attempt of live.keys()) {
        if (!attempt.socket.destroyed) attempt.socket.write(chunk)
      }
      if (!timer) schedule()
    }

    const watch = (attempt: T): void => {
      const { socket } = attempt
      // Its failure shows as a close; unheard, the error would end the app.
      socket.on('error', () => {})
      socket.setNoDelay(true)
      // Paused until it is piped, so nothing after the first bytes is lost meanwhile.
      const onData = (chunk: Buffer): void => {
        socket.pause()
        finish({ opened: attempt, first: chunk, cutOff })
      }
      const onCut = (): void => {
        detach()
        live.delete(attempt)
        socket.destroy()
        cutOff = true
        if (attempt === newest) void openNext()
        else if (noneLeft()) finish(null)
      }
      const detach = (): void => {
        socket.off('data', onData)
        socket.off('end', onCut)
        socket.off('close', onCut)
        socket.off('error', onCut)
      }
      live.set(attempt, detach)
      newest = attempt
      newestAt = Date.now()
      socket.on('data', onData)
      socket.once('end', onCut)
      socket.once('close', onCut)
      socket.once('error', onCut)
      if (socket.destroyed) return onCut()
      for (const chunk of held ?? []) socket.write(chunk)
      schedule()
    }

    const openNext = async (): Promise<void> => {
      clearTimeout(timer)
      timer = undefined
      if (done || opening) return
      // Past the limit there is nothing whole to send again.
      if (exhausted || !held || newest.rest.length === 0) {
        exhausted = true
        if (noneLeft()) finish(null)
        return
      }
      opening = true
      let attempt: T
      try {
        attempt = await next(newest)
      } catch {
        opening = false
        exhausted = true
        if (noneLeft()) finish(null)
        return
      }
      opening = false
      if (done || !held) {
        attempt.socket.destroy()
        if (!done && noneLeft()) finish(null)
        return
      }
      watch(attempt)
    }

    if (client.destroyed) return finish(null)
    client.on('data', onClientData)
    client.once('close', onGone)
    client.once('end', onGone)
    watch(opened)
  })
}

/** Joins the two ends for the rest of the tunnel, `first` being what the far end sent already. */
export function joinTunnel(client: Duplex, upstream: Socket, first: Buffer): void {
  if (client.destroyed) {
    upstream.destroy()
    return
  }
  upstream.once('close', () => {
    // Ended cleanly: the client may still be reading the last bytes, so it closes after them.
    if (!upstream.readableEnded || client.writableFinished) client.destroy()
    else client.once('finish', () => client.destroy())
  })
  client.once('close', () => upstream.destroy())
  client.write(first)
  upstream.pipe(client)
  client.pipe(upstream)
}
