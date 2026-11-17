'use strict';

const TrafficError = require('./errors');

module.exports = function preferences(value = {}) {
  const routeType = value.route_type || 'fast';
  const engine = value.vehicle_engine || 'combustion';
  const alternatives = value.alternative_routes ?? 0;
  if (!['fast', 'short', 'efficient'].includes(routeType)) throw new TrafficError('INVALID_ROUTE_PROFILE');
  if (!['combustion', 'electric'].includes(engine)) throw new TrafficError('INVALID_VEHICLE_ENGINE');
  if (!Number.isInteger(alternatives) || alternatives < 0 || alternatives > 5) throw new TrafficError('INVALID_ALTERNATIVE_COUNT');
  return { routeType, vehicleEngineType: engine, maxPathAlternativeRoutes: alternatives };
};
