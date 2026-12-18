'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { PNG } = require('pngjs');
const {
  plan, render, WIDTH, HEIGHT,
} = require('../lib/map-renderer');
const RouteImage = require('../lib/route-image');
const { normalize } = require('../lib/routes');
const TomTomClient = require('../lib/tomtom-client');
const { RequestManager } = require('../lib/request-manager');

const geometry = [[[16.53, 49.30], [16.55, 49.27], [16.60, 49.20]]];
const snap = (revision = 'route-a') => ({ geometryRevision: revision, geometry });
const background = new PNG({ width: WIDTH, height: HEIGHT });
background.data.fill(255);
const bytes = PNG.sync.write(background);
const flush = () => new Promise((resolve) => {
  setImmediate(resolve);
});

function harness(client = {}) {
  const calls = {
    maps: 0, copyright: 0, updates: 0, unregister: 0,
  };
  const logs = [];
  const image = {
    setStream(fn) {
      this.source = fn;
    },
    async update() {
      calls.updates += 1;
    },
    async unregister() {
      calls.unregister += 1;
    },
  };
  const device = {
    homey: {
      images: { createImage: async () => image },
      app: {
        language: () => 'en',
        distanceUnit: () => 'km',
        client: {
          mapCopyright: async () => {
            calls.copyright += 1; return '©TomTom';
          },
          staticMap: async () => {
            calls.maps += 1; return { bytes, cache: '' };
          },
          ...client,
        },
      },
    },
    setCameraImage: async (id, title, value) => {
      assert.equal(id, 'route_map'); assert.equal(value, image);
    },
    log: () => {},
    error: (...args) => logs.push(args),
  };
  return {
    map: new RouteImage(device), device, image, calls, logs,
  };
}

async function read(image) {
  const chunks = [];
  await image.source(new Writable({
    write(chunk, encoding, done) {
      chunks.push(chunk); done();
    },
  }));
  return Buffer.concat(chunks);
}

test('map viewport uses the verified static-image scale and fits all route points', () => {
  const view = plan(geometry);
  assert.equal(view.zoom, 10);
  for (const [x, y] of view.lines.flat()) {
    assert.ok(x >= 40 && x <= WIDTH - 40);
    assert.ok(y >= 40 && y <= HEIGHT - 40);
  }
  const equator = plan([[[0, 0], [0.01, 0]]]);
  const expected = (0.01 / 360) * 512 * 2 ** equator.zoom;
  assert.ok(Math.abs(equator.lines[0][1][0] - equator.lines[0][0][0] - expected) < 1e-7);
  assert.equal(plan([[[1, 1], [1, 1]]]).zoom, 18);
});

test('invalid, polar and dateline geometry cannot produce a misleading map', () => {
  for (const path of [null, [], [[]], [[[0, 90], [1, 90]]], [[[NaN, 0], [1, 1]]], [[[179, 0], [-179, 0]]]]) {
    assert.throws(() => plan(path), /MAP_/);
  }
});

test('renderer creates a bounded PNG with route markers and attribution outside the map', () => {
  const view = plan(geometry);
  const result = render(bytes, view, '©TomTom');
  const image = PNG.sync.read(result);
  assert.equal(image.width, WIDTH);
  assert.equal(image.height, HEIGHT + 28);
  assert.ok(result.length < 5 * 1024 * 1024);
  assert.ok(image.data.some((value) => value !== 255));
  assert.throws(() => render(Buffer.from('invalid'), view, '©TomTom'), /INVALID_MAP_IMAGE/);
  const forged = Buffer.from(bytes); forged.writeUInt32BE(50000, 16);
  assert.throws(() => render(forged, view, '©TomTom'), /INVALID_MAP_IMAGE/);
});

test('unchanged geometry, changed travel times and repeated Homey reads make no map requests', async () => {
  const { map, image, calls } = harness();
  await map.init();
  assert.equal(calls.maps, 0);
  await read(image);
  assert.equal(calls.maps, 0);
  await map.update(snap());
  const count = calls.updates;
  const first = await read(image);
  await map.update({ ...snap(), travelSeconds: 2000 });
  await map.update(snap());
  assert.deepEqual(await read(image), first);
  assert.equal(calls.maps, 1);
  assert.equal(calls.updates, count);
  await map.update(snap('route-b'));
  assert.equal(calls.maps, 2);
});

test('an early calculation shares camera registration and deletion cleans up the pending image', async () => {
  const {
    map, device, image, calls,
  } = harness();
  const gate = Promise.withResolvers();
  let created = 0;
  device.homey.images.createImage = () => {
    created += 1;
    return gate.promise;
  };
  const registering = map.init();
  const generating = map.update(snap());
  const closing = map.close();
  gate.resolve(image);
  await Promise.all([registering, generating, closing]);
  assert.equal(created, 1);
  assert.equal(calls.unregister, 1);
  assert.equal(calls.maps, 0);
});

