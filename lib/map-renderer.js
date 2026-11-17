'use strict';

const { PNG } = require('pngjs');
const TrafficError = require('./errors');

const WIDTH = 640;
const HEIGHT = 400;
const FOOTER = 28;
// Static Image v1 uses a 512-pixel world at zoom 0 (verified against a live route).
const WORLD_SIZE = 512;
const WHITE = [255, 255, 255, 255];
const INK = [32, 45, 60, 255];
// Small original bitmap glyphs keep rendering portable (no native font/canvas dependency).
const FONT = {
  A: '01110/10001/10001/11111/10001/10001/10001',
  B: '11110/10001/10001/11110/10001/10001/11110',
  C: '01111/10000/10000/10000/10000/10000/01111',
  D: '11110/10001/10001/10001/10001/10001/11110',
  E: '11111/10000/10000/11110/10000/10000/11111',
  F: '11111/10000/10000/11110/10000/10000/10000',
  G: '01111/10000/10000/10111/10001/10001/01111',
  H: '10001/10001/10001/11111/10001/10001/10001',
  I: '11111/00100/00100/00100/00100/00100/11111',
  J: '00111/00010/00010/00010/10010/10010/01100',
  K: '10001/10010/10100/11000/10100/10010/10001',
  L: '10000/10000/10000/10000/10000/10000/11111',
  M: '10001/11011/10101/10101/10001/10001/10001',
  N: '10001/11001/10101/10011/10001/10001/10001',
  O: '01110/10001/10001/10001/10001/10001/01110',
  P: '11110/10001/10001/11110/10000/10000/10000',
  Q: '01110/10001/10001/10001/10101/10010/01101',
  R: '11110/10001/10001/11110/10100/10010/10001',
  S: '01111/10000/10000/01110/00001/00001/11110',
  T: '11111/00100/00100/00100/00100/00100/00100',
  U: '10001/10001/10001/10001/10001/10001/01110',
  V: '10001/10001/10001/10001/10001/01010/00100',
  W: '10001/10001/10001/10101/10101/11011/10001',
  X: '10001/10001/01010/00100/01010/10001/10001',
  Y: '10001/10001/01010/00100/00100/00100/00100',
  Z: '11111/00001/00010/00100/01000/10000/11111',
  '©': '01110/10001/10111/10101/10111/10001/01110',
  '-': '00000/00000/00000/11111/00000/00000/00000',
};

function pixel(image, x, y, color) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  image.data.set(color, (y * image.width + x) * 4);
}

function text(image, value, x, y, scale = 2, color = INK) {
  for (const character of value.toUpperCase()) {
    const left = x;
    if (character !== ' ' && !FONT[character]) throw new TrafficError('UNSUPPORTED_MAP_CAPTION');
    (FONT[character] || '').split('/').forEach((row, r) => [...row].forEach((bit, c) => {
      if (bit === '1') for (let dy = 0; dy < scale; dy += 1) for (let dx = 0; dx < scale; dx += 1) pixel(image, left + c * scale + dx, y + r * scale + dy, color);
    }));
    x += 6 * scale;
  }
}

function disc(image, x, y, radius, color) {
  for (let py = Math.floor(y - radius); py <= Math.ceil(y + radius); py += 1) {
    for (let px = Math.floor(x - radius); px <= Math.ceil(x + radius); px += 1) {
      if ((px - x) ** 2 + (py - y) ** 2 <= radius ** 2) pixel(image, px, py, color);
    }
  }
}

function mercator([lon, lat]) {
  return [(lon + 180) / 360, (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2];
}

function plan(geometry) {
  if (!Array.isArray(geometry) || !geometry.length || geometry.some((leg) => !Array.isArray(leg) || !leg.length)) throw new TrafficError('MAP_GEOMETRY_UNAVAILABLE');
  const coordinates = geometry.flat();
  const invalid = coordinates.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 85);
  if (coordinates.length < 2 || coordinates.length > 50000 || invalid) throw new TrafficError('MAP_GEOMETRY_UNAVAILABLE');
  const projected = coordinates.map(mercator);
  let minX = 1; let minY = 1; let maxX = 0; let maxY = 0;
  for (const [x, y] of projected) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  // Avoid a misleading line across the world for dateline-spanning routes.
  if (maxX - minX > 0.5) throw new TrafficError('MAP_DATELINE_UNSUPPORTED');
  const fit = Math.min((WIDTH - 80) / (WORLD_SIZE * Math.max(maxX - minX, 1e-9)), (HEIGHT - 80) / (WORLD_SIZE * Math.max(maxY - minY, 1e-9)));
  const zoom = Math.max(0, Math.min(18, Math.floor(Math.log2(fit))));
  const centerX = (minX + maxX) / 2; const centerY = (minY + maxY) / 2;
  const world = WORLD_SIZE * 2 ** zoom;
  return {
    width: WIDTH,
    height: HEIGHT,
    zoom,
    center: [centerX * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * centerY))) * 180) / Math.PI],
    lines: geometry.map((leg) => leg.map((p) => {
      const [x, y] = mercator(p); return [(x - centerX) * world + WIDTH / 2, (y - centerY) * world + HEIGHT / 2];
    })),
  };
}

function render(bytes, view, caption) {
  // Check dimensions before decoding, to bound memory even for a malicious PNG.
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)
    || bytes.readUInt32BE(16) !== WIDTH || bytes.readUInt32BE(20) !== HEIGHT) throw new TrafficError('INVALID_MAP_IMAGE');
  let background;
  try {
    background = PNG.sync.read(bytes);
  } catch {
    throw new TrafficError('INVALID_MAP_IMAGE');
  }
  const image = new PNG({ width: WIDTH, height: HEIGHT + FOOTER });
  image.data.fill(255);
  background.data.copy(image.data);
  let work = 0;
  for (const [radius, color] of [[5, WHITE], [3, [25, 101, 220, 255]]]) {
    for (const line of view.lines) {
      for (let i = 1; i < line.length; i += 1) {
        const [x1, y1] = line[i - 1]; const [x2, y2] = line[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1)));
        work += steps;
        if (work > 200000) throw new TrafficError('MAP_PATH_TOO_COMPLEX');
        for (let j = 0; j <= steps; j += 1) disc(image, x1 + ((x2 - x1) * j) / steps, y1 + ((y2 - y1) * j) / steps, radius, color);
      }
    }
  }
  const first = view.lines[0][0]; const last = view.lines.at(-1).at(-1);
  for (const [point, label, color] of [[first, 'A', [0, 118, 80, 255]], [last, 'B', [196, 42, 51, 255]]]) {
    disc(image, point[0], point[1], 14, WHITE); disc(image, point[0], point[1], 12, color);
    text(image, label, Math.round(point[0]) - 5, Math.round(point[1]) - 7, 2, WHITE);
  }
  if (caption.length > 40) throw new TrafficError('UNSUPPORTED_MAP_CAPTION');
  text(image, 'A - START   B - END', 10, HEIGHT + 8, 1);
  text(image, caption, WIDTH - caption.length * 12 - 12, HEIGHT + 7);
  return PNG.sync.write(image);
}

function placeholder(message = 'WAITING FOR ROUTE') {
  const image = new PNG({ width: WIDTH, height: HEIGHT + FOOTER });
  image.data.fill(245);
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
  text(image, message, Math.max(10, Math.round((WIDTH - message.length * 12) / 2)), 195);
  return PNG.sync.write(image);
}

module.exports = {
  plan, render, placeholder, WIDTH, HEIGHT,
};
