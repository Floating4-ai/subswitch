/**
 * Zero-dependency admission control, stream/non-stream concurrency caps,
 * bounded FIFO wait queue with disconnect eviction, and graceful drain helper.
 */
export function createAdmissionController({
  maxGlobal = 0,
  maxStream = 0,
  maxNonStream = 0,
  maxPerChannel = 0,
  maxQueueDepth = 0,
  maxQueueWaitMs = 1000,
  retryAfterBaseSec = 1,
} = {}) {
  const gCap = Math.max(0, Math.floor(Number(maxGlobal) || 0));
  const sCap = Math.max(0, Math.floor(Number(maxStream) || 0));
  const nCap = Math.max(0, Math.floor(Number(maxNonStream) || 0));
  const cCap = Math.max(0, Math.floor(Number(maxPerChannel) || 0));
  const qCap = Math.max(0, Math.floor(Number(maxQueueDepth) || 0));
  const qWaitMs = Math.max(50, Math.floor(Number(maxQueueWaitMs) || 1000));
  const baseRetry = Math.max(1, Math.floor(Number(retryAfterBaseSec) || 1));

  let inFlightGlobal = 0;
  let inFlightStream = 0;
  let inFlightNonStream = 0;
  const inFlightByChannel = new Map();
  const waiters = [];
  const drainResolvers = [];
  let shedCount = 0;
  let shuttingDown = false;

  function computeRetryAfterSec() {
    // Delta-seconds + small positive jitter (0..+2s)
    return baseRetry + Math.floor(Math.random() * 3);
  }

  function notifyDrainIfIdle() {
    if (inFlightGlobal === 0 && drainResolvers.length > 0) {
      const list = drainResolvers.splice(0, drainResolvers.length);
      for (const resolve of list) resolve({ drained: true });
    }
  }

  function makeGlobalRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inFlightGlobal = Math.max(0, inFlightGlobal - 1);
      // Wake next live waiter if capacity opened up and not shutting down
      while (!shuttingDown && waiters.length > 0 && (gCap === 0 || inFlightGlobal < gCap)) {
        const next = waiters.shift();
        if (!next || next.done) continue;
        next.done = true;
        if (next.timer) clearTimeout(next.timer);
        if (next.cleanupClose) next.cleanupClose();
        inFlightGlobal += 1;
        next.resolve({ ok: true, queued: true, release: makeGlobalRelease() });
        return;
      }
      notifyDrainIfIdle();
    };
  }

  /**
   * Acquire a global slot BEFORE body parsing so overloaded traffic sheds fast.
   */
  async function acquireGlobal(req = null) {
    if (shuttingDown) {
      shedCount += 1;
      return { ok: false, status: 503, retryAfterSec: 5, reason: 'shutting_down' };
    }
    if (gCap === 0 || inFlightGlobal < gCap) {
      inFlightGlobal += 1;
      return { ok: true, queued: false, release: makeGlobalRelease() };
    }
    if (qCap > 0 && waiters.length < qCap) {
      return new Promise((resolve) => {
        const entry = { done: false, timer: null, cleanupClose: null, resolve };
        const rejectShed = (reason, status = 529) => {
          if (entry.done) return;
          entry.done = true;
          if (entry.timer) clearTimeout(entry.timer);
          if (entry.cleanupClose) entry.cleanupClose();
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          shedCount += 1;
          resolve({ ok: false, status, retryAfterSec: computeRetryAfterSec(), reason });
        };

        entry.timer = setTimeout(() => rejectShed('queue_timeout', 529), qWaitMs);

        if (req && typeof req.on === 'function') {
          const onClose = () => {
            if (!req.writableEnded && !entry.done) {
              rejectShed('client_disconnected', 499);
            }
          };
          req.on('close', onClose);
          entry.cleanupClose = () => {
            try { req.off?.('close', onClose) ?? req.removeListener?.('close', onClose); } catch {}
          };
        }

        waiters.push(entry);
      });
    }
    shedCount += 1;
    return { ok: false, status: 529, retryAfterSec: computeRetryAfterSec(), reason: 'global_cap' };
  }

  /**
   * Acquire stream vs. non-stream and per-channel slots AFTER body parsing.
   */
  function acquireDetail({ isStream = false, channelId = '' } = {}) {
    if (shuttingDown) {
      shedCount += 1;
      return { ok: false, status: 503, retryAfterSec: 5, reason: 'shutting_down' };
    }
    if (isStream && sCap > 0 && inFlightStream >= sCap) {
      shedCount += 1;
      return { ok: false, status: 529, retryAfterSec: computeRetryAfterSec(), reason: 'stream_cap' };
    }
    if (!isStream && nCap > 0 && inFlightNonStream >= nCap) {
      shedCount += 1;
      return { ok: false, status: 529, retryAfterSec: computeRetryAfterSec(), reason: 'non_stream_cap' };
    }
    const ch = String(channelId || '');
    const chCur = ch ? (inFlightByChannel.get(ch) || 0) : 0;
    if (ch && cCap > 0 && chCur >= cCap) {
      shedCount += 1;
      return { ok: false, status: 529, retryAfterSec: computeRetryAfterSec(), reason: 'channel_cap' };
    }

    if (isStream) inFlightStream += 1;
    else inFlightNonStream += 1;
    if (ch) inFlightByChannel.set(ch, chCur + 1);

    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        if (isStream) inFlightStream = Math.max(0, inFlightStream - 1);
        else inFlightNonStream = Math.max(0, inFlightNonStream - 1);
        if (ch) {
          const nextVal = Math.max(0, (inFlightByChannel.get(ch) || 1) - 1);
          if (nextVal === 0) inFlightByChannel.delete(ch);
          else inFlightByChannel.set(ch, nextVal);
        }
      },
    };
  }

  function beginShutdown() {
    shuttingDown = true;
    const pending = waiters.splice(0, waiters.length);
    for (const entry of pending) {
      if (entry.done) continue;
      entry.done = true;
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.cleanupClose) entry.cleanupClose();
      shedCount += 1;
      entry.resolve({ ok: false, status: 503, retryAfterSec: 5, reason: 'shutting_down' });
    }
  }

  function waitForDrain(timeoutMs = 10_000) {
    if (inFlightGlobal === 0) return Promise.resolve({ drained: true });
    return new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = drainResolvers.indexOf(done);
        if (idx !== -1) drainResolvers.splice(idx, 1);
        resolve(res);
      };
      const timer = setTimeout(() => done({ drained: false, remaining: inFlightGlobal }), Math.max(50, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
      drainResolvers.push(done);
    });
  }

  function getSnapshot() {
    return {
      inFlightGlobal,
      inFlightStream,
      inFlightNonStream,
      inFlightByChannel: Object.fromEntries(inFlightByChannel),
      queueDepth: waiters.length,
      shedCount,
      isShuttingDown: shuttingDown,
    };
  }

  function stats() {
    return {
      inFlight: {
        global: inFlightGlobal,
        stream: inFlightStream,
        nonStream: inFlightNonStream,
      },
      byChannel: Object.fromEntries(inFlightByChannel),
      queueDepth: waiters.length,
      shedCount,
      shuttingDown,
    };
  }

  return {
    acquireGlobal,
    acquireDetail,
    beginShutdown,
    waitForDrain,
    getSnapshot,
    stats,
    isShuttingDown: () => shuttingDown,
  };
}