test('EV camera paints the charger at its leg endpoint and removes it on the same basemap', async () => {
  const route = [[[0, 0], [1, 0]], [[1, 0], [2, 0]], [[2, 0], [3, 0]]];
  const snapshot = {
    geometryRevision: 'path', geometry: route, mapRevision: 'with-charger', chargingLegs: [1],
  };
  const { map, image, calls } = harness();
  await map.update(snapshot);
  const frame = PNG.sync.read(await read(image));
  const { lines } = plan(route);
  function markerColor(leg) {
    const [x, y] = lines[leg].at(-1);
    const offset = ((Math.round(y) - 22) * WIDTH + Math.round(x) - 5) * 4;
    return [...frame.data.subarray(offset, offset + 3)];
  }
  assert.deepEqual(markerColor(0), [255, 255, 255]);
  assert.deepEqual(markerColor(1), [0, 105, 85]);
  await map.update({ ...snapshot, mapRevision: 'without-charger', chargingLegs: [] });
  assert.deepEqual(await read(image), render(bytes, plan(route), '©TomTom'));
  assert.equal(calls.maps, 1);
});

test('concurrent observations share map work and only the latest route is published', async () => {
  let release;
  let requests = 0;
  const { map } = harness({
    staticMap: async () => {
      requests += 1;
      if (requests === 1) {
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return { bytes, cache: '' };
    },
  });
  const first = map.update(snap());
  await flush();
  const same = map.update(snap());
  const newer = map.update(snap('new'));
  assert.equal(first, same);
  release();
  await Promise.all([first, newer]);
  assert.equal(requests, 2);
  assert.equal(map.revision, 'new');
});

function trafficSnapshot(traffic) {
  return normalize({
    routes: [{
      summary: {},
      legs: [{ path: { coordinates: Array.from({ length: 9 }, (_, i) => [i / 100, 0]) } }],
      sections: { traffic },
    }],
  });
}

test('camera highlights exact jam stretches, cones and warnings and clears them without network calls', async () => {
  const { map, calls, image } = harness();
  const sections = [
    { startPathIndex: 1, endPathIndex: 4, iconCategory: 'jam' },
    {
      startPathIndex: 2, endPathIndex: 3, iconCategory: 'jam', delayMagnitude: 'major',
    },
    { startPathIndex: 5, endPathIndex: 5, iconCategory: 'roadWorks' },
    { startPathIndex: 6, endPathIndex: 7, iconCategory: 'accident' },
  ];
  const clear = trafficSnapshot([]);
  const traffic = trafficSnapshot(sections);
  await map.update(clear);
  const original = await read(image);
  await map.update(traffic);
  const painted = PNG.sync.read(await read(image));
  const points = plan(traffic.geometry).lines[0];
  function color(index, offset = 0) {
    const left = points[Math.floor(index)];
    const right = points[Math.ceil(index)];
    const x = Math.round((left[0] + right[0]) / 2);
    const y = Math.round(left[1]) + offset;
    const start = (y * WIDTH + x) * 4;
    return [...painted.data.subarray(start, start + 3)];
  }
  assert.deepEqual(color(1.5), [232, 117, 12]);
  assert.deepEqual(color(2.5), [193, 37, 50]);
  assert.deepEqual(color(4.5), [25, 101, 220]);
  assert.deepEqual(color(5, -23), [232, 117, 12]);
  assert.deepEqual(color(5, -21), [255, 255, 255]);
  assert.deepEqual(color(6.5, -22), [255, 218, 88]);
  const count = calls.updates;
  await map.update(trafficSnapshot([...sections].reverse()));
  assert.equal(calls.updates, count);
  const invalid = trafficSnapshot([{ startPathIndex: 2, endPathIndex: 100, iconCategory: 'roadWorks' }]);
  assert.equal(invalid.incidents.length, 1);
  assert.deepEqual(invalid.mapSections, []);
  await map.update(clear);
  assert.deepEqual(await read(image), original);
  assert.equal(calls.maps, 1);
  assert.equal(calls.copyright, 1);
});

test('new traffic during an in-flight basemap fetch uses the latest frame with a single request', async () => {
  let release;
  let requests = 0;
  const { map } = harness({
    staticMap: async () => {
      requests += 1;
      await new Promise((resolve) => {
        release = resolve;
      });
      return { bytes, cache: '' };
    },
  });
  const initial = map.update(trafficSnapshot([]));
  await flush();
  const latest = trafficSnapshot([{ startPathIndex: 2, endPathIndex: 4, iconCategory: 'jam' }]);
  const pending = map.update(latest);
  release();
  await Promise.all([initial, pending]);
  assert.equal(requests, 1);
  assert.equal(map.revision, latest.mapRevision);
  assert.deepEqual(map.buffer, render(bytes, plan(latest.geometry), '©TomTom', latest.mapSections));
});

test('failed maps are isolated, redacted, cooled down and recover on a later observation', async () => {
  let attempts = 0;
  const { map, logs } = harness({
    staticMap: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('https://example.com?key=DO_NOT_LOG');
      return { bytes, cache: '' };
    },
  });
  await map.update(snap());
  await map.update(snap());
  assert.equal(attempts, 1);
  assert.equal(map.buffer, null);
  assert.doesNotMatch(JSON.stringify(logs), /DO_NOT_LOG|example/);
  map.retryAt = 0;
  await map.update(snap());
  assert.equal(attempts, 2);
  assert.ok(map.buffer);
});

