'use strict';

// The two overrides predate Homey's native translations and remain valid for existing users.
const tags = Object.freeze({
  en: 'en-GB',
  nl: 'nl-NL',
  de: 'de-DE',
  fr: 'fr-FR',
  it: 'it-IT',
  sv: 'sv-SE',
  no: 'nb-NO',
  es: 'es-ES',
  da: 'da-DK',
  ru: 'ru-RU',
  pl: 'pl-PL',
  ko: 'ko-KR',
  ar: 'ar',
  cs: 'cs-CZ',
});

function language(value) {
  return Object.hasOwn(tags, value) ? value : 'en';
}

function catalog(value) {
  // Only allow listed languages in module paths. Node caches each catalog on first use.
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(`../locales/${language(value)}.json`);
}

module.exports = { language, catalog, tags };
