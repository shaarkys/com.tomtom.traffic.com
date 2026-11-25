'use strict';

// Translate at the Homey UI boundary. Transport, retries and Flow state keep the original code.
const messages = {
  EV_REGENERATION_CAPPED: 'evPair.cappedEnergy',
  EV_INCONSISTENT_ENERGY: 'evPair.unknownMinimum',
  EV_INCOMPLETE_ENERGY_TRACE: 'evPair.unknownMinimum',
  API_KEY_REQUIRED: 'widget.key',
  INVALID_API_KEY: 'widget.key',
  PRODUCT_ACCESS_DENIED: 'widget.key',
  QUOTA_LIMIT: 'widget.quota',
  RATE_OR_QUOTA_LIMIT: 'widget.quota',
  DEADLINE: 'errors.network',
  TIMEOUT: 'errors.network',
  NETWORK: 'errors.network',
  NO_ROUTE: 'pair.noRoute',
  DATA_NOT_FRESH: 'errors.fresh',
  INCOMPLETE_ROUTE_RESULT: 'device.partial',
  INCOMPLETE_INCIDENT_RESULT: 'widget.partialIncidents',
  INVALID_LOCATION: 'pair.invalid',
  INVALID_COORDINATES: 'pair.invalid',
  SAVED_LOCATION_MISSING: 'errors.location',
  AMBIGUOUS_LOCATION_USE_SAVED_OR_COORDINATES: 'errors.location',
  INVALID_INTERVAL: 'errors.interval',
  DETAILS_INTERVAL_TOO_SHORT: 'errors.detailsInterval',
  INVALID_SCHEDULE: 'errors.window',
  EMPTY_SCHEDULE: 'errors.window',
  SCHEDULE_EXCEEDS_BACKGROUND_BUDGET: 'errors.scheduleBudget',
  INVALID_COUNT: 'errors.count',
  BUDGET_LEDGER_INVALID: 'device.usageUnavailable',
  INVALID_BUDGET: 'settings.invalid',
};

class TrafficError extends Error {
  static forUser(homey, error) {
    if (!(error instanceof TrafficError)) return error;
    const key = messages[error.code];
    const message = key ? `${homey.__(key)} (${error.code})` : homey.__('pair.failed', { reason: error.code });
    const result = new TrafficError(error.code, error.status, error.retryAt);
    result.message = message;
    result.cause = error;
    return result;
  }

  constructor(code, status = 0, retryAt = 0) {
    super(code);
    this.name = 'TrafficError';
    this.code = code;
    this.status = status;
    this.retryAt = retryAt;
  }
}

module.exports = TrafficError;
