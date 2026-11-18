'use strict';

const Homey = require('homey');
const { CAPS } = require('../../lib/request-manager');
const { capabilitiesOptions } = require('../../app.json').drivers.find((driver) => driver.id === 'tomtom');
const TrafficError = require('../../lib/errors');

module.exports = class TomTomDevice extends Homey.Device {
  async onInit() {
    this.stopped = false;
    let titlesApplied = true;
    const titlesUpdated = this.getStoreValue('localized_map_counter_titles') === true;
    for (const id of ['measure_api_calls.maps', 'measure_api_remaining.maps']) {
      const missing = !this.hasCapability(id);
      if (missing) {
        this.log('Adding map usage capability', id);
        await this.addCapability(id);
      }
      if (missing || !titlesUpdated) {
        try {
          await this.setCapabilityOptions(id, capabilitiesOptions[id]);
        } catch (error) {
          titlesApplied = false;
          this.error('Could not localize map counter', id, error.message);
        }
      }
    }
    if (!titlesUpdated && titlesApplied) {
      try {
        await this.setStoreValue('localized_map_counter_titles', true);
        this.log('Localized map counter titles');
      } catch (error) {
        this.error('Could not save map counter title migration', error.message);
      }
    }
    this.registerCapabilityListener('button.refresh', async () => {
      try {
        await this.refresh();
      } catch (error) {
        throw TrafficError.forUser(this.homey, error);
      }
    });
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
      await this.write('api_usage_scope', this.homey.__('device.usageUnavailable'));
      if (!this.stopped) await this.setWarning(error instanceof TrafficError ? TrafficError.forUser(this.homey, error).message : this.homey.__('device.usageUnavailable'));
      throw error;
    }
    for (const [product, counts] of Object.entries({ total: usage.total, ...usage.products })) {
      await this.write(`measure_api_calls.${product}`, counts.used);
      await this.write(`measure_api_remaining.${product}`, counts.remaining);
    }
    await this.write('api_usage_scope', this.homey.__('device.scope'));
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
