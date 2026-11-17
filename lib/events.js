'use strict';

const RANK = { minor: 1, moderate: 2, major: 3 };

class IncidentEvents {
  constructor() {
    this.known = new Map(); this.ready = false;
  }

  observe(snapshot) {
    if (!snapshot.incidentComplete || snapshot.incidentIdentityComplete === false) return [];
    const events = [];
    const now = snapshot.observedAt;
    const present = new Set();
    snapshot.incidents.filter((i) => i.id).forEach((incident) => {
      present.add(incident.id);
      const old = this.known.get(incident.id);
      let event;
      if (this.ready && !old) event = 'new';
      else if (old?.absent) event = 'became_relevant';
      else if (old && RANK[old.incident.severity] && RANK[incident.severity] > RANK[old.incident.severity] && now - old.emittedAt >= 600000) event = 'severity_increased';
      if (event) events.push({ event, incident });
      this.known.set(incident.id, {
        incident, seenAt: now, missing: 0, emittedAt: event ? now : old?.emittedAt || 0,
      });
    });
    for (const [id, old] of this.known) {
      if (present.has(id) || old.absent) continue;
      old.missing += 1;
      const changed = this.geometry && snapshot.geometryRevision && this.geometry !== snapshot.geometryRevision;
      if (changed || (old.missing >= 2 && now - old.seenAt >= 600000)) {
        old.absent = true;
        events.push({ event: changed ? 'no_longer_relevant' : 'no_longer_observed', incident: old.incident });
      }
      if (now - old.seenAt > 86400000) this.known.delete(id);
    }
    while (this.known.size > 500) this.known.delete(this.known.keys().next().value);
    this.geometry = snapshot.geometryRevision;
    this.ready = true;
    return events;
  }
}

module.exports = IncidentEvents;
