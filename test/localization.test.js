'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { catalog, language, tags } = require('../lib/language');
const { summary } = require('../lib/summary');
const { placeholder } = require('../lib/map-renderer');

const root = path.resolve(__dirname, '..');
const supported = ['en', 'nl', 'de', 'fr', 'it', 'sv', 'no', 'es', 'da', 'ru', 'pl', 'ko', 'ar'];
const tokens = (s) => (s.match(/\[\[\w+\]\]|__\w+__/g) || []).sort();

function checkTranslation(source, translation, key) {
  if (typeof source === 'string') {
    assert.ok(typeof translation === 'string' && translation.trim(), key);
    assert.deepEqual(tokens(translation), tokens(source), key);
    return;
  }
  assert.deepEqual(Object.keys(translation).sort(), Object.keys(source).sort(), key);
  for (const [name, value] of Object.entries(source)) checkTranslation(value, translation[name], `${key}.${name}`);
}

test('all Homey languages cover the generated manifest, locale catalogs and store descriptions', () => {
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Object.hasOwn(value, 'en')) {
      for (const code of supported) checkTranslation(value.en, value[code], `${code}: ${value.en}`);
    } else Object.values(value).forEach(visit);
  }
  visit(JSON.parse(fs.readFileSync(path.join(root, 'app.json'))));
  for (const code of supported) {
    const file = code === 'en' ? 'README.txt' : `README.${code}.txt`;
    assert.ok(fs.readFileSync(path.join(root, file), 'utf8').trim());
  }
  for (const code of [...supported, 'cs']) {
    assert.equal(language(code), code);
    assert.equal(catalog(code).locale, code);
    checkTranslation(catalog('en'), catalog(code), code);
  }
  assert.equal(language('../other'), 'en');
  assert.equal(tags.no, 'nb-NO');
});

test('summaries and camera statuses use the selected language, including the Czech override', () => {
  const sample = {
    destination: 'B',
    travelSeconds: 3600,
    trafficDelaySeconds: 300,
    distanceMeters: 1234,
    incidents: [{ category: 'roadworks' }],
    incidentComplete: true,
  };
  for (const code of [...supported, 'cs']) {
    assert.ok(summary(sample, code).includes(catalog(code).widget.categories.roadworks));
    assert.notDeepEqual(placeholder('ROUTE MAP DISABLED', code), placeholder('WAITING FOR ROUTE', code));
  }
  assert.notDeepEqual(placeholder('UPDATING ROUTE MAP', 'de'), placeholder('UPDATING ROUTE MAP', 'ar'));
});
