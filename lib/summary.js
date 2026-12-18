'use strict';

const TrafficError = require('./errors');
const { METERS_PER_MILE, metersToMiles } = require('./units');

const { catalog, tags, language: supportedLanguage } = require('./language');

function summary(snapshot, language = 'en', style = 'standard', unit = 'km') {
  const words = catalog(language).widget;
  const locale = tags[supportedLanguage(language)];
  const format = (value, divisor, unit, digits) => {
    const options = {
      style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: digits,
    };
    if (unit === 'kilometer' || unit === 'mile') options.minimumFractionDigits = digits;
    if (value === null) return '?';
    return new Intl.NumberFormat(locale, options).format(value / divisor);
  };
  const events = snapshot.incidents.slice(0, style === 'short' ? 1 : 4).map((i) => words.categories[i.category] || words.categories.unknown);
  let status = events.length ? events.join(', ') : words.noIncidents;
  if (!snapshot.incidentComplete) status = words.unknownIncidents;
  const travel = format(snapshot.travelSeconds, 60, 'minute', 1);
  const delay = format(snapshot.trafficDelaySeconds, 60, 'minute', 1);
  const distance = unit === 'mi'
    ? format(snapshot.distanceMeters, METERS_PER_MILE, 'mile', 2)
    : format(snapshot.distanceMeters, 1000, 'kilometer', 2);
  const text = `${snapshot.destination}: ${travel}, +${delay}, ${distance}. ${status}.`;
  const detail = style === 'detailed' ? snapshot.incidents.map((i) => i.description).filter(Boolean).join('; ') : '';
  return Array.from(`${text} ${detail}`.trim()).slice(0, { short: 160, standard: 400, detailed: 1000 }[style] || 400).join('');
}

// Both distance tokens are always present; the unit only affects the summary text.
function routeTokens(snapshot, language, style, { unit = 'km', now = Date.now() } = {}) {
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
    distance_mi: metersToMiles(snapshot.distanceMeters),
    estimated_arrival: snapshot.arrivalAt,
    traffic_summary: summary(snapshot, language, style, unit),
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
  const { categories } = catalog(language).widget;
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
    incident_summary: all.map((i) => categories[i.category] || categories.unknown).join(', '),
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
