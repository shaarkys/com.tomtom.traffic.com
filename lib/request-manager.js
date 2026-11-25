'use strict';

const TrafficError = require('./errors');

const CAPS = {
  routing: 18000, incidents: 2000, geocoding: 2000, discover: 1000, maps: 1000, evrouting: 500,
};
const DAY = 86400000;

/** One paced queue owns all attempts, including retries and setup requests. */
class RequestManager {
  constructor({
    settings, timers = globalThis, now = Date.now, spacing = 1000,
  }) {
    this.settings = settings;
    this.timers = timers;
    this.now = now;
    this.spacing = spacing;
    this.queue = [];
    this.activeGroups = new Set();
    this.controllers = new Set();
    this.blocks = {};
    this.lastStart = 0;
    this.interactiveStreak = 0;
    const saved = settings.get('request_ledger');
    this.ledger = saved || { version: 1, days: {} };
    this.corrupt = !this.validLedger(this.ledger);
  }

  validLedger(value) {
    return value?.version === 1 && value.days && typeof value.days === 'object'
      && Object.entries(value.days).every(([date, products]) => /^\d{4}-\d{2}-\d{2}$/.test(date)
        && products && Object.values(products).every((n) => Number.isSafeInteger(n) && n >= 0));
  }

  activeDays(now = this.now()) {
    if (this.corrupt) throw new TrafficError('BUDGET_LEDGER_INVALID');
    return Object.fromEntries(Object.entries(this.ledger.days)
      .filter(([date]) => Date.parse(`${date}T00:00:00Z`) >= now - 32 * DAY));
  }

  getUsage() {
    const days = this.activeDays();
    const caps = this.settings.get('request_caps') || CAPS;
    const products = {};
    const total = { used: 0, remaining: 0 };
    for (const product of Object.keys(CAPS)) {
      const limit = caps[product] ?? CAPS[product];
      if (!Number.isSafeInteger(limit) || limit < 0) throw new TrafficError('INVALID_BUDGET');
      const used = Object.values(days).reduce((sum, counts) => sum + (counts[product] || 0), 0);
      const remaining = Math.max(0, limit - used);
      products[product] = { used, remaining, limit };
      total.used += used;
      total.remaining += remaining;
    }
    return { products, total };
  }

  reserve(product, background) {
    if (this.corrupt) throw new TrafficError('BUDGET_LEDGER_INVALID');
    const now = this.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const caps = this.settings.get('request_caps') || CAPS;
    const cap = caps[product] ?? CAPS[product];
    if (!Number.isSafeInteger(cap) || cap < 0) throw new TrafficError('INVALID_BUDGET');
    const next = { version: 1, days: JSON.parse(JSON.stringify(this.activeDays(now))) };
    // Include 32 UTC date buckets to conservatively cover a rolling 31-day window.
    const total = Object.values(next.days).reduce((sum, p) => sum + (p[product] || 0), 0);
    if (total >= Math.floor(cap * (background ? 0.9 : 1))) throw new TrafficError('QUOTA_LIMIT');
    next.days[day] ||= {};
    next.days[day][product] = (next.days[day][product] || 0) + 1;
    this.settings.set('request_ledger', next);
    this.ledger = next;
  }

  request(product, operation, { background = false, deadline = this.now() + (product === 'evrouting' ? 100000 : 30000) } = {}) {
    if (this.closed) return Promise.reject(new TrafficError('STOPPED'));
    if (this.queue.length >= 50) return Promise.reject(new TrafficError('BUSY'));
    return new Promise((resolve, reject) => {
      this.queue.push({
        product, operation, background, deadline, resolve, reject, attempt: 0,
      });
      this.pump();
    });
  }

  pump() {
    if (this.timer || this.closed || !this.queue.length) return;
    // A long EV request may overlap one existing-product request. All products
    // still use the same start-time spacing, reservation ledger and queue.
    const eligible = (job) => !this.activeGroups.has(job.product === 'evrouting' ? 'ev' : 'standard');
    let index = this.queue.findIndex((job) => eligible(job) && job.background === (this.interactiveStreak >= 3));
    if (index < 0) index = this.queue.findIndex(eligible);
    if (index < 0) return;
    const wait = Math.max(0, this.lastStart + this.spacing - this.now());
    if (wait) {
      this.timer = this.timers.setTimeout(() => {
        this.timer = null; this.pump();
      }, wait);
      return;
    }
    const job = this.queue.splice(index, 1)[0];
    this.interactiveStreak = job.background ? 0 : this.interactiveStreak + 1;
    const group = job.product === 'evrouting' ? 'ev' : 'standard';
    this.activeGroups.add(group);
    this.execute(job).finally(() => {
      this.activeGroups.delete(group); this.pump();
    }).catch((error) => job.reject(error));
    this.pump();
  }

  async execute(job) {
    const controller = new AbortController();
    let timer;
    try {
      if (this.now() >= job.deadline) throw new TrafficError('DEADLINE');
      const block = this.blocks[job.product];
      if (block?.until > this.now()) throw new TrafficError(block.code, 0, block.until);
      this.reserve(job.product, job.background);
      this.lastStart = this.now();
      this.controllers.add(controller);
      const timeout = job.product === 'evrouting' ? 45000 : 10000;
      timer = this.timers.setTimeout(() => controller.abort(), Math.min(timeout, job.deadline - this.now()));
      const result = await job.operation(controller.signal);
      delete this.blocks[job.product];
      job.resolve(result);
    } catch (error) {
      const safe = error instanceof TrafficError ? error : new TrafficError(controller.signal.aborted ? 'TIMEOUT' : 'NETWORK');
      if (safe.status === 401 || safe.status === 403) this.blocks[job.product] = { code: safe.code, until: Infinity };
      if (safe.status === 429) this.blocks[job.product] = { code: 'RATE_OR_QUOTA_LIMIT', until: safe.retryAt || this.now() + 3600000 };
      const transient = safe.status >= 500 || ['TIMEOUT', 'NETWORK'].includes(safe.code);
      if (job.product === 'evrouting' && transient && safe.retryAt > this.now()) {
        this.blocks[job.product] = { code: safe.code, until: safe.retryAt };
        job.reject(safe);
      } else if (transient && job.attempt === 0 && this.now() + 1000 < job.deadline && !this.closed) {
        job.attempt += 1;
        this.queue.push(job);
      } else {
        if (transient) this.blocks[job.product] = { code: safe.code, until: this.now() + 60000 };
        job.reject(safe);
      }
    } finally {
      if (timer) this.timers.clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  close() {
    this.closed = true;
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.controllers.forEach((controller) => controller.abort());
    this.queue.splice(0).forEach((job) => job.reject(new TrafficError('STOPPED')));
  }
}

module.exports = { RequestManager, CAPS };
