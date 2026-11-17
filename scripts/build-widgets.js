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
