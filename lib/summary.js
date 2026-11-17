'use strict';

const TrafficError = require('./errors');

const LABELS = {
  en: {
    accident: 'accident',
    congestion: 'congestion',
    road_closure: 'road closure',
    lane_closure: 'lane closure',
    roadworks: 'roadworks',
    breakdown: 'breakdown',
    dangerous_conditions: 'dangerous conditions',
    flooding: 'flooding',
    weather: 'weather',
    unknown: 'incident',
  },
  cs: {
    accident: 'nehoda',
    congestion: 'kolona',
    road_closure: 'uzavírka',
    lane_closure: 'uzavřený pruh',
    roadworks: 'práce na silnici',
    breakdown: 'porucha vozidla',
    dangerous_conditions: 'nebezpečné podmínky',
    flooding: 'záplavy',
    weather: 'počasí',
    unknown: 'událost',
  },
};

function summary(snapshot, language = 'en', style = 'standard') {
  const cs = language === 'cs';
  const labels = LABELS[language] || LABELS.en;
  const fmt = (n) => (n === null ? '?' : new Intl.NumberFormat(cs ? 'cs-CZ' : 'en-GB', { maximumFractionDigits: 1 }).format(n / 60));
  const events = snapshot.incidents.slice(0, style === 'short' ? 1 : 4).map((i) => labels[i.category]).join(', ');
  let status = events || (cs ? 'bez hlášených událostí' : 'no reported incidents');
  if (!snapshot.incidentComplete) status = cs ? 'stav událostí neznámý' : 'incident status unknown';
  const distanceFormatter = new Intl.NumberFormat(cs ? 'cs-CZ' : 'en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const distance = snapshot.distanceMeters === null ? '?' : distanceFormatter.format(snapshot.distanceMeters / 1000);
  const text = `${snapshot.destination}: ${fmt(snapshot.travelSeconds)} min, +${fmt(snapshot.trafficDelaySeconds)} min, ${distance} km. ${status}.`;
  const detail = style === 'detailed' ? snapshot.incidents.map((i) => i.description).filter(Boolean).join('; ') : '';
  return Array.from(`${text} ${detail}`.trim()).slice(0, { short: 160, standard: 400, detailed: 1000 }[style] || 400).join('');
}

function routeTokens(snapshot, language, style, now = Date.now()) {
  if (!snapshot || [snapshot.travelSeconds, snapshot.trafficDelaySeconds, snapshot.distanceMeters].some((n) => n === null) || !snapshot.arrivalAt) throw new TrafficError('INCOMPLETE_ROUTE_RESULT');
  const alternatives = snapshot.alternatives || [];
  const fastest = alternatives.filter((a) => a.travel_time_minutes !== null).sort((a, b) => a.travel_time_minutes - b.travel_time_minutes)[0];
  return {
    origin: snapshot.origin,
    destination: snapshot.destination,
    resolved_origin: snapshot.origin,
    resolved_destination: snapshot.destination,
    travel_time_minutes: snapshot.travelSeconds / 60,
    traffic_delay_minutes: snapshot.trafficDelaySeconds / 60,
    distance_km: snapshot.distanceMeters / 1000,
    estimated_arrival: snapshot.arrivalAt,
    traffic_summary: summary(snapshot, language, style),
    is_cached: Boolean(snapshot.isCached),
    data_age_seconds: Math.max(0, (now - snapshot.observedAt) / 1000),
    data_status: snapshot.incidentComplete && !['partial', 'unavailable'].includes(snapshot.detailsStatus) ? 'fresh' : 'partial',
    alternatives_json: JSON.stringify({ version: 1, alternatives }),
    alternative_count: alternatives.length,
    has_alternatives: Boolean(fastest),
    fastest_alternative_minutes: fastest?.travel_time_minutes ?? 0,
    fastest_alternative_difference_minutes: fastest?.difference_minutes ?? 0,
  };
}

function incidentTokens(snapshot, language, now = Date.now()) {
  if (!snapshot?.incidentComplete || !Array.isArray(snapshot.incidents)) throw new TrafficError('INCOMPLETE_INCIDENT_RESULT');
  const all = snapshot.incidents;
  const unknownSeverity = all.filter((i) => i.severity === 'unknown').length;
  const unknownCategory = all.filter((i) => i.category === 'unknown').length;
  const partial = unknownSeverity > 0 || unknownCategory > 0 || all.some((i) => !i.id) || ['partial', 'unavailable', 'stale'].includes(snapshot.detailsStatus);
  const entries = all.slice(0, 20).map((i) => ({
    id: i.id, category: i.category, severity: i.severity, relevance: i.relevance, description: i.description,
  }));
  const result = {
    version: 1,
    total: all.length,
    returned: entries.length,
    truncated: all.length > entries.length,
    observedAt: new Date(snapshot.observedAt).toISOString(),
    incidents: entries,
    unknownSeverityCount: unknownSeverity,
    unknownCategoryCount: unknownCategory,
    detailsStatus: snapshot.detailsStatus,
    detailsObservedAt: snapshot.detailsObservedAt ? new Date(snapshot.detailsObservedAt).toISOString() : null,
  };
  while (Buffer.byteLength(JSON.stringify(result)) > 8192 && entries.length) {
    entries.pop(); result.returned = entries.length; result.truncated = true;
  }
  return {
    incident_count: all.length,
    severe_incident_count: all.filter((i) => i.severity === 'major').length,
    has_accident: all.some((i) => i.category === 'accident'),
    has_road_closure: all.some((i) => i.category === 'road_closure'),
    has_traffic_jam: all.some((i) => i.category === 'congestion'),
    incident_summary: all.map((i) => (LABELS[language] || LABELS.en)[i.category]).join(', '),
    incidents_json: JSON.stringify(result),
    incidents_truncated: result.truncated,
    data_age_seconds: Math.max(0, (now - snapshot.observedAt) / 1000),
    data_status: partial ? 'partial' : 'fresh',
    unknown_severity_count: unknownSeverity,
    unknown_category_count: unknownCategory,
    classification_complete: unknownSeverity === 0 && unknownCategory === 0,
    observed_at: new Date(snapshot.observedAt).toISOString(),
    details_status: snapshot.detailsStatus,
  };
}

module.exports = { summary, routeTokens, incidentTokens };
