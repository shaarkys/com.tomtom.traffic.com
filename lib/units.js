'use strict';

const METERS_PER_MILE = 1609.344;
const UNITS = ['km', 'mi'];
const APP_CHOICES = ['auto', ...UNITS];
const DEVICE_CHOICES = ['inherit', ...UNITS];

// Road distances are signposted in miles in these places. Homey's metric/imperial
// preference also drives temperature, so many UK users keep it on metric.
const MILE_ZONES = new Set([
  // United States, including legacy aliases that Homey may still report.
  'America/New_York', 'America/Detroit', 'America/Chicago', 'America/Menominee', 'America/Denver', 'America/Boise',
  'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'America/Juneau', 'America/Sitka', 'America/Metlakatla',
  'America/Yakutat', 'America/Nome', 'America/Adak', 'America/Indianapolis', 'America/Fort_Wayne', 'America/Louisville',
  'America/Knox_IN', 'America/Atka', 'America/Shiprock', 'Navajo', 'Pacific/Honolulu', 'Pacific/Johnston',
  // US territories.
  'America/Puerto_Rico', 'America/St_Thomas', 'America/Virgin', 'Pacific/Guam', 'Pacific/Saipan', 'Pacific/Pago_Pago',
  'Pacific/Samoa', 'US/Samoa',
  // United Kingdom and Crown Dependencies.
  'Europe/London', 'Europe/Belfast', 'Europe/Jersey', 'Europe/Guernsey', 'Europe/Isle_of_Man', 'GB', 'GB-Eire',
  // Liberia.
  'Africa/Monrovia',
]);
const MILE_ZONE_PREFIXES = ['America/Indiana/', 'America/Kentucky/', 'America/North_Dakota/', 'US/'];

function milesZone(timezone) {
  if (typeof timezone !== 'string') return false;
  return MILE_ZONES.has(timezone) || MILE_ZONE_PREFIXES.some((prefix) => timezone.startsWith(prefix));
}

/**
 * Resolve the distance unit in one fixed order: an explicit device choice, then an
 * explicit app choice, then the Homey time zone, then Homey's metric/imperial units.
 * Unknown or missing values fall through to the next step.
 */
function resolveDistanceUnit({
  device, app, timezone, units,
} = {}) {
  if (UNITS.includes(device)) return device;
  if (UNITS.includes(app)) return app;
  if (milesZone(timezone)) return 'mi';
  return units === 'imperial' ? 'mi' : 'km';
}

function kilometersToMiles(km) {
  return Number.isFinite(km) ? (km * 1000) / METERS_PER_MILE : null;
}

function metersToMiles(meters) {
  return Number.isFinite(meters) ? meters / METERS_PER_MILE : null;
}

module.exports = {
  METERS_PER_MILE,
  UNITS,
  APP_CHOICES,
  DEVICE_CHOICES,
  milesZone,
  resolveDistanceUnit,
  kilometersToMiles,
  metersToMiles,
};
