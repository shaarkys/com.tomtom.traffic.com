'use strict';

const { createHash } = require('node:crypto');

const maxDecodedPoints = 200000;
const maxMapPoints = 4096;

function decodeLeg({ encodedPolyline, encodedPolylinePrecision }, pointLimit) {
  if (typeof encodedPolyline !== 'string' || (encodedPolylinePrecision !== 5 && encodedPolylinePrecision !== 7)) return null;
  const scale = 10 ** encodedPolylinePrecision;
  let offset = 0;
  const delta = () => {
    let value = 0;
    // A longitude delta at precision 7 can exceed 32 bits after sign encoding.
    for (let shift = 0; shift <= 30 && offset < encodedPolyline.length; shift += 5) {
      const digit = encodedPolyline.charCodeAt(offset) - 63;
      offset += 1;
      if (digit < 0 || digit > 63) return null;
      value += (digit & 31) * 2 ** shift;
      if (digit < 32) return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }
    return null;
  };

  let latitude = 0;
  let longitude = 0;
  const points = [];
  while (offset < encodedPolyline.length && points.length < pointLimit) {
    const latitudeDelta = delta();
    const longitudeDelta = delta();
    if (latitudeDelta === null || longitudeDelta === null) return null;
    latitude += latitudeDelta;
    longitude += longitudeDelta;
    if (Math.abs(latitude) > 85 * scale || Math.abs(longitude) > 180 * scale) return null;
    points.push([longitude / scale, latitude / scale]);
  }
  return offset === encodedPolyline.length && points.length >= 2 ? points : null;
}

function sampleGeometry(geometry, totalPoints) {
  if (totalPoints <= maxMapPoints) return geometry;
  const endpoints = 2 * geometry.length;
  const stride = Math.ceil((totalPoints - endpoints) / (maxMapPoints - endpoints));
  let interiorPoint = 0;
  // Keep every leg endpoint so sampling cannot move charging markers or join legs.
  return geometry.map((leg) => {
    const points = [leg[0]];
    for (let i = 1; i < leg.length - 1; i += 1) {
      interiorPoint += 1;
      if (interiorPoint % stride === 0) points.push(leg[i]);
    }
    points.push(leg.at(-1));
    return points;
  });
}

function itineraryMap(legs) {
  if (!legs?.length || legs.length * 2 > maxMapPoints) return null;
  const decoded = [];
  const chargingLegs = [];
  let totalPoints = 0;
  for (const [index, leg] of legs.entries()) {
    const points = decodeLeg(leg, maxDecodedPoints - totalPoints);
    if (!points) return null;
    decoded.push(points);
    totalPoints += points.length;
    if (leg.summary.chargingInformationAtEndOfLeg != null) chargingLegs.push(index);
  }

  const geometry = sampleGeometry(decoded, totalPoints);
  const geometryRevision = createHash('sha256').update(JSON.stringify(geometry)).digest('hex');
  const mapRevision = createHash('sha256').update(JSON.stringify([geometryRevision, chargingLegs])).digest('hex');
  return {
    geometry, geometryRevision, mapRevision, chargingLegs,
  };
}

module.exports = { itineraryMap };
