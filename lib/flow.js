'use strict';

const { routeTokens, incidentTokens } = require('./summary');
const TrafficError = require('./errors');

module.exports = function registerFlows(app) {
  const { flow } = app.homey;
  const listen = (card, listener) => card.registerRunListener(async (...args) => {
    try {
      return await listener(...args);
    } catch (error) {
      throw TrafficError.forUser(app.homey, error);
    }
  });
  const fresh = (device, service = 'routing') => {
    if (!device.fresh(service)) throw new TrafficError('DATA_NOT_FRESH');
    return device.snapshot;
  };
  flow.getDeviceTriggerCard('route_value_crossed').registerRunListener(async (args, state) => (
    args.metric === state.metric && args.direction === state.direction && Number(args.threshold) === Number(state.threshold)
  ));
  flow.getDeviceTriggerCard('route_incident_event').registerRunListener(async (args, state) => (
    args.event === state.incident_event && (args.category === 'all' || args.category === state.incident_type)
  ));
  flow.getDeviceTriggerCard('route_status_changed').registerRunListener(async (args, state) => {
    const recovered = ['stale', 'unavailable', 'quota_limited'].includes(state.previous_status) && ['fresh', 'partial'].includes(state.status);
    return args.service === state.service && (args.transition === 'any' || args.transition === state.status || (args.transition === 'recovered' && recovered));
  });
  listen(flow.getConditionCard('route_value_compare'), async ({
    device, metric, operator, minutes,
  }) => {
    const snapshot = fresh(device);
    const value = metric === 'delay' ? snapshot.trafficDelaySeconds : snapshot.travelSeconds;
    if (value === null || !Number.isFinite(minutes)) throw new TrafficError('INCOMPLETE_ROUTE_RESULT');
    return operator === 'greater' ? value / 60 > minutes : value / 60 < minutes;
  });
  listen(flow.getConditionCard('route_has_incident'), async ({
    device, category, minimum_severity: severity, minimum_count: count,
  }) => {
    const snapshot = fresh(device, 'incidents');
    if (!Number.isInteger(count) || count < 1) throw new TrafficError('INVALID_COUNT');
    const rank = { minor: 1, moderate: 2, major: 3 };
    if (snapshot.incidents.some((i) => i.category === 'unknown' || (severity !== 'any' && !rank[i.severity]))) throw new TrafficError('INCOMPLETE_INCIDENT_RESULT');
    return snapshot.incidents.filter((i) => (category === 'all' || i.category === category) && (severity === 'any' || rank[i.severity] >= rank[severity])).length >= count;
  });
  listen(flow.getConditionCard('route_data_fresh'), async ({ device, service, max_age_minutes: age }) => Number.isFinite(age) && age > 0 && device.fresh(service, age));
  listen(flow.getConditionCard('route_monitoring_enabled'), async ({ device }) => Boolean(device.getSetting('monitoring_enabled')));
  listen(flow.getActionCard('route_refresh'), async ({ device }) => {
    await device.refresh();
  });
  listen(flow.getActionCard('route_set_monitoring'), async ({ device, enabled }) => {
    app.checkSchedule(device, { ...device.getSettings(), monitoring_enabled: enabled === 'enabled' });
    await device.setSettings({ monitoring_enabled: enabled === 'enabled' });
    device.nextDue = Date.now() + 1000;
  });
  listen(flow.getActionCard('route_get_snapshot'), async ({ device, style }) => routeTokens({ ...fresh(device), isCached: true }, app.language(), style, { unit: device.distanceUnit() }));
  listen(flow.getActionCard('route_get_incidents'), async ({ device }) => incidentTokens(await device.getIncidentSnapshot(), app.language()));
  const calculate = async ({
    origin, destination, details, style, route_type: routeType, vehicle_engine: engine, alternative_routes: alternatives,
  }, saved) => {
    const options = {
      language: app.language(),
      details: details === 'enriched',
      deadline: Date.now() + 30000,
      preferences: { route_type: routeType, vehicle_engine: engine, alternative_routes: alternatives },
    };
    const from = await app.locations.resolve(saved ? `saved:${origin.id}` : origin, options);
    const to = await app.locations.resolve(saved ? `saved:${destination.id}` : destination, options);
    return routeTokens(await app.routes.calculate(from, to, [], options), app.language(), style, { unit: app.distanceUnit() });
  };
  listen(flow.getActionCard('calculate_route'), (args) => calculate(args, false));
  const saved = listen(flow.getActionCard('calculate_saved_route'), (args) => calculate(args, true));
  for (const name of ['origin', 'destination']) {
    saved.registerArgumentAutocompleteListener(name, async (query) => app.locations.saved()
      .filter((p) => p.label.toLowerCase().includes(query.toLowerCase())).map((p) => ({ id: p.id, name: p.label })));
  }
};
