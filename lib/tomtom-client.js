'use strict';

const TrafficError = require('./errors');
const preferences = require('./preferences');
const { language, tags } = require('./language');

class TomTomClient {
  constructor(manager, getKey, transport = globalThis.fetch, diagnostic = () => {}) {
    this.manager = manager;
    this.getKey = getKey;
    this.transport = transport;
    this.diagnostic = diagnostic;
  }

  async call(product, path, version, attributes, body, options = {}) {
    const key = this.getKey();
    if (typeof key !== 'string' || !key.trim()) throw new TrafficError('API_KEY_REQUIRED');
    return this.manager.request(product, async (signal) => {
      const started = Date.now();
      const response = await this.transport(`https://api.tomtom.com${path}`, {
        method: body ? 'POST' : 'GET',
        signal,
        redirect: 'error',
        headers: {
          'TomTom-Api-Key': key.trim(),
          'TomTom-Api-Version': version,
          Attributes: attributes,
          'Content-Type': 'application/json',
          'Accept-Language': tags[language(options.language)],
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      this.diagnostic('http', { product, status: response.status, durationMs: Date.now() - started });
      if (!response.ok) {
        await response.body?.cancel();
        const retry = response.headers.get('retry-after');
        let retryAt = 0;
        if (retry) retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        const code = { 401: 'INVALID_API_KEY', 403: 'PRODUCT_ACCESS_DENIED', 429: 'RATE_OR_QUOTA_LIMIT' }[response.status] || `HTTP_${response.status}`;
        throw new TrafficError(code, response.status, Number.isFinite(retryAt) ? retryAt : 0);
      }
      const reader = response.body.getReader();
      let length = 0;
      const chunks = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 2 * 1024 * 1024) throw new TrafficError('RESPONSE_TOO_LARGE');
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      let data;
      try {
        data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new TrafficError('INVALID_JSON');
      }
      const directive = response.headers.get('cache-control') || '';
      const age = /(?:^|,)\s*max-age=(\d+)/i.exec(directive);
      const cacheSeconds = /no-cache|no-store/i.test(directive) || !age ? 0 : Math.min(60, Number(age[1]));
      return { data, cacheSeconds };
    }, options);
  }

  route(origin, destination, avoids = [], options = {}) {
    const selected = preferences(options.preferences);
    return this.call('routing', '/maps/orbis/routing/routes/calculate', '3', 'routes(summary,legs.path,sections.traffic)', {
      routePlanningLocations: {
        origin: { type: 'Point', coordinates: [origin.longitude, origin.latitude] },
        destination: { type: 'Point', coordinates: [destination.longitude, destination.latitude] },
      },
      ...selected,
      traffic: 'live',
      travelMode: 'car',
      departureDateTime: 'now',
      ...(avoids.length ? { avoids } : {}),
    }, options);
  }

  async mapRequest(path, parameters, options) {
    const key = this.getKey();
    if (typeof key !== 'string' || !key.trim()) throw new TrafficError('API_KEY_REQUIRED');
    return this.manager.request('maps', async (signal) => {
      // This legacy Map Display endpoint requires a query key. Never expose its URL.
      const query = new URLSearchParams({ ...parameters, key: key.trim() });
      const response = await this.transport(`https://api.tomtom.com${path}?${query}`, { signal, redirect: 'error' });
      this.diagnostic('http', { product: 'maps', status: response.status });
      if (!response.ok) {
        await response.body?.cancel();
        const retry = response.headers.get('retry-after');
        const retryAt = /^\d+$/.test(retry || '') ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        const code = { 401: 'INVALID_API_KEY', 403: 'PRODUCT_ACCESS_DENIED', 429: 'RATE_OR_QUOTA_LIMIT' }[response.status] || `HTTP_${response.status}`;
        throw new TrafficError(code, response.status, Number.isFinite(retryAt) ? retryAt : 0);
      }
      if (!response.body) throw new TrafficError('EMPTY_MAP_RESPONSE');
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 2 * 1024 * 1024) throw new TrafficError('MAP_RESPONSE_TOO_LARGE');
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return { bytes: Buffer.concat(chunks), type: response.headers.get('content-type') || '', cache: response.headers.get('cache-control') || '' };
    }, options);
  }

  async staticMap(view, options = {}) {
    const response = await this.mapRequest('/map/1/staticimage', {
      center: view.center.join(','),
      zoom: String(view.zoom),
      width: String(view.width),
      height: String(view.height),
      format: 'png',
      layer: 'basic',
      style: 'main',
      view: 'Unified',
      language: tags[language(options.language)],
    }, options);
    if (!/^image\/png(?:;|$)/i.test(response.type)) throw new TrafficError('INVALID_MAP_IMAGE');
    return response;
  }

  async mapCopyright(options = {}) {
    if (this.copyright?.until > Date.now()) return this.copyright.caption;
    if (this.copyrightPending) return this.copyrightPending;
    const job = (async () => {
      const response = await this.mapRequest('/map/2/copyrights/caption.json', {}, options);
      let data;
      try {
        data = JSON.parse(response.bytes.toString('utf8'));
      } catch {
        throw new TrafficError('INVALID_MAP_COPYRIGHT');
      }
      if (typeof data.copyrightsCaption !== 'string' || !data.copyrightsCaption.trim() || data.copyrightsCaption.length > 100) throw new TrafficError('INVALID_MAP_COPYRIGHT');
      const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(response.cache);
      const seconds = /no-cache|no-store/i.test(response.cache) || !maxAge ? 0 : Math.min(86400, Number(maxAge[1]));
      this.copyright = { caption: data.copyrightsCaption, until: Date.now() + seconds * 1000 };
      return data.copyrightsCaption;
    })();
    this.copyrightPending = job;
    try {
      return await job;
    } finally {
      if (this.copyrightPending === job) this.copyrightPending = null;
    }
  }

  geocode(query, options) {
    return this.call('geocoding', `/maps/orbis/places/geocode?query=${encodeURIComponent(query)}`, '2', 'results', null, options);
  }

  discover(query, origin, options) {
    return this.call('discover', '/maps/orbis/places/discover', '3', 'results', {
      query, origin: { type: 'point', coordinates: [origin.longitude, origin.latitude] },
    }, options);
  }

  incidents(ids, options) {
    return this.call('incidents', '/maps/orbis/traffic/incidents/details?timeValidity=present', '2', 'incidents', { ids: ids.slice(0, 100) }, options);
  }

  incidentsInBounds(bounds, options) {
    return this.call('incidents', `/maps/orbis/traffic/incidents/details?bbox=${bounds.join(',')}&timeValidity=present`, '2', 'incidents', null, options);
  }
}

module.exports = TomTomClient;
