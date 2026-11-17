# Homey Traffic & Travel Time — architecture proposal

Research date: 2026-11-16. Status: **approved design baseline**. For the implemented behavior, subsequent user-requested changes, enabled Insights and actual verification, read [IMPLEMENTATION.md](IMPLEMENTATION.md). This report retains the original proposal for design context.

Recommend a hybrid: one Homey device per directional monitored route, plus app-level Advanced Flow actions for ad-hoc journeys. Both use one Orbis REST client, request queue, cache and budget ledger. Retain JavaScript, SDK v3 and Homey Compose. Start without new production dependencies.

Supporting evidence is in [API research](API_RESEARCH.md) and the [reference integration review](REFERENCE_REVIEW.md). Provider facts and SDK findings are separated there from the engineering policies proposed below.

## A. Workspace assessment

| Item | Observed state |
|---|---|
| Root | `C:\Users\breti\Documents\GitHub\com.tomtom.traffic.com` |
| Identity | `com.tomtom.traffic.com`, app/package version `1.0.0` |
| Manifest | SDK 3, Node.js runtime, local platform, compatibility `>=12.4.0`, no permissions |
| Source of truth | `.homeycompose/app.json`; root `app.json` is generated |
| Runtime source | `app.js`: scaffold `Homey.App` with initialization log only |
| Other scaffold | Empty driver structure, `locales/en.json`, default SVG, README.txt, GPLv3 LICENSE, contribution/security documentation |
| Dependencies installed | Development only: `homey-apps-sdk-v3-types@1.8.4` through `@types/homey`, ESLint 8.57.1, Athom config 4.0.2 |
| Tooling | npm; `npm run lint`; Homey CLI 4.6.3; local Node 24.15.0. Local Node does not establish Homey's runtime version |
| Tests/build | No application tests or separate build script; CLI handles Compose. Existing tsconfig does not justify introducing TypeScript |
| Missing | API client, route driver, custom capabilities, Flow definitions, pairing/settings UI, scheduler, budgets, localization, tests and App Store images |
| Reusable code | No existing application utilities beyond the scaffold |

`AGENTS.md` was inspected. Keep Compose authoritative, preserve IDs, use supported Homey APIs, validate generated output, and obtain authorization before physical-device testing or publication. This phase changes documentation only. Existing untracked `.homeyignore` and `.ignore` are user work and remain untouched.

Graft is installed and was used: `graft map`, a targeted `graft ask ... --source`, and `graft check`. The map contains the scaffold's single JavaScript file and initialization symbol. Direct source and Compose inspection confirmed it. Graft does not index `.homeycompose`; it is navigation assistance, not SDK or runtime evidence. No graph rebuild is needed for this documentation phase.

No Homey Developer MCP tools were exposed in this session. The ordinary Homey connector is not a substitute for developer build/crash APIs. No physical Homey or published build was queried.

## B. External API decision

Use Orbis Routing v3, Geocoding v2, optional Places Discover v3 and Traffic Incident Details v2. The [endpoint comparison, fields, pricing snapshot and limitations](API_RESEARCH.md) are authoritative inputs to implementation. Reference projects use legacy endpoints and cannot supply an Orbis parser unchanged.

Routing returns the journey estimate and route-associated traffic sections. Slower Incident Details enrichment adds descriptions and road information when a verified event-ID join is available. Do not call Traffic Flow, map tiles, historical analytics, or a second routing provider in MVP. Do not infer no-traffic/historical timing fields absent from the selected contract.

