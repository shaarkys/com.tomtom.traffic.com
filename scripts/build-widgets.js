'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Widget assets are served in separate scopes by Homey. Keep one UI source and
// copy the bundle into each widget instead of relying on cross-widget URLs.
const root = path.resolve(__dirname, '..');
for (const layout of ['overview', 'status']) {
  const directory = path.join(root, 'widgets', `route-${layout}`, 'public');
  fs.mkdirSync(directory, { recursive: true });
  for (const name of ['index.html', 'widget.css', 'widget.js']) {
    const source = fs.readFileSync(path.join(root, 'widget-ui', name), 'utf8');
    fs.writeFileSync(path.join(directory, name), source.replace('__LAYOUT__', layout));
  }
}

// Settings can preview the original English and Czech overrides before they are saved.
// The webview has its own asset scope. Use the same catalogs as the app.
const overrides = Object.fromEntries(['en', 'cs'].map((language) => [
  language, JSON.parse(fs.readFileSync(path.join(root, 'locales', `${language}.json`), 'utf8')).settings,
]));
fs.writeFileSync(path.join(root, 'settings', 'language-overrides.json'), `${JSON.stringify(overrides, null, 2)}\n`);
