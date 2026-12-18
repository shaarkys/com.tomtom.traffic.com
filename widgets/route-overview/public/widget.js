/* eslint-env browser */
/* eslint no-use-before-define: ["error", { "functions": false }] */

'use strict';

function duration(seconds, locale = 'en-GB') {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const unit = (n, name) => {
    if (locale === 'en-GB' || locale === 'en') return `${n} ${name === 'hour' ? 'h' : 'min'}`;
    return new Intl.NumberFormat(locale, { style: 'unit', unit: name }).format(n);
  };
  if (seconds > 0 && seconds < 60) return `<${unit(1, 'minute')}`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return unit(minutes, 'minute');
  const remainder = minutes % 60;
  return [unit(Math.floor(minutes / 60), 'hour'), remainder && unit(remainder, 'minute')].filter(Boolean).join(' ');
}

function startWidget(Homey) {
  const el = (id) => document.getElementById(id);
  const overview = document.body.dataset.layout === 'overview';
  let override;
  let locale;
  const t = (key) => (override ? key.split('.').reduce((value, part) => value?.[part], override) : Homey.__(`widget.${key}`));
  function labels(language, dictionary) {
    if (locale === language && Boolean(override) === Boolean(dictionary)) return;
    locale = language;
    override = dictionary;
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
    document.querySelectorAll('[data-i18n]').forEach((node) => {
      node.textContent = t(node.dataset.i18n.slice(7));
    });
    el('map-panel').setAttribute('aria-label', t('map'));
    el('map').alt = t('mapAlt');
    document.querySelector('.journey').setAttribute('aria-label', t('travel'));
    el('delay-label').title = t('delayHint');
    el('arrival').textContent = `${t('arrival')}: —`;
    el('baseline').textContent = `${t('baseline')}: —`;
  }
  labels(Homey.__('locale'), null);
  let timer;
  let busy = false;
  let stopped = false;
  let imageRevision = null;
  let id = null;
  let lastMapState;
  let height = 0;
  const content = document.querySelector('main');
  const observer = new ResizeObserver(() => {
    const next = Math.ceil(content.getBoundingClientRect().height);
    if (next === height || stopped) return;
    height = next;
    Homey.setHeight(height).catch(() => { /* The host can disappear while resizing. */ });
  });

  function errorText(error) {
    const message = error?.message || String(error || '');
    if (/ROUTE_DEVICE_NOT_FOUND/.test(message)) return t('removed');
    if (/QUOTA|BUDGET|RATE/.test(message)) return t('quota');
    if (/API_KEY|PRODUCT_ACCESS/.test(message)) return t('key');
    return t('failed');
  }

  function setError(message) {
    el('error').textContent = message || '';
    el('error').hidden = !message;
  }

  function clearMap(message) {
    el('map').hidden = true;
    el('map').removeAttribute('src');
    el('map-message').textContent = message;
    el('map-message').hidden = false;
    imageRevision = null;
  }

  function clock(value, zone) {
    if (!value) return '—';
    try {
      return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone: zone }).format(new Date(value));
    } catch {
      return '—';
    }
  }

  function render(data) {
    labels(data.words ? data.language : Homey.__('locale'), data.words);
    el('name').textContent = data.name;
    el('name').title = data.name;
    el('endpoints').textContent = data.origin && data.destination ? `${data.origin} ${locale === 'ar' ? '←' : '→'} ${data.destination}` : '';
    el('endpoints').title = el('endpoints').textContent;
    el('status').textContent = t(data.status);
    el('status').className = `badge ${data.status}`;
    el('duration-label').textContent = t('travel');
    el('duration').textContent = duration(data.travelSeconds, locale);
    el('baseline').textContent = `${t('baseline')}: ${duration(data.withoutDelaySeconds, locale)}`;
    el('arrival').textContent = `${t('arrival')}: ${clock(data.arrivalAt, data.timeZone)}`;
    el('distance-label').textContent = t('distance');
    el('delay-label').textContent = t('delay');
    el('incidents-label').textContent = t('incidents');
    const miles = data.distanceUnit === 'mi';
    const distanceFormat = new Intl.NumberFormat(locale, { style: 'unit', unit: miles ? 'mile' : 'kilometer', maximumFractionDigits: 2 });
    el('distance').textContent = Number.isFinite(data.distanceMeters) ? distanceFormat.format(data.distanceMeters / (miles ? 1609.344 : 1000)) : '—';
    el('delay').textContent = `${data.delaySeconds > 0 ? '+' : ''}${duration(data.delaySeconds, locale)}`;
    el('delay').className = data.delaySeconds > 0 ? 'delayed' : '';
    el('incident-count').textContent = data.incidentCount === null ? '—' : new Intl.NumberFormat(locale).format(data.incidentCount);
    let incidentNote = data.incidentCount === 0 ? t('noIncidents') : '';
    if (data.incidentDetailsPartial) incidentNote = t('partialIncidents');
    if (data.incidentCount === null) incidentNote = t('unknownIncidents');
    el('incident-note').textContent = incidentNote;
    el('incidents').replaceChildren();
    for (const incident of data.incidents) {
      const li = document.createElement('li');
      const dot = document.createElement('span'); dot.className = 'dot'; dot.setAttribute('aria-hidden', 'true');
      const content = document.createElement('p');
      content.textContent = incident.description || t(`categories.${incident.category}`);
      const severity = document.createElement('small'); severity.textContent = ['minor', 'moderate', 'major'].includes(incident.severity) ? t(`severity.${incident.severity}`) : t('unknownSeverity');
      content.append(severity); li.append(dot, content); el('incidents').append(li);
    }
    if (data.incidentCount > data.incidents.length) {
      const li = document.createElement('li'); li.textContent = `+${data.incidentCount - data.incidents.length} ${t('more')}`; el('incidents').append(li);
    }
    el('updated').textContent = data.observedAt ? `${t('updated')} ${clock(data.observedAt, data.timeZone)}` : t('noObservation');
    el('updated').title = data.observedAt ? new Date(data.observedAt).toLocaleString(locale, { timeZone: data.timeZone }) : '';
    el('monitoring').textContent = data.monitoring ? '' : t('paused');
    el('refresh').textContent = t('refresh');
    lastMapState = data.map.state;
  }

  async function renderMap(data) {
    if (!overview) return;
    const { state } = data.map;
    if (state !== 'ready') {
      clearMap({ disabled: t('disabledMap'), loading: t('loadingMap'), waiting: t('waitingMap') }[state] || t('unavailableMap'));
      return;
    }
    if (imageRevision === data.map.revision) return;
    clearMap(t('loadingMap'));
    try {
      const map = await Homey.api('GET', `/route/${encodeURIComponent(id)}/map?revision=${encodeURIComponent(data.map.revision)}`, {});
      if (stopped) return;
      if (!map.image?.startsWith('data:image/png;base64,') || map.revision !== data.map.revision) {
        clearMap(t('unavailableMap')); return;
      }
      imageRevision = map.revision;
      el('map').src = map.image;
      el('map').hidden = false;
      el('map-message').hidden = true;
    } catch {
      clearMap(t('unavailableMap'));
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!stopped && !document.hidden && id) {
      // Browser timer: cleared on pagehide and when the dashboard is hidden.
      timer = window.setTimeout(() => {
        load(false).catch(() => setError(t('connection')));
      }, overview && lastMapState === 'loading' ? 3000 : 30000);
    }
  }

  async function load(refresh) {
    if (busy || stopped || !id) return;
    clearTimeout(timer);
    busy = true; el('refresh').disabled = true;
    if (refresh) el('refresh').textContent = t('refreshing');
    try {
      const data = await Homey.api(refresh ? 'POST' : 'GET', `/route/${encodeURIComponent(id)}${refresh ? '/refresh' : ''}`, {});
      if (stopped) return;
      render(data); setError('');
      await renderMap(data);
    } catch (error) {
      if (stopped) return;
      // A failed refresh still has useful last-known values, now explicitly stale.
      if (refresh) {
        try {
          const cached = await Homey.api('GET', `/route/${encodeURIComponent(id)}`, {});
          if (stopped) return;
          render(cached);
        } catch { /* Show the error below. */ }
      }
      const removed = /ROUTE_DEVICE_NOT_FOUND/.test(error?.message || '');
      el('status').textContent = removed ? t('waiting') : t('offline');
      el('status').className = 'badge offline';
      el('arrival').textContent = `${t('arrival')}: —`;
      clearMap(removed ? t('removed') : t('unavailableMap'));
      if (removed) {
        for (const key of ['duration', 'distance', 'delay', 'incident-count']) el(key).textContent = '—';
        for (const key of ['endpoints', 'baseline', 'incident-note', 'updated', 'monitoring']) el(key).textContent = '';
        el('incidents').replaceChildren();
      }
      setError(refresh || removed ? errorText(error) : t('connection'));
    } finally {
      busy = false;
      if (!stopped) {
        el('refresh').disabled = !id; el('refresh').textContent = t('refresh'); schedule();
      }
    }
  }

  el('map').addEventListener('error', () => clearMap(t('unavailableMap')));
  el('refresh').addEventListener('click', () => {
    load(true).catch(() => setError(t('connection')));
  });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden && !stopped) load(false).catch(() => setError(t('connection')));
  });
  window.addEventListener('pagehide', () => {
    stopped = true; clearTimeout(timer); observer.disconnect();
  });
  window.addEventListener('pageshow', () => {
    if (stopped) {
      stopped = false; observer.observe(content); load(false).catch(() => setError(t('connection')));
    }
  });
  const ids = Homey.getDeviceIds();
  if (Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string') [id] = ids;
  if (id) load(false).catch(() => setError(t('connection')));
  else {
    setError(t('select')); clearMap(t('waitingMap'));
  }
  height = Math.ceil(content.getBoundingClientRect().height);
  Homey.ready({ height });
  observer.observe(content);
}

if (typeof window !== 'undefined') window.onHomeyReady = startWidget;
if (typeof module !== 'undefined') module.exports = { duration, startWidget };
