'use strict';

const Homey = require('homey');
const { randomUUID } = require('node:crypto');
const { coordinates } = require('../../lib/locations');
const { routeTokens } = require('../../lib/summary');
const { catalog } = require('../../lib/language');
const TrafficError = require('../../lib/errors');

module.exports = class RouteDriver extends Homey.Driver {
  async onPair(session) {
    this.configure(session);
  }

  async onRepair(session, device) {
    this.configure(session, device);
  }

  configure(session, device) {
    const candidates = new Map();
    let tested;
    session.setHandler('language', async () => this.homey.app.language());
    session.setHandler('screen_language', async () => {
      const preference = this.homey.settings.get('summary_language');
      if (!['cs', 'en'].includes(preference)) return null;
      const {
        locale, pair, widget, errors,
      } = catalog(preference);
      return {
        locale, pair, quota: widget.quota, key: widget.key, network: errors.network,
      };
    });
    session.setHandler('search', async ({ endpoint, input }) => {
      if (!['origin', 'destination'].includes(endpoint)) throw new TrafficError('INVALID_ENDPOINT');
      const values = await this.homey.app.locations.candidates(input, { language: this.homey.app.language() });
      candidates.set(endpoint, values);
      tested = null;
      return values;
    });
    session.setHandler('test', async ({ origin, destination }) => {
      const from = candidates.get('origin')?.[origin];
      const to = candidates.get('destination')?.[destination];
      if (!from || !to) throw new TrafficError('CONFIRM_LOCATIONS');
      const result = await this.homey.app.routes.calculate(from, to, [], { language: this.homey.app.language() });
      const unit = device ? device.distanceUnit() : this.homey.app.distanceUnit();
      const tokens = routeTokens(result, this.homey.app.language(), 'standard', { unit });
      tested = { origin: coordinates(from.latitude, from.longitude, from.label), destination: coordinates(to.latitude, to.longitude, to.label) };
      return tokens;
    });
    session.setHandler('save', async ({ name, saveLocations }) => {
      if (!tested || typeof name !== 'string' || !name.trim()) throw new TrafficError('TEST_ROUTE_FIRST');
      if (saveLocations) {
        const saved = this.homey.app.locations.saved();
        for (const location of Object.values(tested)) {
          if (!saved.some((p) => p.latitude === location.latitude && p.longitude === location.longitude)) saved.push({ id: randomUUID(), ...location });
        }
        if (saved.length > 100) throw new TrafficError('SAVED_LOCATION_LIMIT');
        this.homey.settings.set('saved_locations', saved);
      }
      if (device) {
        await device.replaceRoute(tested); return { repaired: true };
      }
      return { name: name.trim().slice(0, 80), data: { id: randomUUID() }, store: { route_config: { version: 1, ...tested } } };
    });
  }
};
