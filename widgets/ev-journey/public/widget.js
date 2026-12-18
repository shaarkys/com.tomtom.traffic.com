/* eslint-env browser */
/* eslint no-use-before-define: ["error", { "functions": false }] */

'use strict';

function duration(minutes, locale) {
  if (!Number.isFinite(minutes)) return '—';
  const count = Math.round(minutes);
  const unit = (name, value) => new Intl.NumberFormat(locale, { style: 'unit', unit: name }).format(value);
  const hours = Math.floor(count / 60);
  const remainder = count % 60;
  return hours && remainder ? `${unit('hour', hours)} ${unit('minute', remainder)}` : unit(hours ? 'hour' : 'minute', hours || remainder);
}

function startWidget(Homey) {
  const el = (id) => document.getElementById(id);
  const content = document.querySelector('main');
  const button = el('refresh');
  const image = el('map');
  const time = el('updated');
  const metricKeys = ['currentSoc', 'requiredDepartureSoc', 'arrivalSoc', 'chargingStops', 'journeyMinutes', 'distanceKm'];
  const errorKeys = {
    EV_WIDGET_DEVICE_NOT_FOUND: 'removed',
    EV_WIDGET_KEY: 'key',
    EV_WIDGET_QUOTA: 'quota',
    EV_SOC_STALE: 'staleSoc',
    EV_INPUT_CHANGED: 'changed',
    INVALID_EV_DEPARTURE: 'departurePassed',
  };
  let locale;
  let words;
  let timer;
  let busy = false;
  let stopped = false;
  let generation = 0;
  let imageRevision = null;
  let mapState;
  let height;
  const ids = Homey.getDeviceIds();
  const id = Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string' ? ids[0] : '';
  const path = `/journey/${encodeURIComponent(id)}`;
  const t = (key) => (words ? key.split('.').reduce((value, part) => value?.[part], words) : Homey.__(`evWidget.${key}`));

  function labels(language, dictionary) {
    if (locale === language && Boolean(words) === Boolean(dictionary)) return;
    locale = language;
    words = dictionary;
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
    document.querySelectorAll('[data-i18n]').forEach((node) => {
      node.textContent = t(node.dataset.i18n);
    });
    el('map-panel').setAttribute('aria-label', t('map'));
    image.alt = t('mapAlt');
  }

  function setStatus(key, fresh = false) {
    const status = el('status');
    const label = t(`status.${key}`);
    if (status.textContent !== label) status.textContent = label;
    status.dataset.state = key;
    status.dataset.fresh = String(fresh);
    status.hidden = false;
  }

  function setError(key) {
    const error = el('error');
    const label = key ? t(key) : '';
    if (error.textContent !== label) error.textContent = label;
    error.hidden = !key;
  }

  function clearMap(key) {
    imageRevision = null;
    image.hidden = true;
    image.removeAttribute('src');
    el('map-message').textContent = t(key);
    el('map-message').hidden = false;
  }

  function render(data) {
    labels(data.words ? data.language : Homey.__('locale'), data.words);
    el('name').textContent = data.name || t('title');
    el('name').title = el('name').textContent;
    el('metrics').hidden = false;
    el('map-panel').hidden = false;
    setStatus(data.status, data.fresh);
    const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    const miles = data.distanceUnit === 'mi';
    const distance = new Intl.NumberFormat(locale, { style: 'unit', unit: miles ? 'mile' : 'kilometer', maximumFractionDigits: 1 });
    const formats = {
      currentSoc: (value) => percent.format(value / 100),
      requiredDepartureSoc: (value) => percent.format(value / 100),
      arrivalSoc: (value) => percent.format(value / 100),
      chargingStops: (value) => number.format(value),
      journeyMinutes: (value) => duration(value, locale),
      distanceKm: (value) => distance.format(miles ? value / 1.609344 : value),
    };
    for (const key of metricKeys) {
      el(key).textContent = Number.isFinite(data[key]) ? formats[key](data[key]) : '—';
    }
    time.textContent = data.calculatedAt === null ? t('noCalculation') : `${t('calculated')} ${new Intl.DateTimeFormat(locale, {
      dateStyle: 'short', timeStyle: 'short', timeZone: data.timeZone,
    }).format(data.calculatedAt)}`;
    mapState = data.map.state;
  }

  async function renderMap({ map }, request) {
    const waiting = { disabled: 'disabledMap', loading: 'loadingMap', unavailable: 'unavailableMap' };
    if (map.state !== 'ready') {
      clearMap(waiting[map.state] || 'waitingMap');
      return;
    }
    if (imageRevision === map.revision) return;
    clearMap('loadingMap');
    try {
      const frame = await Homey.api('GET', `${path}/map?revision=${encodeURIComponent(map.revision)}`, {});
      if (request !== generation) return;
      if (frame.revision === map.revision && frame.image?.startsWith('data:image/png;base64,')) {
        imageRevision = frame.revision;
        image.src = frame.image;
        image.hidden = false;
        el('map-message').hidden = true;
      } else {
        clearMap('unavailableMap');
      }
    } catch {
      if (request === generation) clearMap('unavailableMap');
    }
  }

  function loadCached() {
    load(false).catch(() => setError('connection'));
  }

  function schedule() {
    clearTimeout(timer);
    if (!stopped && !document.hidden && id) {
      timer = window.setTimeout(loadCached, mapState === 'loading' ? 2000 : 30000);
    }
  }

  async function load(refresh) {
    if (busy || stopped || !id) return;
    clearTimeout(timer);
    const request = ++generation;
    busy = true;
    button.disabled = true;
    if (refresh) {
      button.textContent = t('calculating');
      setStatus('calculating');
      clearMap('loadingMap');
    }
    try {
      const data = await Homey.api(refresh ? 'POST' : 'GET', `${path}${refresh ? '/refresh' : ''}`, {});
      if (request !== generation) return;
      render(data);
      setError(data.socStale ? 'staleSoc' : '');
      await renderMap(data, request);
    } catch (error) {
      if (request !== generation) return;
      const code = Object.keys(errorKeys).find((key) => String(error?.message || error).includes(key));
      const removed = code === 'EV_WIDGET_DEVICE_NOT_FOUND';
      for (const key of metricKeys) el(key).textContent = '—';
      time.textContent = '';
      setStatus(refresh && !removed ? 'error' : 'offline');
      setError(errorKeys[code] || (refresh ? 'failed' : 'connection'));
      clearMap('unavailableMap');
      el('map-panel').hidden = removed;
      el('metrics').hidden = removed;
      if (removed) el('name').textContent = t('title');
    } finally {
      if (request === generation) {
        busy = false;
        button.disabled = false;
        button.textContent = t('calculate');
        schedule();
      }
    }
  }

  const resize = new ResizeObserver(() => {
    const next = Math.ceil(content.getBoundingClientRect().height);
    if (next === height || stopped) return;
    height = next;
    Homey.setHeight(height).catch(() => { /* The host can close while resizing. */ });
  });

  image.addEventListener('error', () => clearMap('unavailableMap'));
  button.addEventListener('click', () => {
    load(true).catch(() => setError('failed'));
  });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden) loadCached();
  });
  window.addEventListener('pagehide', () => {
    stopped = true;
    generation += 1;
    busy = false;
    clearTimeout(timer);
    resize.disconnect();
  });
  window.addEventListener('pageshow', () => {
    if (!stopped) return;
    stopped = false;
    clearMap('loadingMap');
    resize.observe(content);
    loadCached();
  });

  labels(Homey.__('locale'));
  if (id) {
    el('controls').hidden = false;
    setStatus('loading');
  } else {
    setError('select');
  }
  height = Math.ceil(content.getBoundingClientRect().height);
  Homey.ready({ height });
  resize.observe(content);
  if (id) loadCached();
}

if (typeof window !== 'undefined') window.onHomeyReady = startWidget;
if (typeof module !== 'undefined') module.exports = { duration, startWidget };