Recommend minimum Homey **12.9.0** before using native Node 22 fetch/AbortController. The existing minimum remains unchanged during research. Keeping 12.4.0 instead requires a separately verified older-runtime HTTP implementation. [Homey Node 22 upgrade](https://apps.developer.homey.app/upgrade-guides/node-22).

## C. Reference assessment

The [pinned source review](REFERENCE_REVIEW.md) evaluates both requested projects, their actual MIT license files, selected dependencies, recent fixes and adoption decisions.

Use the comprehensive integration's separation of routing, enrichment and quota policy as inspiration. Use the smaller integration's failure tests and unresolved-location fix as regression scenarios. Independently implement Homey lifecycle, Flow and persistence; do not import HA coordinators, Python dependencies, frontend assets, legacy incident-ID transformations or first-result geocoding.

No code has been copied or translated. Create `THIRD_PARTY_REFERENCES.md` and include notices if implementation later adopts protected source or materially adapted algorithms.

## D. Device architecture decision

| Model | Benefits | Limitations | Decision |
|---|---|---|---|
| Destination device | Familiar place names | Duration belongs to an origin, direction and options; dynamic origins overwrite incomparable state/history | Reject as route-state model |
| Directional route device | Stable journey semantics; native tags, settings and device Flows; possible Insights | Reverse commute is another device; ad-hoc queries are cumbersome | Persistent monitoring model |
| Central TomTom device | One device | One capability value cannot represent concurrent routes; custom route UI and history needed | Reject |
| App-only Flows | No pairing for ad-hoc requests; execution-scoped results | Token-returning actions are Advanced Flow only; lacks native monitored-device state/history | Dynamic-query model |
| Hybrid | Native monitored routes plus independent dynamic queries; shared requests | Two thin entry points must share policy | **Recommended** |

Driver ID: `route`, device class: `sensor`, cloud connectivity through TomTom. Device `data.id` is a generated UUID, never a hash of coordinates or a route name. A→B and B→A are separate devices and separate request keys. Pairing may offer “also create return journey”; it creates a second UUID and asks for its schedule. It does not double polling invisibly.

```mermaid
flowchart TD
  Pair[Pairing and repair] --> Locations[Location resolver]
  Dynamic[Advanced Flow query] --> Locations
  Device[Route device] --> Scheduler[Shared scheduler]
  Locations --> Routes[Route service]
  Scheduler --> Routes
  Routes --> Cache[Cache and in-flight sharing]
  Cache --> Queue[Queue and per-product budget]
  Queue --> Client[Orbis REST client]
  Client --> Provider[TomTom APIs]
  Routes --> Events[Incident and threshold state]
  Routes --> Result[Per-execution Flow results]
  Events --> Device
  Device --> Tags[Capabilities and device Flow tokens]
```

### First route and later edits

1. Open the app's settings, enter a personal API key, choose English/Czech summaries and review local request caps. Never display the stored key back in full.
2. Add a Route device. Select Home, a saved location, coordinates, an address or POI mode for each endpoint. Home uses Homey's configured location and its explicit permission; it is not live phone GPS.
3. Submit searches and confirm candidates with locality and coordinates. A city centroid is offered as a city-level choice, not an exact street address. Save useful locations optionally. The proposed Home input requires adding the documented `homey:manager:geolocation` permission during implementation; it is not present in the scaffold today.
4. Choose car, fastest/live routing; optional avoid toll roads, motorways and ferries. MVP excludes waypoints, alternate modes and planned arrival/departure controls.
5. Test the route through the budgeted client. Show duration, delay, distance, resolution labels and incident-data status. Show a partial result if details fail; do not imply that zero incidents were found.
6. Choose manual updates or accept a schedule. Presets: weekday morning 06:30–09:00, afternoon 15:00–18:30, or all-day. Preview aggregate monthly usage across existing routes before saving. Monitoring initially remains off until a schedule is accepted.
7. Create the device. Return journey is optional and reviewed separately. The first valid observation establishes the event baseline without sending “new incident” or threshold-crossed notifications.

Native device settings contain `monitoring_enabled`, `routing_interval_minutes`, `details_enabled`, `details_interval_minutes`, weekday switches, two start/end window pairs, `all_day`, `avoid_tolls`, `avoid_motorways`, `avoid_ferries`, `summary_style`. Validate schedules and budget forecast together. Use repair/custom configuration for candidate-confirmed endpoint edits; retain device UUID and Flow references. `onRepair(session, device)` exists in the installed Driver declaration. UI behavior still needs a Homey test.

Changing endpoints or route options increments `configRevision`, cancels that device's subscriptions to old work, clears old visible route values, invalidates its incident/threshold baseline, and requests a new observation. Changing only a label or schedule does not discard the route identity. Never allow a late old response to update the edited device. Home-location or referenced saved-location changes also invalidate affected routes; resolve fresh coordinates before calculating again.

An edit changes the meaning of subsequent historical samples. If Insights is later permitted, explain that older samples describe the previous configuration; do not delete history automatically or pretend all samples remain comparable.

## E. Flow card specification

### Common contracts

All IDs below are proposed public interfaces, to be frozen when implemented. Device arguments are named `device`, type `device`, filtered by `driver_id=route`. “Both” means Standard and Advanced Flow. Conditions never make API requests. Device capability tags can contain last-known values; use freshness conditions before relying on those tags.

Homey text arguments accept compatible tags; autocomplete yields selected objects. Action cards declaring output tokens are Advanced Flow only. Results must be returned by their own action listener, never written to a global “Last Route” token. [Arguments](https://apps.developer.homey.app/the-basics/flow/arguments), [result tokens](https://apps.developer.homey.app/the-basics/flow/tokens).

Token bundles below expand to exact token declarations in each indicated card. Homey token types are `number`, `string` and `boolean` here; structured data travels as a bounded JSON string.

| Bundle | Exact tokens and types |
|---|---|
| R: route result | `origin:string`, `destination:string`, `resolved_origin:string`, `resolved_destination:string`, `travel_time_minutes:number`, `traffic_delay_minutes:number`, `distance_km:number`, `estimated_arrival:string` (ISO 8601), `traffic_summary:string`, `is_cached:boolean`, `data_age_seconds:number`, `data_status:string` |
| I: incident snapshot | `incident_count:number`, `severe_incident_count:number`, `has_accident:boolean`, `has_road_closure:boolean`, `has_traffic_jam:boolean`, `incident_summary:string`, `incidents_json:string`, `incidents_truncated:boolean`, `data_age_seconds:number`, `data_status:string` |
| E: incident event | `incident_id:string`, `incident_type:string`, `incident_severity:string`, `incident_relevance:string`, `incident_event:string`, `incident_summary:string`, `route_name:string`, `observed_at:string` |
| S: service transition | `service:string`, `previous_status:string`, `status:string`, `reason:string`, `last_success_at:string` (empty if never), `data_age_seconds:number` (-1 only for never-observed age, explicitly documented) |

R requires fresh, validated duration, reported delay, distance and arrival time. If one is missing, an R-returning action throws `INCOMPLETE_ROUTE_RESULT`; it does not manufacture a numeric zero. A device may still display the valid individual values with partial status. Details enrichment is optional to R: its failure changes summary/status but does not destroy valid routing metrics. R's `data_status` is `fresh` or `partial` (routing complete, incident information unavailable/partial). No stale R result is returned.

I requires a fresh and complete section-derived incident snapshot with all fields needed for its numeric/boolean tokens known. If categories/severity are incomplete, a typed `INCOMPLETE_INCIDENT_RESULT` explains why counts cannot be returned. Details descriptions may be absent: generated category labels then suffice. `severe` means provider `major`, not inferred from a closure or an unknown severity. Zero is returned only for an explicitly known empty set.

| ID / display title | Kind, scope, availability | Arguments beyond `device` | Outputs | Source, cache/API behavior and semantics |
|---|---|---|---|---|
| `route_updated` — Route information was updated | WHEN, device, Both | None | R | Once after a new complete routing sample is committed; includes unchanged metrics. A cache read alone does not trigger it; first valid sample may trigger it |
| `route_value_crossed` — Route value crossed a threshold | WHEN, device, Both | `metric:dropdown` travel_time/delay; `direction:dropdown` above/below; `threshold:number` minutes | R plus `metric:string`, `direction:string`, `threshold:number`, `previous_value:number`, `current_value:number` | Edge detection over fresh samples, per distinct argument tuple; no request and no initialization notification |
| `route_incident_event` — A route incident changed | WHEN, device, Both | `event:dropdown` new/became_relevant/severity_increased/no_longer_relevant/no_longer_observed; `category:dropdown` all or normalized category | E | State-machine events only; filters in run listener. No “confirmed cleared” option in MVP |
| `route_status_changed` — Route data status changed | WHEN, device, Both | `service:dropdown` routing/incidents/details; `transition:dropdown` any/stale/unavailable/recovered | S | Edge only, no request. Recovered means unsuccessful/stale/unknown → fresh, excluding first initialization |
| `route_value_compare` — Route value is above/below a limit | AND, device, Both | `metric:dropdown` travel_time/delay; `operator:dropdown` greater/less; `minutes:number` | None | Fresh cached metric, strict comparison; missing/stale value throws, including inverted use |
| `route_has_incident` — Route has matching incidents | AND, device, Both | `category:dropdown` all or category; `minimum_severity:dropdown` any/moderate/major; `minimum_count:number` integer ≥1 | None | Fresh confirmed-on-route snapshot. Unknown relevant categories/severities throw when they could change the answer; no request |
| `route_data_fresh` — Route data is fresh | AND, device, Both | `service:dropdown` routing/incidents/details; `max_age_minutes:number` >0 | None | Returns false for missing, failed, incomplete or older state. User-supplied age can tighten, not relax, service freshness limit |
| `route_monitoring_enabled` — Route monitoring is enabled | AND, device, Both | None | None | Reads monitoring setting; true does not mean currently inside a schedule or unblocked by quota |
| `route_refresh` — Refresh route information | THEN, device, Both | None | None | Waits for budgeted fresh routing; bypasses completed cache but joins compatible in-flight request. Details obey own cadence; partial-details result is not a routing failure |
| `route_set_monitoring` — Set route monitoring | THEN, device, Both | `enabled:dropdown` enabled/disabled | None | Updates validated setting; enabling honors schedule/budget and does not force a paid request outside its window |
| `route_get_snapshot` — Get current route information | THEN, device, Advanced only | `style:dropdown` short/standard/detailed | R | Cached-only, recomputes text locally. Throws if routing is stale or incomplete; user chains refresh first when needed |
| `route_get_incidents` — Get current route incidents | THEN, device, Advanced only | None | I | Cached-only; requires fresh incident state. Descriptions disclose older enrichment. No hidden API calls |
| `calculate_route` — Calculate a route between locations | THEN, app, Advanced only | `origin:text`, `destination:text`, `details:dropdown` basic/enriched, `style:dropdown` short/standard/detailed | R | Resolve inputs; share fresh ≤60-second routing cache/in-flight request, otherwise budgeted API. Enriched mode adds at most one Details batch; no device created |
| `calculate_saved_route` — Calculate a route between saved locations | THEN, app, Advanced only | `origin:autocomplete`, `destination:autocomplete`, `details:dropdown` basic/enriched, `style:dropdown` short/standard/detailed | R | Selected objects carry stable saved IDs; resolve current entry at execution, then identical query path. Listing choices is local, not provider autocomplete |

Dynamic cards use the app's explicit default routing preferences (car/fast/live, no avoids unless configured). Device cards use device-specific preferences. Neither silently inherits the last queried device. Dynamic incident JSON is deferred: R supplies an accurate summary without nullable numeric incident tokens; a future separately versioned card can return an incident bundle after its completeness contract is proven.

### Input and summary rules

`calculate_route` accepts trimmed Unicode addresses/cities, decimal `latitude,longitude`, `home`, `saved:<uuid>`, or `poi:<query>`. Invalid coordinate-looking input fails validation instead of becoming an address search. Latitude is [-90,90], longitude [-180,180], both finite; accept decimal dots and surrounding whitespace, reject altitude, NaN, mixed decimal commas and extra components. Provider GeoJSON uses longitude first: convert exactly once at the client boundary. Do not round all inputs to a coarse geocache cell.

Two separate numeric GPS tags can be inserted in one text argument as `[latitude],[longitude]`. A combined coordinate tag works directly. Do not read other apps' devices or assume a live GPS provider. Empty/unavailable tags fail before any API request. Home or saved-ID failures do not silently become geocoding queries. Bound input to 512 characters. POI lookup is explicit rather than a cost-increasing fallback after failed geocoding.

Pairing requires confirmation of search results. Dynamic queries use a still-valid confirmed mapping or the strict unambiguous-address policy in [API research §3](API_RESEARCH.md#3-location-resolution); otherwise return `AMBIGUOUS_LOCATION` with guidance to use a saved location or coordinates. Never silently select the first of multiple candidates.

Format from normalized state, not from raw provider prose alone. Styles: short ≤160 characters, standard ≤400, detailed ≤1,000; incident-only uses the I action. Use code-point-safe truncation, localized category phrases and deterministic priority (closures/accidents, then severity/delay). Do not translate provider descriptions through an external AI service. Example Czech short output: `Brno: 32 min, +8 min, kolona na I/43.` If incidents are unknown, say so; do not say “clear roads”. ETA is anchored to observation/departure time, never silently refreshed when reading an old cached estimate.

`incidents_json` is schema version 1, max 8 KiB UTF-8 and max 20 entries; include total known count, returned count, `truncated`, observation time, relevance and optional-field nulls. Deterministically sort highest priority first. Omit raw provider payloads, geometry, keys and user coordinates. Apply whole-object truncation so JSON remains valid. Distribution of provider-derived tokens remains subject to the licensing gate.

### Threshold and event behavior

Use `FlowCardTriggerDevice.getArgumentValues(device)` to discover configured threshold tuples, and the trigger's run listener to compare the emitted tuple with its arguments. The API returns argument objects, not stable Flow IDs. Canonicalize `(metric,direction,threshold)`; identical cards share one detector and each matching Flow executes. Refresh tuple state after card-configuration changes; new tuples start with a baseline. [Device trigger API](https://apps-sdk-v3.developer.homey.app/FlowCardTriggerDevice.html).

For above T: start armed only after observing value ≤T; crossing to >T emits once. Rearm after ≤T−1 minute. Below T is symmetric, rearming at ≥T+1. Require two fresh samples in the rearm band, then apply a 10-minute per-tuple cooldown; suppress crossings during cooldown without queuing delayed notifications. A new event needs another rearm. Stale/failed observations do not count as rearm samples. Keep full seconds internally and compare before display rounding. Startup and changed route configuration establish a baseline, never synthesize a crossing.

Do not add custom duplicates of standard `measure_distance` capability cards. Custom numeric capability change cards can be added later only if distinct from `route_updated` and threshold semantics; if declared with Homey's `_changed` convention, Homey invokes them automatically. Do not dispatch them twice. [Flow capability behavior](https://apps.developer.homey.app/the-basics/flow).

Standard Flow users have device triggers, conditions, capability tags and the refresh/monitor actions. General dynamic result queries require Advanced Flow. An asynchronous Standard Flow request/result bridge is deferred because correlation and expiry add substantial complexity.

## F. Capability specification

Core device capabilities are read-only. Default tags remain available, with freshness/status documentation. Values below are current or explicitly last-known; unavailable metrics must never become zero.

| ID | Type/unit; standard/custom | Source and update | Missing/stale behavior | Insights proposal |
|---|---|---|---|---|
| `measure_travel_time` | number/min; custom sensor | `summary.travelDurationInSeconds / 60`; fresh accepted sample, display 1 decimal | Null before first value; retain last-known on failure, expose stale status | Numeric candidate, disabled until retention rights established |
| `measure_traffic_delay` | number/min; custom sensor | Provider `trafficDelayDurationInSeconds / 60` only | Missing remains unknown; do not substitute route-baseline subtraction | Numeric candidate, same gate |
| `measure_distance` | number/m; **standard sensor** | `summary.lengthInMeters` | Null initially, last-known on outage; clear on configuration change | Disable initially; route changes make history hard to compare |
| `measure_route_incidents` | number/count; custom sensor, integer | Distinct confirmed-on-route events from a complete fresh section snapshot | Never write zero for missing/incomplete sections; retain old value with incident status unknown | Technically numeric, disabled initially |
| `traffic_summary` | string; custom sensor | Standard-style localized summary generated from normalized state | Update wording when stale/unknown; do not retain a “no incidents” assertion after failure | No Insights |
| `traffic_data_status` | enum; custom sensor | `initializing`, `fresh`, `partial`, `stale`, `paused`, `quota_limited`, `unavailable` | Explicit aggregate status, never inferred from numeric values | No Insights |
| `traffic_last_update` | string; custom sensor | Last successful routing observation as ISO 8601; local display in custom UI | Empty initially; preserve timestamp on failures | No Insights |

The installed Homey library defines `measure_distance` in **meters**, minimum compatibility 12.2.0. Do not redefine its units as kilometres; `distance_km` tokens explicitly divide by 1,000. [Homey capabilities](https://apps.developer.homey.app/the-basics/devices/capabilities).

Per-service freshness lives internally and in explicit Flow outputs/conditions; the aggregate tag cannot describe every independent product failure. Precedence: missing valid configuration/auth → unavailable; quota block → quota_limited; monitoring intentionally stopped/outside window → paused; no observation → initializing; stale routing → stale; routing valid but incidents/details incomplete → partial; otherwise fresh. Paused can still hold fresh cached data; freshness conditions inspect the timestamps independently.

Do not re-publish old numeric values as new samples. On configuration change clear old values, increment revision and update status before accepting new results. Homey capability writes are separate asynchronous operations, not a multi-field transaction: serialize them, retain one immutable internal snapshot, then emit custom triggers with that snapshot's tokens after writes finish. Explicit cached actions read the internal snapshot, avoiding partially updated capability tags.

Optional later capabilities: ETA, severe count, accident/closure flags and severity aggregate. Defer them to avoid excess tags and uncertain null/unknown boolean semantics. No baseline/historical duration capability until the chosen endpoint explicitly supports it. Units stay minutes/meters internally exposed; summaries can choose km/mi using locale-aware formatting.

## G. Data models and responsibilities

### Proposed files

These paths are a plan, not existing files. Keep pure helpers independent of Homey and avoid a framework or dependency-injection container.

| Path | Responsibility |
|---|---|
| `app.js` | Own shared services; register app cards once; settings changes and shutdown |
| `lib/tomtom-client.js` | Endpoint-specific requests, bounded responses, typed safe errors, Orbis mapping |
| `lib/request-manager.js` | FIFO/fair priority queue, product budgets, pacing, retries and in-flight ownership |
| `lib/locations.js` | Input validation, confirmed candidates, saved references, geocoding cache |
| `lib/routes.js` | Canonical query keys, immutable result snapshots, routing cache and service orchestration |
| `lib/incidents.js` | Category mapping, relevance evidence and bounded lifecycle state |
| `lib/scheduler.js` | One shared next-due timer, route schedules, jitter and freshness deadlines |
| `lib/flow.js` | Card registration, cached conditions, token mapping and threshold tuples |
| `lib/summary.js` | English/Czech templates, units, bounded text and JSON formatting |
| `drivers/route/driver.js`, `device.js` | Pair/repair handlers; device lifecycle and capability projection |
| `drivers/route/driver.compose.json`, `driver.settings.compose.json`, `pair/`, `repair/` | Native manifest/settings and custom candidate confirmation screens |
| `.homeycompose/capabilities/`, `.homeycompose/flow/` | Stable custom definitions; regenerate root manifest through CLI |
| `settings/index.html`, `locales/en.json` and custom-view language resources | Key, budgets, saved locations and supported language UI |
| `test/`, `test/fixtures/` | Pure unit tests, fake transport/clock, synthetic contract fixtures |

### Models

| Model | Fields and invariants |
|---|---|
| Location | `{id?, kind, input?, label, latitude, longitude, source, confirmedAt?, resolvedAt?, expiresAt?, language, biasContext}`. Source distinguishes user, Homey and provider data. Saved UUID is stable; provider place ID is metadata, not identity |
| RouteConfig v1 | `{schemaVersion:1, routeId, configRevision, originRef, destinationRef, options, monitoring, schedule, detailsEnabled, summaryStyle}`. Directed endpoints and fixed options define requested journey |
| RouteSnapshot | `{configRevision, requestKey, observedAt, departureAt, arrivalAt?, travelSeconds?, trafficDelaySeconds?, distanceMeters?, geometry?, geometryRevision, routingStatus, incidentStatus, detailsStatus, incidents, warnings}`. Missing values are null/unknown, not zero |
| Incident | `{provider:'tomtom-orbis', providerId?, fallbackFingerprint?, category, rawCategory?, severity, description?, roadNumbers?, direction?, geometry?, startTime?, endTime?, delaySeconds?, lengthMeters?, relevance, evidence, firstSeenAt, lastSeenAt, lastChangedAt, detailsObservedAt?, lifecycle}`. Optional dates/direction/delay are never promised |
| ServiceState | `{status, lastAttemptAt, lastSuccessAt, errorCode?, retryAt?, completeness, ageLimitSeconds}`. Separate routing, sections/incidents and details |
| BudgetLedger v1 | Per product: period definition, counts, background counts, rolling dated buckets, last reset, reserve, blocked reason. App-wide, not per-device or reset on key change |
| EventState v1 | Minimal incident identifiers/fingerprints, relevant state, last emitted transition/cooldown and threshold tuple state; bounded, revision-scoped, subject to retention permission |

Configured journey, current recommended geometry and previous geometry are distinct. `geometryRevision` changes when the normalized route path changes; it does not change device identity or imply a user configuration edit. A fastest route is not a fixed preferred road. Fixed-waypoint preferred routes are outside MVP. Preserve the previous route association briefly for transition explanation, not an unlicensed permanent path history.

### Incident relevance and lifecycle

Primary evidence is membership in the provider's selected-route traffic sections, with valid path indices where supplied. Detailed records enrich that event only after the exact cross-service ID contract is verified. Deduplicate repeated sections for one event; do not add incident delays together to replace the summary delay.

| Relevance | Meaning and allowed use |
|---|---|
| `confirmed_on_route` | Provider associates the event with the current calculated route; eligible for default counts and incident events |
| `likely_relevant` | Future optional spatial match with road/direction corroboration; disclose uncertainty, exclude from confirmed counts |
| `nearby` | Spatial proximity only; no proof of impact |
| `not_relevant` | Evidence excludes it from the current journey, including a newly avoided segment |
| `unknown` | Insufficient/missing evidence or failed retrieval; not equivalent to not relevant |

MVP does not query a whole route bbox every routing tick. If ID lookup is unavailable, retain section-derived basic monitoring; richer bbox mode needs a separate validated design. A future matcher can use local projected point-to-segment distance, road IDs/numbers and direction as filters. Crossings, parallel roads, service roads and opposite carriageways can still be ambiguous; do not upgrade proximity to confirmed impact. A small tested helper is enough for coarse proximity, but no geometric library can restore missing road topology. Antimeridian/high-latitude handling must be explicit before exposing area matching.

Use exact provider ID when stable. A fallback fingerprint combines category, road, rounded event location and start time only for bounded deduplication; it is not a cross-API ID or a clearance guarantee. Provider ID churn can split one event, and a reused location can contain different events. Without reliable identity, suppress ambiguous “new” events or label them as uncertain rather than promise perfect deduplication.

| Observation | State transition / notification |
|---|---|
| First complete observation after pairing, restart without valid state, or configuration edit | Establish baseline, no new/severity/threshold notification |
| Unseen stable event joins confirmed current route after baseline | `new`, once |
| Known off-route event becomes confirmed on current route | `became_relevant`, once; not also new |
| Same ID changes unknown → known severity | Update metadata; not automatically worsening |
| Same ID minor → moderate → major on a fresh comparable source | `severity_increased`; 10-minute per-event cooldown, one event per new level |
| Geometry changes and previously confirmed event no longer belongs to returned route | `no_longer_relevant` after the valid new route confirms this; reason `route_changed`. Keep prior observation, clearance unknown |
| Event absent from two complete successful observations of comparable unchanged route, spanning ≥10 minutes | `no_longer_observed`; not cleared. Failed/partial polls do not count |
| API failure, malformed sections, budget pause or stale cache | Keep identity state; mark observation unknown; no disappearance/clearance event |
| Provider estimated end time passes | No automatic cleared event |

If both geometry and incident membership change, prefer the route-change explanation over disappearance. A closure on the former road may still be active even while the detour has its own incidents. Retain an “original route event, current status unknown” marker within the permitted TTL; optional ID rechecks share the details budget. If retention rights or IDs do not support this, explain uncertainty rather than claim continuous tracking. **Confirmed clearance is not offered in MVP** because the inspected contract does not establish authoritative clearance evidence.

### Requests, cache and scheduling

Canonical request keys include endpoint/API generation, credential generation (not secret), directed coordinates at retained precision, route options, departure semantics, language and requested detail level. Geocode keys also include bias, country/type filters and confirmation context. Different directions/options never collide. Dynamic `now` queries can share a route observed within 60 seconds; arbitrary future time queries are deferred. Details cache key includes exact event ID, language and requested fields.

Proposed maximum transient TTLs: routing 60 seconds for sharing; positive geocodes 24 hours; details 20 minutes; negative lookup at most 60 seconds. Obey stricter provider directives/contract limits. Bounded LRU: 50 routing entries, 200 geocodes, 500 detail entries, plus a total approximate byte ceiling of 5 MiB. No raw response disk cache. Monitored devices keep one normalized last-known snapshot separately, subject to the same legal review. Cache reads do not refresh observation timestamps. Old detail metadata cannot overwrite a newer section's severity.

One central queue caps 50 pending jobs and two active requests; start at most one request per second. Coalesce compatible in-flight work before quota debit. Interactive jobs have priority, but admit a waiting background job after three interactive starts to prevent starvation. Reject excess work with `BUSY`; never silently enqueue without bounds. Limit body size to 2 MiB, network attempt to 10 seconds and a user action to 30 seconds including resolution/queueing. A shared request continues while at least one consumer remains; a deleting device cannot abort another Flow's request. Results are immutable per execution, with separate consumer cancellation and revision checks.

Budget every network attempt before dispatch, including setup, manual actions and retries. Serialize reservations and app-settings updates. Persistence via settings is supported, but it is not a documented crash-atomic ledger transaction: conservatively retain debits for ambiguous failures, reconcile on startup, and disclose that power loss/external account usage prevents a zero-charge guarantee. A corrupt/unknown ledger pauses background work until the user restores an estimate; it does not silently reset to zero. A cap of zero disables that product, never means unlimited.

The background allocation is 90% of each local hard cap; interactive actions can consume the remainder but never exceed the hard cap. Also enforce a rolling 31-day cap until provider reset semantics are confirmed. Show per-product estimated usage and blocked state; do not present local estimates as TomTom billing facts.

One app timer schedules the next due route or freshness boundary, using Homey's timer APIs. Per-device jobs never overlap. On restart stagger due routes with jitter, do not replay missed ticks. Scheduling uses Homey's timezone and local weekday/time windows; half-open `[start,end)` windows, overnight windows belong to their starting weekday. All-day is explicit; equal start/end is otherwise invalid. Union overlapping windows. Spring DST skips nonexistent wall times, fall DST never creates a second sample for an already-served local slot. Store UTC due times and local slot identity; recalculate on timezone/settings changes and bound clock-jump recovery to one catch-up sample. Test Prague's two DST changes with a fake clock.

Routing freshness ceiling: `max(120 seconds, 2 × configured routing interval)`; incident sections share routing age when their requested response is complete. Details ceiling: `max(120 seconds, 2 × details interval)`. Any failed attempt marks that service unsuccessful immediately for conditions, even before its age expires; last-known UI values remain. Outside a window, no catch-up API traffic occurs; time still advances state to stale/paused as appropriate. Manual refresh is allowed outside windows, under the same budgets and rate gates.

### Persistence, lifecycle and errors

Persist user configuration, saved user-authored locations, key, ledger and schema versions in supported app/device storage. Store per-device config and revision together; validate before committing. Keep API keys app-wide, not copied into every device. Persist only minimal event/threshold state when provider terms permit; no raw descriptions, geometries or complete responses by default. If persistence is disallowed or expired, baseline silently after restart. Device capability values may themselves survive restart; the retention decision must cover these, not only explicit caches and Insights.

Use app initialization for service and app-card registration; driver initialization for shared driver handlers; device `onInit` registers its job. `onSettings` validates changes, invalidates generations and reschedules; `onDeleted` unregisters and removes device-owned state; `onUninit` detaches consumers/timers/listeners without deleting configuration. App shutdown aborts unneeded work and flushes permitted state best-effort. Do not rely on shutdown callbacks after abrupt power loss. Future migrations are idempotent, versioned, preserve UUIDs/keys/settings and reject unknown newer schema versions safely.

| Failure | Policy and device impact |
|---|---|
| Invalid input / ambiguous address / no route | Actionable validation error; no retries or new device with false success |
| 401 / authentication 403 | Halt affected product requests; ask for key correction; do not expose response bodies/keys |
| Product entitlement 403 | Product-specific blocked state; preserve working routing when only Details is denied |
| Quota/prepaid exhaustion including 429 | Pause affected product, show reason/reset estimate; do not loop as if all 429s were QPS |
| Transient 429 with Retry-After | Honor full valid delay; if beyond action deadline fail promptly with retry time. Never clamp a long delay down to five seconds |
| 5xx, connection failure, timeout | At most one jittered retry within request budget/deadline; background product backoff 1, 5, 15, then 60 minutes, single recovery probe |
| Invalid JSON/schema/body too large | Safe typed error with endpoint/status/request ID where safe; no optimistic defaults |
| Routing success, Details failure | Commit routing; mark enrichment unavailable. Keep fresh section evidence if complete; do not zero incidents |
| Routing/section retrieval failure | Retain last-known values; incident observation unknown; suppress disappearance events |

Use `setUnavailable` for unusable configuration or no usable routing result, and warnings/status for degraded but meaningful last-known data; confirm actual mobile UI semantics in testing. Avoid marking all routes unavailable merely because one enrichment product fails. Centralized logs contain product, operation, safe error code, duration and correlation ID; rate-limit repeated outages. No full URLs, payloads, locations or API keys.

## H. API budget analysis

Detailed formulas and 30/31-day examples are in [API research §7](API_RESEARCH.md#7-request-calculations). Published snapshot: 20,000 Routing and 2,500 Incident Details requests/month; local proposed caps 18,000 and 2,000, with 90% background allocation. Geocoding and Discover have independent limits and counters.

Two weekday commutes, combined six active hours/day at five-minute routing, cost 1,656 routing requests in a 23-weekday month. Twenty-minute enrichment costs at most 437 single-batch requests. Ten dynamic journeys/day and 5% retries raise routing to about 2,065 and details to 785 if every dynamic query requests enrichment. Reusing coordinates avoids repeat geocoding.

By contrast, one all-day route with five-minute details polling costs 8,928 details calls in 31 days: well beyond the published free allowance. Independent enrichment cadence is essential. Offer all-day defaults of ten-minute routing/hourly details, then forecast the entire installation; never scale polling per device without checking the shared budget. No euro cost estimate is provided because the retrieved paid-rate table and exact account scope were unavailable.

## I. Security, licensing and localization

The API key belongs to the user and is entered through app settings. Server-side handlers store it; browser responses only report whether configured. Homey settings are persistence, not a verified encrypted secret vault. Homey backups and administrator access are part of the user's trust boundary. Do not place keys in URLs, Flow arguments/results, diagnostics or source. Redact endpoint labels, coordinates, addresses, saved names and provider free text from exported diagnostics by default.

Custom screens escape text via safe DOM APIs, never render provider/user strings as HTML. Client endpoints are fixed allowlisted HTTPS hosts; reject redirects that could forward credentials. Never fetch a user-provided URL as a location. Logs preserve useful status/error class without dumping raw network errors. Limit query length, response size and stored entries.

[API research §8](API_RESEARCH.md#8-security-licensing-and-retention) lists unresolved retention, attribution, BYOK distribution and JSON redistribution terms. No approved retention period is inferred from an open-source reference. Insights is initially disabled with supported capability options until terms permit it. Even transient use, provider-derived saved coordinates, last-known capability persistence and minimal fingerprints need the applicable agreement checked. This is a release/feature gate, not legal clearance supplied by this report.

The scaffold is GPLv3; the two references are MIT. Future copied/adapted source needs its original notices and license, even when translated to JavaScript. The app license does not grant rights to provider data, branding, maps or third-party frontend assets.

Homey currently lacks Czech as a native supported locale. Recommend English native Flow/capability labels; English and Czech custom pairing/settings screens, summaries, category/severity labels and app-generated errors via an explicit setting. Request `cs-CZ` provider text where available and disclose English fallback. Native titles cannot be promised fully Czech. Store timestamps as UTC ISO values; display local time using Homey's timezone. Use locale-aware numbers, stable machine tokens and one internal seconds/meters convention. No direct AWTRIX, speech or notification dependency is needed: users connect text tokens to existing actions.

Before App Store submission: review display name/tagline, required brand color, proper app images/icon, permission explanation, attribution, privacy/support documentation and actual compatibility. Preserve existing app identity. No release readiness is claimed by this report.

## J. Implementation roadmap and verification

Each milestone ends with diff inspection, relevant tests, lint and Homey validation. Do not activate background polling before M2. No new test framework is needed initially: use Node's built-in test runner with fake transport, clock and minimal Homey boundary stubs. Fixtures are synthetic or authorized/anonymized and never contain keys or home addresses.

| Milestone | Scope and proposed files | Depends on | Tests and acceptance | Risk / user verification before next stage |
|---|---|---|---|---|
| M1 — Contracts and project decisions | Approve this report; record API request/response fixtures in `test/fixtures`; decide minimum runtime and terms gates; no background jobs | Architecture approval; separate authorization for bounded real API probes | Verify v3 field selection, explicit empty sections, cross-service IDs, Czech input/text; inspect paid-account settings | If contract/rights fail, revise scope before advertising incidents/history. User confirms choices in K |
| M2 — Request safety and settings | `request-manager.js`, `tomtom-client.js`, settings UI, ledger schema | M1 endpoint/runtime choice | Fake HTTP: header auth/redaction, 401/403/429/5xx, timeout, invalid JSON, body bounds, pre-dispatch debits, queue limits, Retry-After, crash recovery policy | Confirm caps and key-product entitlements; no polling yet |
| M3 — Locations and routing | `locations.js`, `routes.js`, saved locations, `summary.js` | M2 | Coordinate order/bounds; ambiguous geocode; missing fields; seconds/meters; cache keys; directional differences; no dropped endpoints; single shared request for concurrent consumers | User reviews confirmed search candidates and short summaries. Never choose first ambiguous result |
| M4 — Route driver and configuration | Driver/device, pair/repair, Compose settings/capabilities | M3 | UUID stability; invalid settings rollback; repair revision; old response suppression; deletion during shared request; pairing baseline | Authorized Homey test of pair/edit/delete and null values required before claiming runtime success |
| M5 — Monitoring and freshness | `scheduler.js`, device projection, service state; Insights stays gated | M2–M4 | Fake-clock schedules, overnight/weekdays, Prague DST, overlaps, timezone changes, jitter, restart, no overlapping jobs, stale transitions, quota pause | User accepts whole-installation forecast and schedule; no hidden doubling for return route |
| M6 — Incident contract and relevance | `incidents.js`, optional details enrichment, synthetic fixtures | M1 ID/section probe, M3–M5 | Explicit empty vs omitted, duplicate IDs, unknown fields, partial details, current vs old geometry, opposite-road fixture; no automatic bbox fallback | User reviews detour scenario and relevance labels; keep details disabled if join unproven |
| M7 — Incident/threshold events | Lifecycle and minimal permitted state, `flow.js` detectors | M6 and retention decision | New/unchanged/severity/relevance transitions, missing grace, API outage, restart, ID churn, per-tuple hysteresis/cooldown; no cleared event | Verify one notification per event/crossing with mocks, then authorized Homey Flow test |
| M8 — Public Flow interfaces | Compose cards, app/device listeners, R/I/E/S tokens | M3–M7 | Manifest/listener ID parity, token types, text tags vs autocomplete objects, stale/inverted conditions, simultaneous executions, bounded JSON | User verifies Standard vs Advanced behavior and vehicle-coordinate/AWTRIX use cases on Homey when authorized |
| M9 — Resilience and language | Diagnostics, migration tests, English/Czech custom UI, graceful lifecycle | M2–M8 | Restart state/version handling, key rotation without quota reset, settings change during request, resource cleanup, Czech formatting and sanitized diagnostics | Review privacy export and provider attribution; no raw response logging |
| M10 — Release readiness | Assets, README/privacy/support, tests and generated app manifest; no version change without approval | All preceding stages and legal gates | `npm run lint`, built-in unit/integration tests, Homey publish validation, package review, authorized Homey acceptance A–J | Static checks are insufficient for public release. Obtain explicit deployment/publishing authorization |

Essential MVP: budgeted BYOK client; confirmed locations; directional route devices; core capabilities; scheduled routing; basic route-associated incidents and lifecycle; core Standard Flow cards; execution-scoped Advanced Flow queries; English/Czech custom text; tests. Detailed enrichment remains conditional on verified IDs and contract rights. Insights is a separately gated feature, not promised in first release.

Second release: optional area driver after bbox/direction matching and budget validation; improved repair UX, permitted Insights/history, additional dynamic incident-output card, selected alternatives. Long-term: maps/widgets, calendar-based planning, departure recommendations, EV/matrix queries and other providers. Current normalized models make these possible without a generic provider framework. Do not add an empty area driver or map dependency now.

### Acceptance scenario coverage

| Scenario | Required observable result | Proof planned |
|---|---|---|
| A — Morning commute | 07:00 fresh sample; one >35-minute crossing; no repeated notification while above | Fake clock + threshold tests; authorized Homey Flow |
| B — Dynamic destination | Text tag resolves; R tokens returned; no device created | Action listener contract and Advanced Flow test |
| C — Vehicle GPS | Arbitrary external coordinates → Home, correct lat/lon order | Parser fixtures + numeric/text tag test |
| D — Accident | One new event after baseline, optional significant severity event | Incident state-machine and restart tests |
| E — Outage | Last-known values marked stale/unknown; no false cleared event | HTTP failure + freshness timer tests |
| F — Quota exhausted | Background pauses; configuration intact; no retry loop | Ledger/queue/product backoff tests |
| G — Detour | Device identity stable; prior closure classified no longer relevant/current status unknown; detour incidents independent | Two geometries and retained identity fixture; no clearance assertion |
| H — Display/voice | Bounded localized text passed to existing app action | Summary snapshots + manual Flow wiring |
| I — Concurrent requests | Compatible transport shared; each execution receives its own result | In-flight/cancellation/concurrency tests |
| J — Endpoint edit | UUID/Flows retained; old cache/events invalidated; late response discarded | Configuration revision and repair test |

## K. Decisions requiring approval

| Decision | Recommended default and reason | Alternative and impact |
|---|---|---|
| Device/Flow model | Hybrid directional devices + app-level Advanced Flow queries; fits state and concurrency | App-only sacrifices native monitoring/history; central device needs a custom multi-route UI |
| Minimum Homey | Raise to 12.9.0 when implementation begins, enabling native Node 22 HTTP | Retain 12.4.0 and verify an older-runtime HTTP transport; more compatibility work |
| Czech requirement | English native labels; Czech/English custom UI, summaries and errors | Full native Czech depends on Homey support outside this app's control |
| Cost policy | Conservative per-product caps, manual until schedule accepted; five-minute commute routing/twenty-minute details | Continuous or faster polling requires larger forecast/budget and possibly paid usage |
| Initial history | Disable Insights pending applicable retention rights; enable later if permitted | History in first release makes legal clarification a release prerequisite |

These are product choices. Cross-service IDs, SDK behavior and contractual permission are evidence gaps to verify, not assumptions the user should be asked to approve as facts. No implementation, probe, publication or deployment is authorized by this report itself.

## L. Research limitations and verification boundary

Official pages and installed declarations were inspected, but no live TomTom request or real Homey test was performed. API contracts still need representative authenticated fixtures, especially section completeness, ID joining, optional fields and road coverage. Country-level Czech coverage does not establish road-level accuracy or superiority over legacy data.

Paid rates, exact account/key quota scope, reset timezone and spending-control details were not available in retrieved public content. Legal/deprecation pages returned insufficient body content; retention, redistribution, attribution and notice periods remain unresolved. No unsupported billing/usage API is proposed.

SDK documentation does not establish atomic multi-capability updates, durable quota transactions, encrypted secret storage or fully Czech native UI. Pair/repair UX, unknown capability display, Advanced Flow errors and lifecycle cleanup require authorized device tests. Homey Developer MCP was unavailable. Reference project tests were inspected, not executed, and are not evidence of Orbis or Homey correctness.

This phase produces only the three research documents. Runtime source, manifest identity/version, dependencies and user ignore files remain unchanged.

Executed verification on 2026-11-16:

- `npm run lint`: passed against the existing scaffold.
- `node --check app.js`: passed.
- `homey app validate --level debug`: passed after Compose preprocessing.
- `homey app validate --level publish`: failed on the existing missing `/assets/images/small.png`; this first failure is not an exhaustive list of release blockers.
- Documentation checks: relative Markdown targets/anchors, JSON examples, final newlines and trailing whitespace passed.
- `git diff --check`: passed for tracked files; the separate whitespace check covered the newly created documents. Final tracked diff is empty; only these documents and the two pre-existing untracked ignore files appear in status.

No unit suite exists yet, and documentation-only changes do not justify inventing application tests. No provider or hardware integration test was performed. These checks validate the scaffold/documentation boundary, not the proposed runtime features.
