/* eslint-env browser */
/* eslint no-use-before-define: ["error", { "functions": false }] */

'use strict';

function duration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds === 0) return '0 min';
  if (seconds < 60) return '<1 min';
  const minutes = Math.floor(seconds / 60);
  if (seconds < 3600) return `${minutes} min`;
  const remainder = minutes % 60;
  return `${Math.floor(minutes / 60)} h${remainder ? ` ${remainder} min` : ''}`;
}

const WORDS = {
  en: {
    waiting: 'Waiting',
    fresh: 'Current',
    stale: 'Last known',
    partial: 'Partial',
    offline: 'Disconnected',
    travel: 'Travel time',
    distance: 'Distance',
    delay: 'Traffic delay',
    incidents: 'Incidents',
    baseline: 'Without reported delay',
    arrival: 'Arrival',
    updated: 'Updated',
    noObservation: 'No observation yet',
    paused: 'Scheduled monitoring off',
    refresh: 'Refresh route',
    refreshing: 'Refreshing…',
    waitingMap: 'Refresh the route to generate its map',
    loadingMap: 'Updating route map…',
    disabledMap: 'Route map disabled in device settings',
    unavailableMap: 'Route map unavailable',
    noIncidents: 'No reported incidents',
    unknownIncidents: 'Incident information unavailable',
    partialIncidents: 'Some incident details are unavailable',
    select: 'Select a route in widget settings.',
    removed: 'Route unavailable. Select a route in widget settings.',
    connection: 'Cannot read route data. Retrying shortly.',
    failed: 'Route refresh failed. Last-known data may be stale.',
    quota: 'Request limit reached. Try again later.',
    key: 'Check the TomTom API key in app settings.',
    more: 'more reported',
    unknownSeverity: 'Severity unknown',
    categories: {
      accident: 'Accident',
      congestion: 'Congestion',
      road_closure: 'Road closure',
      lane_closure: 'Lane closure',
      roadworks: 'Roadworks',
      breakdown: 'Breakdown',
      dangerous_conditions: 'Dangerous conditions',
      flooding: 'Flooding',
      weather: 'Weather',
      unknown: 'Incident',
    },
    severity: { minor: 'Minor', moderate: 'Moderate', major: 'Major' },
  },
  cs: {
    waiting: 'Čeká na data',
    fresh: 'Aktuální',
    stale: 'Poslední známé',
    partial: 'Částečná data',
    offline: 'Bez spojení',
    travel: 'Doba cesty',
    distance: 'Vzdálenost',
    delay: 'Zdržení',
    incidents: 'Události',
    baseline: 'Bez hlášeného zdržení',
    arrival: 'Příjezd',
    updated: 'Aktualizováno',
    noObservation: 'Zatím bez dat',
    paused: 'Automatické sledování vypnuto',
    refresh: 'Obnovit trasu',
    refreshing: 'Obnovování…',
    waitingMap: 'Obnovte trasu pro vytvoření mapy',
    loadingMap: 'Aktualizace mapy…',
    disabledMap: 'Mapa je vypnutá v nastavení zařízení',
    unavailableMap: 'Mapa není dostupná',
    noIncidents: 'Žádné hlášené události',
    unknownIncidents: 'Informace o událostech nejsou dostupné',
    partialIncidents: 'Některé podrobnosti událostí nejsou dostupné',
    select: 'Vyberte trasu v nastavení widgetu.',
    removed: 'Trasa není dostupná. Vyberte trasu v nastavení widgetu.',
    connection: 'Data trasy nelze načíst. Zkusíme to znovu.',
    failed: 'Obnovení selhalo. Poslední data nemusí být aktuální.',
    quota: 'Byl dosažen limit požadavků. Zkuste to později.',
    key: 'Zkontrolujte API klíč TomTom v nastavení aplikace.',
    more: 'dalších hlášených',
    unknownSeverity: 'Neznámá závažnost',
    categories: {
      accident: 'Nehoda',
      congestion: 'Kolona',
      road_closure: 'Uzavírka',
      lane_closure: 'Uzavřený pruh',
      roadworks: 'Práce na silnici',
      breakdown: 'Porucha vozidla',
      dangerous_conditions: 'Nebezpečné podmínky',
      flooding: 'Záplavy',
      weather: 'Počasí',
      unknown: 'Událost',
    },
    severity: { minor: 'Malá', moderate: 'Střední', major: 'Velká' },
  },
};

