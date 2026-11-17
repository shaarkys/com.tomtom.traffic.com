# Homey Traffic & Travel Time — API research

Research date: 2026-11-16. App: `com.tomtom.traffic.com`.

Update 2026-11-17: authorized live tests and implementation supersede the initial unverified ID-join/empty-section assumptions below. See [implementation findings](IMPLEMENTATION.md): short-ID lookup can return null, bounded bbox enrichment works, optional unknown severity is valid, and profiles/alternatives were tested. Insights is now enabled at the user's request.

This is a design input, not a claim of tested API integration. Public documentation, installed Homey declarations and pinned reference source were inspected. No TomTom credential was used, no paid request was made, and no Homey was accessed for runtime testing. Proposed engineering defaults are identified separately from provider facts.

## 1. API selection

Recommend an **Orbis-only REST client**: Routing v3, Geocoding v2, Places Search Discover v3 for explicitly requested POI searches, and Traffic Incident Details v2. Keep endpoint-specific parsing inside one small client/module boundary. Do not build a provider framework or silently fall back to Genesis/TomTom Maps.

TomTom recommends Orbis for new projects; the older map generation remains available but is not the forward-looking default. This is a support-direction statement, not proof that every Czech journey has better traffic accuracy on Orbis. [Pricing and generation guidance](https://docs.tomtom.com/pricing).

| Product | TomTom Maps / legacy reference | Current Orbis choice | Consequence for this app |
|---|---|---|---|
| Routing | `/routing/1/calculateRoute/{locations}/json`; v1 | POST `/maps/orbis/routing/routes/calculate`, API version 3 | New request and response adapter required |
| Address geocoding | `/search/2/geocode/{query}.json` | GET `/maps/orbis/places/geocode`, version 2 | Addresses/cities, explicit candidate selection |
| POI search | Search v2 fuzzy search | POST `/maps/orbis/places/discover`, version 3 | Separate optional product budget; search on submit |
| Incident details | `/traffic/services/5/incidentDetails`; documentation family called v1 | GET/POST `/maps/orbis/traffic/incidents/details`, version 2 | String categories; select required fields explicitly |
| Traffic Flow | Legacy Flow Segment Data; raster/vector tiles | Orbis flow tiles | No segment sampling or map tiles in MVP |
| Historical analysis | Separate analytics products and legacy routing baseline fields | Not needed for first release | Do not assume a free historical-data service |

Endpoint references: [legacy Routing](https://docs.tomtom.com/routing-api/documentation/tomtom-maps/v1/calculate-route), [Routing migration](https://docs.tomtom.com/routing-api/documentation/tomtom-orbis-maps/v3/product-information/migration-guide), [Geocode](https://docs.tomtom.com/geocoding-api/documentation/tomtom-orbis-maps/v2/geocode), [Discover](https://docs.tomtom.com/places-search-api/documentation/places-search/discover), [legacy Incident Details](https://docs.tomtom.com/traffic-api/documentation/tomtom-maps/v1/traffic-incidents/incident-details), [Traffic migration](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/product-information/migration-guide), [Orbis Traffic overview](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/product-information/introduction).

## 2. Routing contract

For the proposed first request, use `TomTom-Api-Key`, `TomTom-Api-Version: 3`, `Content-Type: application/json` and `Attributes: routes`. Explicit selection of traffic sections/path must be verified in a contract probe before narrowing that selection. Do not assume an omitted field means an empty array.

```json
{
  "routePlanningLocations": {
    "origin": { "type": "Point", "coordinates": [16.5314, 49.2985] },
    "destination": { "type": "Point", "coordinates": [16.6128, 49.1909] }
  },
  "routeType": "fast",
  "travelMode": "car",
  "traffic": "live",
  "departureDateTime": "now",
  "maxPathAlternativeRoutes": 0
}
```

This is a proposed request based on the documented schema, not an executed request. The coordinates are illustrative public-area points, not user locations.

| Response member | Internal field | Units |
|---|---|---|
| `routes[0].summary.travelDurationInSeconds` | `travelSeconds` | seconds |
| `routes[0].summary.trafficDelayDurationInSeconds` | `trafficDelaySeconds` | seconds |
| `routes[0].summary.lengthInMeters` | `distanceMeters` | metres |
| `routes[0].summary.departureDateTime` / `arrivalDateTime` | `departureAt` / `arrivalAt` | timestamps |
| `path`, `legs[].path` when selected | `geometry` | GeoJSON longitude, latitude |
| `sections.traffic[]` | `routeIncidents` | indexed route sections |

The live duration includes historical conditions plus live effects. The delay is the provider's reported delay relative to free flow; never derive it by subtracting a separately calculated route. Section delay is not the same quantity as total journey delay. [Routing v3 contract](https://docs.tomtom.com/routing-api/documentation/tomtom-orbis-maps/v3/calculate-route).

The migration changes `fastest` to `fast`, `traffic=true` to `live`, timing property names, section representation and category values. Treat `historical` as a traffic model, not a no-traffic switch. Legacy `computeTravelTimeFor=all` and `noTrafficTravelTimeInSeconds` must not be copied into the new client. The inspected v3 contract does not establish equivalent baseline outputs; omit those capabilities/tokens initially. [Routing migration](https://docs.tomtom.com/routing-api/documentation/tomtom-orbis-maps/v3/product-information/migration-guide).

Car routing, avoid toll roads/motorways/ferries, waypoints and up to five path alternatives are documented. MVP offers car/fast/live/now and the three avoids; alternatives, waypoints and future departure UI are deferred. Depart-at and arrive-by must not be combined. Alternative routes can share one request, but whether response multiplicity changes billing needs confirmation before enabling them. [Routing service](https://docs.tomtom.com/routing-api/documentation/tomtom-orbis-maps/v3/product-information/introduction), [Routing contract](https://docs.tomtom.com/routing-api/documentation/tomtom-orbis-maps/v3/calculate-route).

## 3. Location resolution

Geocoding v2 accepts a query plus optional geographic constraints. Its `position` bias uses **longitude,latitude**, while the app's human input will use **latitude,longitude**. Results include `id`, `title`, a GeoJSON position, address fields and potentially motor-vehicle access points. Provider result IDs may change across data releases. Do not use them as Homey device identity. [Geocode contract](https://docs.tomtom.com/geocoding-api/documentation/tomtom-orbis-maps/v2/geocode).

Proposed resolver policy:

1. Validate an explicit coordinate pair locally; never geocode malformed numeric coordinates.
2. Resolve the reserved `home` input from Homey or a saved-location reference locally.
3. For address/city text, geocode once, returning multiple candidates to pairing.
4. For `poi:<query>`, use Discover, with a visible optional geographic bias. No silent second API request when address resolution fails.
5. During pairing, require user confirmation of the result, including its locality and coordinates.
6. During unattended Flow execution, use an exact previously confirmed input/context mapping, or accept only a single compatible result whose locality/address components match the explicitly supplied input. Reject multiple candidates, incomplete unconfirmed street addresses, mismatched components and unsupported result types with `AMBIGUOUS_LOCATION`. Ask the user to use coordinates or a confirmed saved location. Do not invent a numerical confidence cutoff: the inspected v2 response has no documented confidence score.

Discover v3 is a separate POST service, with API version, key and Attributes headers. Use a submitted query and return selectable results, not an API call for every keystroke. Its request geometry examples differ in casing from Routing; implement each endpoint's schema independently. [Discover contract](https://docs.tomtom.com/places-search-api/documentation/places-search/discover).

Addresses, POIs, geocodes and access-point storage remain subject to the retention review in section 8. User-entered coordinates and names have a different provenance from provider-derived records.

## 4. Traffic facts and relevance

Routing sections identify events on the calculated route. They can supply categories, event IDs and severity information before detailed enrichment. The first implementation must test field selection, optional-field behavior and the relationship between Routing `eventId` and Details `properties.id`; documentation of separate IDs is not enough to promise a cross-service join. Do not synthesize the legacy `TTI-<model>-` prefix used by one reference integration.

Incident Details v2 supports bbox GET, GET with up to five IDs, and POST with up to 100 IDs. A bbox is `minLon,minLat,maxLon,maxLat`, at most 10,000 km². IDs and bbox are alternative selectors. Request `timeValidity=present`; details may include GeoJSON, category, severity, descriptions, road names/numbers, dates and delay. Missing optional values stay unknown. [Incident Details](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/traffic-incidents/incident-details).

The new category strings are mapped to app-owned IDs:

| Provider value | App category |
|---|---|
| `accident` | `accident` |
| `jam` | `congestion` |
| `roadClosed` | `road_closure` |
| `laneClosed` | `lane_closure` |
| `roadWorks` | `roadworks` |
| `brokenDownVehicle` | `breakdown` |
| `dangerousConditions` | `dangerous_conditions` |
| `flooding` | `flooding` |
| `fog`, `ice`, `rain`, `wind` | `weather` plus original subtype |
| `unknown` or a future value | `unknown`, retain safe raw code internally |

Severity uses `unknown`, `minor`, `moderate`, `major`, `undefined`; the last value is not automatically the highest numerical severity. Treat a closure as a separate semantic category. Do not interpret an estimated `endTime` or disappearance as verified clearance. [Traffic migration](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/product-information/migration-guide).

Proposed default: route sections supply current on-route state; optional, slower details enrichment adds descriptions. A bbox-only result is not confirmed on-route. If ID joining fails the contract check, retain section-based basic monitoring and make detailed bbox correlation an explicitly limited mode. No background bbox fallback hidden inside a failed ID lookup.

Traffic Flow describes segment speeds or map visualization, whereas routing estimates an entire trip and Incident Details describes events. Summing sampled road speeds would duplicate routing and would not establish incident identity. Exclude Traffic Flow requests from MVP. [Traffic overview](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/product-information/introduction).

## 5. Geography and localization

Czechia has routing and real-time traffic in the published Routing coverage table. Czech Republic has incident and flow coverage in the Traffic table. This is country-level availability, not a completeness guarantee for every local road, incident or opposite carriageway. [Routing coverage](https://docs.tomtom.com/routing-api/documentation/tomtom-orbis-maps/v3/product-information/market-coverage), [Traffic coverage](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/product-information/market-coverage).

Traffic supports `cs-CZ` and English. Request Czech via `Accept-Language`; descriptions without a translation fall back to English. Localize app-generated category labels independently. [Supported traffic languages](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/product-information/supported-languages), [language behavior](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/traffic-incidents/incident-details).

Homey's supported native locale list currently omits Czech. An app cannot promise Czech system-generated Flow card labels or capability titles simply by adding `cs` manifest entries. Recommend English native labels and an explicit English/Czech selection for custom screens, errors and output summaries. This requirement needs the user's acceptance. [Homey internationalization](https://apps.developer.homey.app/the-basics/app/internationalization).

## 6. Quotas, pricing and billing

| Product | Published free monthly allowance | Proposed local hard cap | Background portion (90%) |
|---|---:|---:|---:|
| Routing | 20,000 | 18,000 | 16,200 |
| Incident Details | 2,500 | 2,000 | 1,800 |
| Geocoding | 20,000 | 2,000 | 1,800 |
| Places Discover | 5,000 | 1,000 | 900 |
| Traffic Flow Segment Data (legacy; unused) | 20,000 | 0 | 0 |

Allowances are the public pricing snapshot, not constants guaranteed for a particular account. The local caps are deliberately smaller proposed settings. The retrieved pricing calculator did not expose numeric paid tier rates or the answers to its account-versus-key and spending-cap questions. Therefore no euro estimate, per-key multiplication, exact provider reset timezone or zero-charge guarantee is asserted. Recheck the authenticated plan before activation. [Pricing](https://docs.tomtom.com/pricing).

Default QPS documentation lists Routing 5, Geocoding 5 and Traffic 10, with possible endpoint exceptions. Proposed application gate: one request start per second and at most two active requests, with product-specific cooldowns. This is a conservative app policy, not a claim that TomTom imposes one shared 1-QPS limit. [QPS limits](https://docs.tomtom.com/platform/documentation/api-best-practices/qps-limits).

The platform FAQ says exhausted usage/prepaid balance returns HTTP 429 and describes prepaid/Pay As You Grow billing. An older reference handles 403 `InsufficientFunds`; support that structured error defensively, without treating all 403 responses as quota or every 429 as momentary QPS pressure. Per-key dashboard analytics exist; no supported consumption API suitable for this app was established. [Platform FAQ](https://docs.tomtom.com/platform/documentation/status-and-support/faqs), [key management](https://docs.tomtom.com/platform/documentation/my-tomtom/api-key-management).

Proposed budget period: configurable monthly boundary/timezone, initially UTC calendar month and clearly labeled an app estimate. Until the actual account reset is known, also enforce a rolling 31-day cap. Key rotation and route deletion never reset usage. Sharing a key/account with another app consumes capacity this app cannot observe. Provider billing settings remain the account owner's responsibility.

## 7. Request calculations

Assumptions: half-open monitoring windows, one routing request per scheduled update, at most one Details batch per details tick, no cache sharing, no retries. Continuous counts use exactly 30 or 31 days. Weekday examples use 22 and 23 active weekdays; actual calendar months differ.

| Scenario | Routing, 30 days | Routing, 31 days | Details, 30 days | Details, 31 days |
|---|---:|---:|---:|---:|
| One route, both every 5 min, 24/7 | 8,640 | 8,928 | 8,640 | 8,928 |
| Two routes, both every 5 min, 24/7 | 17,280 | 17,856 | 17,280 | 17,856 |
| Four routes, both every 10 min, 24/7 | 17,280 | 17,856 | 17,280 | 17,856 |
| Two directional commutes, combined 6 hours/weekday, both every 5 min | 1,584 | 1,656 | 1,584 | 1,656 |
| One route: routing 5 min / details 20 min, 24/7 | 8,640 | 8,928 | 2,160 | 2,232 |
| Two commutes: routing 5 min / details 20 min, 06:30–09:00 and 15:00–18:30 | 1,584 | 1,656 | 418 | 437 |

Formula for a continuous service: `routes × days × 24 × 60 / intervalMinutes`. A half-open window of 150 minutes has 30 five-minute ticks or 8 twenty-minute ticks; a 210-minute window has 42 or 11. The last row therefore has 19 Details ticks per working day. Known empty route-event sets can reduce Details usage to zero; these are deliberately conservative upper scenarios, not forecasts of actual incident counts.

For the last row plus ten uncached dynamic requests per day: add 300/310 Routing requests. Add up to 300/310 Details calls only if detailed enrichment is explicitly requested. If both endpoints are new text addresses every time, add up to 600/620 geocodes; fixed coordinates and valid confirmed caches avoid them. POI lookups debit Discover instead. With 5% of Routing and Details attempts retried once, round each product upward: `(1,584+300) × 1.05 → 1,979` Routing and `(418+300) × 1.05 → 754` Details for the 30-day example. For 31 days: 2,065 Routing and 785 Details. These do not include separate geocoding retries.

If a bbox needs `k` subdivisions, count `k` calls per tick. If more than 100 event IDs require enrichment, count `ceil(ids/100)` POST batches. MVP bounds a refresh to one batch, reports partial enrichment and queues remaining IDs; it does not multiply calls without a budget check. Every network attempt, key validation, manual refresh and retry reserves quota before dispatch.

Recommended wizard defaults: manual monitoring until a schedule is explicitly accepted; weekday commute presets at 5-minute routing and 20-minute enrichment. Offer all-day routing at 10 minutes with hourly enrichment and a whole-installation forecast. One 31-day route then costs 4,464 + at most 744 requests. Multiple all-day routes must pass the forecast check; two 5-minute continuous routes exceed the proposed background allocation even though they fit the published routing allowance.

## 8. Security, licensing and retention

Use an individual user's key assigned to the required products. Key validation is product-specific: a working Geocode call does not prove Routing or Traffic access. Validate against the user's submitted route, with the request cost visible. Use header authentication, HTTPS and sanitized errors; do not log full URLs, request bodies, coordinates, keys or authorization headers. Never send a key through Flow tokens or ship it in the package. [Key management](https://docs.tomtom.com/platform/documentation/my-tomtom/api-key-management).

The FAQ permits commercial applications subject to the terms. However, the retrieved [legal page](https://docs.tomtom.com/legal/terms-and-conditions) and [deprecation policy](https://docs.tomtom.com/deprecation-policy/overview) returned only navigation/footer content. This research therefore does **not** establish permitted retention durations, Insights rights, redistribution rights for JSON tokens, required attribution wording/placement, or notice periods. Do not substitute unrelated TomTom Move/Bridge terms. Obtain the applicable MyTomTom agreement or written clarification before release.

Proposed safe implementation gate: no persistent raw provider responses or geometry; no Insights initially (`preventInsights` where applicable); transient caching only under the verified agreement and response cache directives. Proposed TTLs in ARCHITECTURE.md are engineering ceilings, not legal permissions. Confirm separately whether provider-derived saved coordinates and minimal incident fingerprints may persist. If not allowed, store user-authored locations and suppress startup notifications while rebuilding a baseline.

For a distributed app, confirm BYOK distribution, current-value display, notification/TTS/AWTRIX output, bounded structured JSON, user-selected saved geocodes and historical metrics. Show attribution in app screens and README using the required wording once established. Preserve provider attribution when applicable; app GPLv3 does not license TomTom data. Do not adopt third-party logos/artwork from reference repositories without separate rights review.

The scaffold's five-word display name, repeated brand in description, placeholder icon, missing PNGs and absent brand color need App Store review before submission. Preserve the app ID; name/tagline changes can be proposed at release preparation. [Homey App Store guidelines](https://apps.developer.homey.app/app-store/guidelines).

## 9. Homey platform findings

| Concern | Verified mechanism | Proposed use |
|---|---|---|
| Runtime | Node.js 22 from Homey 12.9.0 | Recommend minimum 12.9.0 before using built-in fetch; current manifest remains 12.4.0 |
| Compose | Source definitions under `.homeycompose` and driver Compose files | Generate manifests with CLI |
| Pairing | Custom views, `onPair(session)`, session handlers | Resolve and confirm locations before creating a route |
| Persistence | App settings, device settings and device store | Global key/budget; per-device config and minimal event state |
| Home location | `getLatitude()`, `getLongitude()`, geolocation permission | Explicit home input; reject null values |
| Timezone | `this.homey.clock.getTimezone()` | Local monitoring windows |
| Flows | Text arguments accept tags; autocomplete returns selected objects | Text for dynamic input; autocomplete for saved IDs |
| Results | Action `tokens` plus returned object | Advanced Flow only; separate ordinary refresh action |
| Capabilities | Typed values, tags and optional Insights | Numeric metrics and explicit freshness |
| Lifecycle | App/device initialization; device settings/deletion/uninitialization | Register/unregister scheduler jobs and invalidate stale work |

Sources: [Node 22](https://apps.developer.homey.app/upgrade-guides/node-22), [Compose](https://apps.developer.homey.app/advanced/homey-compose), [Pairing](https://apps.developer.homey.app/advanced/custom-views/custom-pairing-views), [Storage](https://apps.developer.homey.app/the-basics/app/persistent-storage), [App settings](https://apps.developer.homey.app/advanced/custom-views/app-settings), [Geolocation](https://apps-sdk-v3.developer.homey.app/ManagerGeolocation.html), [Clock](https://apps-sdk-v3.developer.homey.app/ManagerClock.html), [Permissions](https://apps.developer.homey.app/the-basics/app/permissions), [Flow arguments](https://apps.developer.homey.app/the-basics/flow/arguments), [Tokens](https://apps.developer.homey.app/the-basics/flow/tokens), [Capabilities](https://apps.developer.homey.app/the-basics/devices/capabilities), [Device](https://apps-sdk-v3.developer.homey.app/Device.html).

Installed `homey-apps-sdk-v3-types@1.8.4` confirms the relevant methods. These are declarations, not proof of device behavior. SDK settings persistence is not documented here as a hardware-backed secret vault or atomic durable transaction. Do not advertise either guarantee. No Homey Web API permission, PAT, third-party device enumeration, speech-output permission or direct notification transport is needed for the proposed Flow-first design.

## 10. REST versus dependencies

The current official JavaScript Maps SDK includes map UI and service modules. It is relevant to a later map view; no installed dependency currently requires it. A few server-side REST operations do not justify adding the map SDK, a Python client, or an external backend. Use built-in fetch/AbortController only after the Node 22 compatibility decision. [Maps SDK overview](https://docs.tomtom.com/maps-sdk-js/introduction/overview).

Retain npm, CommonJS JavaScript and Athom ESLint. Use Node's test runner for pure parsing, scheduling and state-machine tests. Start with zero new production packages. Geospatial proximity is not a correctness substitute for provider route sections; a geometry library is unnecessary for the proposed primary path.

## 11. Required contract checks before runtime implementation is accepted

1. Authorized representative Czech A→B and B→A routes: exact v3 request, required headers, summary fields, selected geometry and traffic section shape.
2. Route event IDs passed unchanged to v2 Details: full, partial and empty results. If unavailable, keep enrichment gated; never infer ID transformations.
3. Confirm whether a successful requested-but-empty traffic section response is explicit enough to report zero; omitted/malformed sections remain unknown until the contract is resolved.
4. Address, city, POI and ambiguous query examples; validate access points and Czech response text.
5. Account-specific product entitlements, free allowances, reset timezone/scope, paid rates and spending controls.
6. Terms, attribution and retention answers from section 8.
7. Homey UI tests for null/stale capability behavior, Czech custom screens, repair/configuration and action tokens.

These are bounded follow-up checks, not actions executed during research. No production credentials are requested in repository files.
