/**
 * Retry gating for the provisioner.
 *
 * A single missing image used to produce a log line every five seconds and
 * hide everything else. The rule here: attempt with exponential backoff, log a
 * failure once when it appears, again only when the message changes or the
 * backoff level doubles, and stay quiet otherwise.
 */

export function backoffMs(failures, { base = 5000, max = 300000 } = {}) {
  if (!Number.isFinite(failures) || failures <= 0) return 0;
  return Math.min(base * 2 ** (failures - 1), max);
}

export class RetryGate {
  constructor(options = {}) {
    this.options = options;
    this.entries = new Map();
  }

  entry(key) {
    if (!this.entries.has(key)) {
      this.entries.set(key, {
        failures: 0,
        nextAttemptAt: 0,
        lastMessage: '',
        lastLoggedFailures: 0,
      });
    }
    return this.entries.get(key);
  }

  /** True when this key is allowed to be attempted now. */
  shouldAttempt(key, now = Date.now()) {
    return now >= this.entry(key).nextAttemptAt;
  }

  /**
   * Records a failure and decides whether it is worth a log line.
   * Returns { log, delayMs, failures, messageChanged }.
   */
  recordFailure(key, message, now = Date.now()) {
    const entry = this.entry(key);
    entry.failures += 1;
    const delayMs = backoffMs(entry.failures, this.options);
    entry.nextAttemptAt = now + delayMs;

    const messageChanged = message !== entry.lastMessage;
    const doubled = entry.failures >= entry.lastLoggedFailures * 2;
    const log = entry.failures === 1 || messageChanged || doubled;

    if (log) {
      entry.lastLoggedFailures = entry.failures;
      entry.lastMessage = message;
    }
    return { log, delayMs, failures: entry.failures, messageChanged };
  }

  recordSuccess(key) {
    const entry = this.entry(key);
    entry.failures = 0;
    entry.nextAttemptAt = 0;
    entry.lastLoggedFailures = 0;
    entry.lastMessage = '';
  }

  snapshot(key) {
    const entry = this.entry(key);
    return { failures: entry.failures, nextAttemptAt: entry.nextAttemptAt, lastMessage: entry.lastMessage };
  }
}