function startWidget(Homey) {
  const el = (id) => document.getElementById(id);
  const overview = document.body.dataset.layout === 'overview';
  let words = WORDS.en;
  let locale = 'en-GB';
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
    if (/ROUTE_DEVICE_NOT_FOUND/.test(message)) return words.removed;
    if (/QUOTA|BUDGET|RATE/.test(message)) return words.quota;
    if (/API_KEY|PRODUCT_ACCESS/.test(message)) return words.key;
    return words.failed;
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
    words = data.language === 'cs' ? WORDS.cs : WORDS.en;
    locale = data.language === 'cs' ? 'cs-CZ' : 'en-GB';
    document.documentElement.lang = data.language === 'cs' ? 'cs' : 'en';
    el('name').textContent = data.name;
    el('name').title = data.name;
    el('endpoints').textContent = data.origin && data.destination ? `${data.origin} → ${data.destination}` : '';
    el('endpoints').title = el('endpoints').textContent;
    el('status').textContent = words[data.status] || words.waiting;
    el('status').className = `badge ${data.status}`;
    el('duration-label').textContent = words.travel;
    el('duration').textContent = duration(data.travelSeconds);
    el('baseline').textContent = `${words.baseline}: ${duration(data.withoutDelaySeconds)}`;
    el('arrival').textContent = `${words.arrival}: ${clock(data.arrivalAt, data.timeZone)}`;
    el('distance-label').textContent = words.distance;
    el('delay-label').textContent = words.delay;
    el('incidents-label').textContent = words.incidents;
    el('distance').textContent = Number.isFinite(data.distanceMeters) ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(data.distanceMeters / 1000)} km` : '—';
    el('delay').textContent = `${data.delaySeconds > 0 ? '+' : ''}${duration(data.delaySeconds)}`;
    el('delay').className = data.delaySeconds > 0 ? 'delayed' : '';
    el('incident-count').textContent = data.incidentCount ?? '—';
    let incidentNote = data.incidentCount === 0 ? words.noIncidents : '';
    if (data.incidentDetailsPartial) incidentNote = words.partialIncidents;
    if (data.incidentCount === null) incidentNote = words.unknownIncidents;
    el('incident-note').textContent = incidentNote;
    el('incidents').replaceChildren();
    for (const incident of data.incidents) {
      const li = document.createElement('li');
      const dot = document.createElement('span'); dot.className = 'dot'; dot.setAttribute('aria-hidden', 'true');
      const content = document.createElement('p');
      content.textContent = incident.description || words.categories[incident.category] || words.categories.unknown;
      const severity = document.createElement('small'); severity.textContent = words.severity[incident.severity] || words.unknownSeverity;
      content.append(severity); li.append(dot, content); el('incidents').append(li);
    }
    if (data.incidentCount > data.incidents.length) {
      const li = document.createElement('li'); li.textContent = `+${data.incidentCount - data.incidents.length} ${words.more}`; el('incidents').append(li);
    }
    el('updated').textContent = data.observedAt ? `${words.updated} ${clock(data.observedAt, data.timeZone)}` : words.noObservation;
    el('updated').title = data.observedAt ? new Date(data.observedAt).toLocaleString(locale, { timeZone: data.timeZone }) : '';
    el('monitoring').textContent = data.monitoring ? '' : words.paused;
    el('refresh').textContent = words.refresh;
    lastMapState = data.map.state;
  }

  async function renderMap(data) {
    if (!overview) return;
    const { state } = data.map;
    if (state !== 'ready') {
      clearMap({ disabled: words.disabledMap, loading: words.loadingMap, waiting: words.waitingMap }[state] || words.unavailableMap);
      return;
    }
    if (imageRevision === data.map.revision) return;
    clearMap(words.loadingMap);
    try {
      const map = await Homey.api('GET', `/route/${encodeURIComponent(id)}/map?revision=${encodeURIComponent(data.map.revision)}`, {});
      if (stopped) return;
      if (!map.image?.startsWith('data:image/png;base64,') || map.revision !== data.map.revision) {
        clearMap(words.unavailableMap); return;
      }
      imageRevision = map.revision;
      el('map').src = map.image;
      el('map').hidden = false;
      el('map-message').hidden = true;
    } catch {
      clearMap(words.unavailableMap);
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!stopped && !document.hidden && id) {
      // Browser timer: cleared on pagehide and when the dashboard is hidden.
      timer = window.setTimeout(() => {
        load(false).catch(() => setError(words.connection));
      }, overview && lastMapState === 'loading' ? 3000 : 30000);
    }
  }

  async function load(refresh) {
    if (busy || stopped || !id) return;
    clearTimeout(timer);
    busy = true; el('refresh').disabled = true;
    if (refresh) el('refresh').textContent = words.refreshing;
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
      el('status').textContent = removed ? words.waiting : words.offline;
      el('status').className = 'badge offline';
      el('arrival').textContent = `${words.arrival}: —`;
      clearMap(removed ? words.removed : words.unavailableMap);
      if (removed) {
        for (const key of ['duration', 'distance', 'delay', 'incident-count']) el(key).textContent = '—';
        for (const key of ['endpoints', 'baseline', 'incident-note', 'updated', 'monitoring']) el(key).textContent = '';
        el('incidents').replaceChildren();
      }
      setError(refresh || removed ? errorText(error) : words.connection);
    } finally {
      busy = false;
      if (!stopped) {
        el('refresh').disabled = !id; el('refresh').textContent = words.refresh; schedule();
      }
    }
  }

  el('map').addEventListener('error', () => clearMap(words.unavailableMap));
  el('refresh').addEventListener('click', () => {
    load(true).catch(() => setError(words.connection));
  });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden && !stopped) load(false).catch(() => setError(words.connection));
  });
  window.addEventListener('pagehide', () => {
    stopped = true; clearTimeout(timer); observer.disconnect();
  });
  window.addEventListener('pageshow', () => {
    if (stopped) {
      stopped = false; observer.observe(content); load(false).catch(() => setError(words.connection));
    }
  });
  const ids = Homey.getDeviceIds();
  if (Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string') [id] = ids;
  if (id) load(false).catch(() => setError(words.connection));
  else {
    setError(words.select); clearMap(words.waitingMap);
  }
  height = Math.ceil(content.getBoundingClientRect().height);
  Homey.ready({ height });
  observer.observe(content);
}

if (typeof window !== 'undefined') window.onHomeyReady = startWidget;
if (typeof module !== 'undefined') module.exports = { duration, startWidget };