test('configuration reset and deletion suppress late map publication', async () => {
  let release;
  const { map, calls } = harness({
    staticMap: async () => {
      await new Promise((resolve) => {
        release = resolve;
      }); return { bytes, cache: '' };
    },
  });
  const pending = map.update(snap());
  await flush();
  await map.reset();
  release(); await pending;
  assert.equal(map.buffer, null);
  const next = map.update(snap());
  await flush();
  const close = map.close();
  release(); await Promise.all([next, close]);
  assert.equal(map.buffer, null);
  assert.equal(calls.unregister, 1);
  const count = calls.updates;
  await map.update(snap('after-delete'));
  assert.equal(calls.updates, count);
});

test('a no-store map is not retained as a camera frame', async () => {
  const { map } = harness({ staticMap: async () => ({ bytes, cache: 'no-store' }) });
  await map.update(snap());
  assert.equal(map.buffer, null);
});

test('a new route received during reset renders after the obsolete request finishes', async () => {
  let release;
  let count = 0;
  const { map } = harness({
    staticMap: async () => {
      count += 1;
      if (count === 1) {
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return { bytes, cache: '' };
    },
  });
  const pending = map.update(snap());
  await flush();
  await map.reset();
  const newer = map.update(snap('after-reset'));
  release(); await Promise.all([pending, newer]);
  await flush();
  if (map.pending) await map.pending;
  assert.equal(map.revision, 'after-reset');
  assert.equal(count, 2);
});

function clientHarness(transport, caps) {
  const values = { request_caps: caps };
  const manager = new RequestManager({
    settings: {
      get: (id) => values[id],
      set: (id, value) => {
        values[id] = value;
      },
    },
    spacing: 0,
  });
  return { client: new TomTomClient(manager, () => 'test-key', transport), manager };
}

test('map transport accounts for maps, caches attribution and uses a fixed endpoint', async () => {
  const requests = [];
  const { client, manager } = clientHarness(async (url, options) => {
    const parsed = new URL(url); requests.push(parsed);
    assert.equal(options.redirect, 'error'); assert.ok(options.signal);
    if (parsed.pathname.endsWith('caption.json')) return new Response(JSON.stringify({ copyrightsCaption: '©TomTom' }), { headers: { 'cache-control': 'max-age=86400' } });
    assert.equal(parsed.hostname, 'api.tomtom.com');
    assert.equal(parsed.pathname, '/map/1/staticimage');
    assert.equal(parsed.searchParams.get('zoom'), '10');
    assert.equal(parsed.searchParams.get('key'), 'test-key');
    return new Response(bytes, { headers: { 'content-type': 'image/png' } });
  });
  assert.equal(await client.mapCopyright(), '©TomTom');
  await client.mapCopyright();
  await client.staticMap(plan(geometry));
  assert.equal(requests.length, 2);
  assert.equal(manager.getUsage().products.maps.used, 2);
});

test('map budget, HTTP errors, content type and body bounds are enforced', async () => {
  const blocked = clientHarness(() => assert.fail('Disabled product must not make a request'), { maps: 0 });
  await assert.rejects(blocked.client.staticMap(plan(geometry)), /QUOTA_LIMIT/);
  const limited = clientHarness(async () => new Response('', { status: 429, headers: { 'retry-after': '600' } }));
  await assert.rejects(limited.client.staticMap(plan(geometry)), /RATE_OR_QUOTA_LIMIT/);
  assert.equal(limited.manager.getUsage().products.maps.used, 1);
  const wrong = clientHarness(async () => new Response('oops', { headers: { 'content-type': 'text/html' } }));
  await assert.rejects(wrong.client.staticMap(plan(geometry)), /INVALID_MAP_IMAGE/);
  const huge = clientHarness(async () => new Response(Buffer.alloc(2 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/png' } }));
  await assert.rejects(huge.client.staticMap(plan(geometry)), /MAP_RESPONSE_TOO_LARGE/);
});
