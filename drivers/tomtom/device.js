'use strict';

const Homey = require('homey');
const { CAPS } = require('../../lib/request-manager');
const TrafficError = require('../../lib/errors');

module.exports = class TomTomDevice extends Homey.Device {
  async onInit() {
    this.stopped = false;
    for (const id of ['measure_api_calls.maps', 'measure_api_remaining.maps']) {
      if (!this.hasCapability(id)) {
        this.log('Adding map usage capability', id);
        await this.addCapability(id);
        await this.setCapabilityOptions(id, { title: { en: id.startsWith('measure_api_calls') ? 'Map calls' : 'Maps remaining' } });
      }
    }
    this.registerCapabilityListener('button.refresh', () => this.refresh());
    this.homey.app.usageDevices.add(this);
    // Invalid accounting is shown as unknown, never as unused quota.
    await this.refresh().catch((error) => this.error('API usage unavailable', error.code || 'UPDATE_FAILED'));
  }

  refresh() {
    if (this.stopped) return Promise.reject(new TrafficError('STOPPED'));
    if (this.pending) return this.pending;
    const job = this.updateUsage();
    this.pending = job;
    job.finally(() => {
      if (this.pending === job) this.pending = null;
    }).catch(() => {});
    return job;
  }

  async write(id, value) {
    if (!this.stopped && this.getCapabilityValue(id) !== value) await this.setCapabilityValue(id, value);
  }

  async updateUsage() {
    let usage;
    try {
      usage = this.homey.app.requests.getUsage();
    } catch (error) {
      for (const product of ['total', ...Object.keys(CAPS)]) {
        await this.write(`measure_api_calls.${product}`, null);
        await this.write(`measure_api_remaining.${product}`, null);
      }
      await this.write('api_usage_scope', 'Local usage unavailable; check request budgets and ledger.');
      if (!this.stopped) await this.setWarning(error.code || 'Usage unavailable');
      throw error;
    }
    for (const [product, counts] of Object.entries({ total: usage.total, ...usage.products })) {
      await this.write(`measure_api_calls.${product}`, counts.used);
      await this.write(`measure_api_remaining.${product}`, counts.remaining);
    }
    await this.write('api_usage_scope', 'This app only; rolling 31-day budget with UTC-day safety margin. Remaining = local budget, not TomTom account balance.');
    if (!this.stopped) await this.unsetWarning();
  }

  async onUninit() {
    this.stopped = true;
    this.homey.app.usageDevices.delete(this);
    if (this.pending) await this.pending.catch(() => {});
  }

  async onDeleted() {
    await this.onUninit();
  }
};
