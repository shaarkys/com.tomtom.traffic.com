'use strict';

const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { plan, render, placeholder } = require('./map-renderer');
const { catalog } = require('./language');
const TrafficError = require('./errors');

class RouteImage {
  constructor(device, canRead = () => true) {
    this.device = device;
    this.canRead = canRead;
    this.epoch = 0;
    this.buffer = null;
    this.message = 'WAITING FOR ROUTE';
    this.revision = null;
    this.retryAt = 0;
  }

  init() {
    if (!this.closed && !this.image && !this.registering) {
      this.registering = this.register().finally(() => {
        this.registering = null;
      });
    }
    return this.registering || Promise.resolve();
  }

  async register() {
    const image = await this.device.homey.images.createImage();
    if (this.closed) {
      await image.unregister(); return;
    }
    this.image = image;
    image.setStream(async (stream) => {
      // Homey image reads never fetch maps or routes; no API URL/key leaves the app.
      const frame = this.buffer && this.canRead(this.revision);
      const bytes = frame ? this.buffer : placeholder(this.buffer ? 'WAITING FOR ROUTE' : this.message, this.device.homey.app.language());
      await pipeline(Readable.from(bytes), stream);
    });
    try {
      await this.device.setCameraImage('route_map', catalog(this.device.homey.app.language()).widget.map, image);
    } catch (error) {
      this.image = null;
      await image.unregister();
      throw error;
    }
  }

  update(snapshot, background = false) {
    if (this.closed) return Promise.resolve();
    const revision = snapshot.mapRevision ?? snapshot.geometryRevision;
    if (!this.pending && this.revision === revision && this.buffer) return Promise.resolve();
    this.wanted = { revision, snapshot, background };
    if (this.pending) return this.pending;
    if (Date.now() < this.retryAt) return Promise.resolve();
    const { epoch } = this;
    const job = this.run();
    this.pending = job;
    job.finally(() => {
      if (this.pending === job) this.pending = null;
      // A configuration edit may have queued a fresh route while the old request
      // was being discarded. Start only the latest observation after it finishes.
      if (!this.closed && epoch !== this.epoch && this.wanted) {
        const latest = this.wanted;
        this.update(latest.snapshot, latest.background)
          .catch(() => this.device.error('Route map update failed'));
      }
    }).catch(() => {});
    return job;
  }

  async run() {
    const { epoch } = this;
    while (this.wanted && !this.closed && epoch === this.epoch) {
      const needsBase = !this.base || this.base.geometryRevision !== this.wanted.snapshot.geometryRevision;
      if (needsBase) {
        this.buffer = null;
        this.message = 'UPDATING ROUTE MAP';
      }
      try {
        await this.init();
        if (this.closed || epoch !== this.epoch) return;
        if (needsBase) await this.image.update();
        if (this.closed || epoch !== this.epoch) return;
        const target = this.wanted;
        const { geometryRevision } = target.snapshot;
        if (!this.base || this.base.geometryRevision !== geometryRevision) {
          this.base = null;
          const view = plan(target.snapshot.geometry);
          const { client } = this.device.homey.app;
          const options = { background: target.background, language: this.device.homey.app.language(), deadline: Date.now() + 30000 };
          const caption = await client.mapCopyright(options);
          if (this.closed || epoch !== this.epoch) return;
          const response = await client.staticMap(view, options);
          if (this.closed || epoch !== this.epoch) return;
          if (this.wanted.snapshot.geometryRevision !== geometryRevision) continue;
          if (/no-store|no-cache/i.test(response.cache)) throw new TrafficError('MAP_CACHE_DISALLOWED');
          this.base = {
            geometryRevision, view, bytes: response.bytes, caption,
          };
        }
        // Traffic may have changed while fetching the basemap. Paint the latest observation.
        const latest = this.wanted;
        const { bytes, view, caption } = this.base;
        this.buffer = render(bytes, view, caption, latest.snapshot.mapSections, latest.snapshot.chargingLegs);
        this.revision = latest.revision;
        await this.image.update();
        if (this.closed || epoch !== this.epoch) return;
        if (this.wanted.revision === latest.revision) {
          this.wanted = null;
          this.retryAt = 0;
          this.device.log('Route map updated');
        }
      } catch (error) {
        if (!this.closed && epoch === this.epoch) {
          this.base = null;
          this.buffer = null;
          this.message = 'ROUTE MAP UNAVAILABLE';
          this.retryAt = Date.now() + 15 * 60000;
          // Never log transport errors or URLs: legacy map URLs contain the key.
          this.device.error('Route map failed', error.code || 'MAP_FAILED');
          await this.image?.update().catch(() => {});
        }
        return;
      }
    }
  }

  async reset(message = 'WAITING FOR ROUTE') {
    this.epoch += 1;
    this.wanted = null;
    this.base = null;
    this.buffer = null;
    this.revision = null;
    this.retryAt = 0;
    this.message = message;
    await this.image?.update();
  }

  async close() {
    this.closed = true;
    this.epoch += 1;
    this.wanted = null;
    this.base = null;
    this.buffer = null;
    if (this.pending) await this.pending.catch(() => {});
    if (this.registering) await this.registering.catch(() => {});
    const { image } = this;
    this.image = null;
    await image?.unregister();
  }
}

module.exports = RouteImage;
