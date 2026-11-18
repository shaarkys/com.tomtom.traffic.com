'use strict';

const { catalog } = require('./language');
const TrafficError = require('./errors');

function coordinates(latitude, longitude, label) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new TrafficError('INVALID_COORDINATES');
  return { latitude, longitude, label: String(label || `${latitude},${longitude}`).slice(0, 200) };
}

function parseCoordinates(input) {
  const match = /^\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*$/.exec(input);
  if (match) return coordinates(Number(match[1]), Number(match[2]));
  if (/^\s*[+-]?[\d.]+\s*,/.test(input) || /^(NaN|Infinity)\s*,/i.test(input)) throw new TrafficError('INVALID_COORDINATES');
  return null;
}

class Locations {
  constructor(client, homey) {
    this.client = client; this.homey = homey;
  }

  home(language) {
    const latitude = this.homey.geolocation.getLatitude();
    const longitude = this.homey.geolocation.getLongitude();
    return coordinates(latitude, longitude, catalog(language).pair.home);
  }

  saved() {
    return this.homey.settings.get('saved_locations') || [];
  }

  async candidates(raw, options = {}) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 512) throw new TrafficError('INVALID_LOCATION');
    const input = raw.trim();
    if (input.toLowerCase() === 'home') return [this.home(options.language)];
    if (input.startsWith('saved:')) {
      const found = this.saved().find((p) => p.id === input.slice(6));
      if (!found) throw new TrafficError('SAVED_LOCATION_MISSING');
      return [coordinates(found.latitude, found.longitude, found.label)];
    }
    const pair = parseCoordinates(input);
    if (pair) return [pair];
    const sameText = (text) => text.normalize('NFKC').trim().toLocaleLowerCase();
    const confirmed = this.saved().filter((p) => sameText(p.label) === sameText(input));
    if (confirmed.length === 1) return [coordinates(confirmed[0].latitude, confirmed[0].longitude, confirmed[0].label)];
    const result = input.startsWith('poi:')
      ? await this.client.discover(input.slice(4), this.home(options.language), options)
      : await this.client.geocode(input, options);
    if (!Array.isArray(result.data.results)) throw new TrafficError('INVALID_LOCATION_RESPONSE');
    return result.data.results.filter((p) => p.position?.type === 'Point' && p.type !== 'discoverAction').slice(0, 10)
      .map((p) => ({
        ...coordinates(p.position.coordinates[1], p.position.coordinates[0], p.title), type: p.type, source: 'provider', exact: p.type === 'address' && sameText(p.title) === sameText(input),
      }));
  }

  async resolve(input, options) {
    const values = await this.candidates(input, options);
    // Full returned-address equality is intentionally stricter than fuzzy provider ranking.
    if (values.length !== 1 || (values[0].source === 'provider' && !values[0].exact)) throw new TrafficError('AMBIGUOUS_LOCATION_USE_SAVED_OR_COORDINATES');
    return values[0];
  }
}

module.exports = { Locations, coordinates, parseCoordinates };
