'use strict';

const TrafficError = require('./errors');

function validate(settings) {
  for (const key of ['routing_interval_minutes', 'details_interval_minutes']) {
    if (!Number.isInteger(settings[key]) || settings[key] < 5 || settings[key] > 1440) throw new TrafficError('INVALID_INTERVAL');
  }
  if (settings.details_interval_minutes < settings.routing_interval_minutes) throw new TrafficError('DETAILS_INTERVAL_TOO_SHORT');
  for (const key of ['window_start', 'window_end']) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(settings[key])) throw new TrafficError('INVALID_SCHEDULE');
  }
  if (!settings.all_day && settings.window_start === settings.window_end) throw new TrafficError('EMPTY_SCHEDULE');
}

function active(settings, now, timezone) {
  if (!settings.monitoring_enabled) return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  let weekday = days.indexOf(parts.weekday);
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  const minutes = (text) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
  const start = minutes(settings.window_start);
  const end = minutes(settings.window_end);
  let inside = settings.all_day;
  if (!inside && start < end) inside = minute >= start && minute < end;
  if (!inside && start > end) {
    inside = minute >= start || minute < end;
    if (minute < end) weekday = (weekday + 6) % 7;
  }
  return inside && Boolean(settings[`day_${weekday + 1}`]);
}

function forecast(settings) {
  if (!settings.monitoring_enabled) return { routing: 0, incidents: 0 };
  validate(settings);
  const minutes = (text) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
  const duration = settings.all_day ? 1440 : (minutes(settings.window_end) - minutes(settings.window_start) + 1440) % 1440;
  const days = Array.from({ length: 7 }, (_, i) => settings[`day_${i + 1}`]).filter(Boolean).length * 5;
  return { routing: days * Math.ceil(duration / settings.routing_interval_minutes), incidents: settings.details_enabled ? days * Math.ceil(duration / settings.details_interval_minutes) : 0 };
}

function localSlot(now, timezone, interval) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}:${Math.floor((Number(parts.hour) * 60 + Number(parts.minute)) / interval)}`;
}

module.exports = {
  validate, active, forecast, localSlot,
};
