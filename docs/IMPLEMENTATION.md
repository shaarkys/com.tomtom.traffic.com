# Implementation and verification — 2026-11-17

## Unreleased — EV Journey Planner

Add an on-demand EV Journey device with reusable vehicle profiles, battery and weather input from Advanced Flow, estimated departure charge, charging stops and separate EV request counters. Pair or repair a journey to configure it and view individual stops. The EV device camera and dedicated dashboard widget display the selected itinerary and its charging stops. [Setup, calculation rules and example Flows](EV_JOURNEYS.md).

The architecture was approved, API testing was authorized, and Insights was explicitly enabled by the user. This document supersedes the proposal's deferred alternatives/profiles, disabled Insights, strict optional-incident-field rejection and direct incident-ID lookup assumptions. App/package identity and version remain `com.tomtom.traffic.com` / `1.0.0`. No new production dependencies were added.

## Current implementation

- Orbis Routing v3, Geocoding v2, Places Discover v3 and Traffic Incident Details v2 through a shared REST client.
- Directional route devices with stable UUIDs, confirmed pairing/repair, saved locations, scheduling, request budgets and per-execution Advanced Flow results.
- Native Homey SDK 3, CommonJS JavaScript, Compose, minimum Homey 12.9.0 and Node 22.
- Insights for travel time, traffic delay and the new kilometre distance series. Existing legacy distance history is preserved.
- Seven custom capability SVGs under `assets/capabilities/`, registered with the supported custom capability `icon` property. The SVGs are standalone, monochrome, 24×24 viewBox artwork with no fonts, embedded images, scripts or remote resources.
- Existing custom capability IDs are unchanged. Updating app definitions supplies their icons without removing/re-adding those capabilities. Physical UI rendering still requires the smoke test below.

Primary source locations: `lib/tomtom-client.js`, `lib/request-manager.js`, `lib/routes.js`, `lib/preferences.js`, `lib/locations.js`, `lib/events.js`, `lib/thresholds.js`, `lib/schedule.js`, `lib/summary.js`, `lib/flow.js`; `drivers/route/device.js`, `driver.js` and pair/repair views; Compose capabilities/cards/settings; `settings/index.html`; three Node test files. Root `app.json` is CLI-generated, not manually maintained.

## Incident failure: cause and correction

`INCOMPLETE_INCIDENT_RESULT` was an application exception in `incidentTokens()`, not a TomTom error. Its rejection predicate treated any `unknown` category or severity as a wholly incomplete response. The normalizer maps TomTom's legitimate `unknown`/`undefined` severity into `unknown`, so valid roadworks/closure records could trigger that exception.

The first execution can succeed with an empty or fully classified snapshot, then fail after a later route observation contains an event without a numerical severity classification. A regression test reconstructs that exact transition. No original device diagnostic report was available, so the precise sequence of the user's historical responses is not claimed as observed.

Additional findings:

1. Orbis omits inapplicable fields, including `sections.traffic` on a successful route with no returned traffic sections. The client explicitly requests that field. Complete valid route summaries with an omitted section collection are treated as **zero reported route events**, not proof that all roads are clear. Null/malformed section collections, invalid schemas and missing valid observations still fail.
2. ID lookups can return `incidents: [null]`. A nonempty array is not proof of a successful match. A fresh live comparison returned a record for the full model-prefixed ID and null for the short routing ID.
3. Routing-only refreshes previously discarded enriched descriptions when routing and details intervals differed. This was a separate metadata-lifecycle bug, not the immediate predicate that threw the exception.

The current action uses a fresh device snapshot, or awaits one budgeted refresh if missing, stale or failed. It joins an existing refresh rather than launching a second one. It does not force a Details request every time; description enrichment follows its own cadence. Unknown optional fields are preserved as partial metadata. A failed route request, quota refusal or genuinely incomplete incident collection remains an error, never a successful empty result.

Detail enrichment now makes at most one bbox request for the primary route geometry per detail tick. It enriches only existing route-section events with a unique matching provider-ID suffix; unrelated nearby events are not added. It does not invent a traffic-model prefix. Null/unmatched records yield partial enrichment. Oversized bounding boxes (>10,000 km² by a conservative bound) skip enrichment with a specific error instead of silently issuing many subdivisions. Core routing and incident observations remain usable.

Last successful enrichment has its own timestamp. A routing-only refresh can retain matching descriptions within the configured freshness ceiling (twice the details interval); it does not rewrite the observation time or reuse an old severity over a newer section. Failed enrichment is reported as unavailable; expired enrichment is stale. Provider cache directives control reuse for new requests; device last-observation display is separate from a reusable HTTP cache.

### Incident token contract

All existing token names and types remain. New tokens are additive:

| Token | Meaning |
|---|---|
| `incident_count` | Exact count of the valid route-associated records, including partially classified records |
| `severe_incident_count` | Number positively classified as `major`; when `classification_complete=false`, this is a known count, not a guarantee that all other records are non-severe |
| Existing `has_*` booleans | Positive evidence for that category; consult classification completeness before interpreting a negative result as absence |
| `data_status` | `fresh` or `partial`; partial optional metadata does not mean the entire route observation is unavailable |
| `unknown_severity_count`, `unknown_category_count` | Counts whose respective classifications are unknown |
| `classification_complete` | Both classification counts are zero |
| `observed_at` | ISO timestamp for the route incident observation |
| `details_status` | Separate description-enrichment status |

`incidents_json` remains valid bounded JSON, schema version 1, maximum 20 entries/8 KiB. Added metadata records unknown counts, detail status and its observation time. Never use `data_status=partial` as an all-clear signal. Existing freshness-sensitive conditions remain conservative when unknown classification could change their answer.

Diagnostics are opt-in through app settings. They record Flow cache hit/miss, refresh sharing, completeness/count, optional unknown counts, error origin/code, HTTP product/status and request duration. They exclude keys, full URLs, addresses, coordinates and response bodies. Disable diagnostics after investigation.

## Kilometres and existing devices

The system capability `measure_distance` is defined in metres, and existing Flows or Insights consumers may depend on that meaning. The supported capability options allow units/precision overrides, but no documented system-capability icon override was established. Overwriting its values with kilometres would change existing consumers and risk historical interpretation.

The compatible migration therefore adds **`measure_distance_km`** using `Device.addCapability()` only when absent. It has units `km`, two display decimals and the new route icon. Existing devices keep `measure_distance`, its metre values, options, tags and history; nothing is deleted or re-paired. The new capability starts a separate kilometre Insights series. Existing devices consequently may show both the legacy metre value and the new kilometre value. The legacy system icon remains Homey's own icon.

New pairings use only the kilometre capability. Internal `distanceMeters` stays in metres, and device projection divides by 1,000 exactly once. Existing `distance_km` Flow tokens and alternative distances also convert directly from internal metres. EN/CZ summaries format kilometres to two decimal places. Reinitialization never divides an already-converted capability value again. Existing custom capability Insights and Flow IDs are preserved.

This is an intentional migration alternative to reinterpreting `measure_distance`; consumers wishing to use kilometre tags should select the new tag. Existing metre comparisons remain unchanged.

## Profiles and alternatives

The former client explicitly sent `maxPathAlternativeRoutes: 0` and parsed only `routes[0]`, explaining the single-route output.

| Setting / action argument | Values | Default |
|---|---|---|
| `route_type` | `fast` (Fastest), `short` (Shortest), `efficient` (Eco / efficient) | `fast` |
| `vehicle_engine` | `combustion`, `electric` | `combustion` |
| `alternative_routes` | Integer 0–5 | 0 |

These map to Orbis `routeType`, `vehicleEngineType` and `maxPathAlternativeRoutes`. Existing missing settings/arguments use the original defaults. Device avoid-tolls/motorways/ferries settings combine with these options in the same request. Preference changes invalidate old route state without changing device identity. Request-sharing keys include all preferences and avoid values.

The Route driver's **basic electric routing** sends the provider's engine preference. It requires no additional vehicle fields. Battery-aware calculations and charging stops are available through the separate EV Journey driver. A different route is not guaranteed merely because the engine parameter changed. `short` can take longer or time out for long journeys; the client does not silently switch it to `fast`.

Alternatives are returned in the same routing request. Fewer than requested, including none, is valid. Device capabilities and normal incident triggers remain tied to the primary route. Each alternative is normalized from its own summary/geometry/sections; incidents are not mixed across routes.

The route result actions (and route-result trigger bundles) add:

- `alternatives_json`: `{ "version": 1, "alternatives": [...] }`, with index, travel time, traffic delay, kilometres, signed travel-time difference, geometry revision and reported incident count. Missing optional metrics are null.
- `alternative_count`: number actually returned.
- `has_alternatives`: a timed alternative is available.
- `fastest_alternative_minutes` and `fastest_alternative_difference_minutes`: fastest returned alternative and its signed difference from the primary. Negative difference means faster. These two numeric tokens are zero placeholders when `has_alternatives=false`; guard with that boolean.

Example Advanced Flow: calculate route with `alternative_routes=2`, inspect `has_alternatives`, then use the fastest time/difference or pass `alternatives_json` to another action. No additional Homey devices or alternative capability sets are created. No Dashboard widget is included.

Homey currently does not support Czech native Flow/capability locale labels. English native labels coexist with Czech/English custom screens, summaries and routing guidance. Czech incident text is requested where available; provider fallback is preserved.

## Verification and remaining boundaries

Executed: 67 passing Node tests; clean ESLint; successful Homey debug validation and manifest regeneration; SVG path/content tests; targeted existing-device migration, repeated actions, stale/partial data, concurrent refreshes, restart, quota, timeout, recovery and preference/alternative tests. Missing incident identity also remains partial and cannot advance disappearance detection. Git whitespace checks passed and Graft was rebuilt locally without an LLM pass.

Startup correction (17 November 2026): user-provided Homey logs showed `getCapabilityOptions('measure_distance_km')` throwing `Invalid Capability` during initialization. Removed the unnecessary runtime options read/write: the custom capability already declares kilometres and two decimals. Existing device overrides, legacy metre history and the idempotent capability addition are preserved. The regression mock now throws on options reads; the new-device test reproduced the exact error before the fix, and both new-device initialization and existing-device migration/restart are covered. Physical Homey retesting remains required: update the app, keep paired routes, restart, then refresh each route and verify kilometre values and absence of `Device.onInit` errors.

Sixteen authorized provider requests were made across the initial contract checks and implementation verification; the credential was held in memory, never saved to source, settings or fixtures. All three profile requests returned two alternatives. The actual final client also returned a route-associated roadworks event with unknown severity and Czech description using one routing and one bbox request. This validates API integration for those samples, not every road or Homey runtime behavior.

Homey Developer MCP became available during implementation, but `list_builds` returned `app_not_found` for this app ID. No published-build diagnostics could be correlated. Local tests mock Homey's device boundary; the app was not installed/run on physical Homey by this session. No deployment, publication, commit or push was performed.

Publish validation now passes with the user-supplied assets. App image references use `/assets/images/small.jpg` and `large.jpg`; driver image references use `/drivers/<id>/assets/small.png` and `large.png`. Driver icons were moved unchanged to `/drivers/<id>/assets/icon.svg`; the app icon remains `/assets/icon.svg`. The absent optional `xlarge` image reference was removed. Branding and applicable provider retention/redistribution/attribution review remain release tasks. Insights is enabled at the user's request; that is not represented as provider legal clearance.

The first implementation uses one local schedule window per directional device, conservative rolling usage buckets and a single paced request worker. Optional area devices, persistent incident history, interactive map widgets and advanced EV planning remain out of scope. Route camera images are implemented; see [ROUTE_MAP.md](ROUTE_MAP.md). No Astra fresh-review verdict is claimed; model prerequisites/usage were unavailable and work stayed solo in view of the reported low allowance.

### Manual Homey smoke test after an authorized installation

1. Update an existing paired route; do not delete it. Check the six custom icons and the new kilometre icon, original device UUID/Flows, preserved legacy metre tag/history and the separate kilometre series.
2. Refresh a known route and confirm `18,542 m` internally produces `18.54 km` on the new capability, not `0.01854 km`. Restart and repeat.
3. With routing 15 minutes/details 20 minutes/all-day, execute Get current route incidents three times, after the next routing tick and after freshness expiry. Check that valid partial severity data returns `partial`, and a valid empty observation returns zero.
4. Enable diagnostic logging temporarily. Check repeated fresh reads make no API call; a stale read makes one shared routing refresh, plus at most one detail request if due. Observe failure/recovery with a controlled invalid key or connectivity interruption, then restore settings.
5. Set alternatives to 2 and exercise each profile. Confirm primary capabilities stay primary and Advanced Flow receives a correctly signed alternative difference. Set alternatives back to 0 and verify the no-alternative guard.
6. Confirm Czech custom screens/summaries, Insights values and migration in the actual Homey mobile/web UI. These UI/runtime observations cannot be established by static validation alone.

### Route refresh and TomTom API usage device

Route devices have a **Refresh data** button (`button.refresh`), added once to existing devices on initialization. It uses the same forced, quota-protected refresh as the existing Flow action, works while scheduled monitoring is disabled and shares an in-flight refresh. Details keep their existing independent cadence. Failures are returned to Homey; no existing device IDs, Flow contracts or distance histories change.

Add **TomTom API usage** from the app's device list to see twelve numeric sensors: calls and remaining budget for Routing, Traffic Incidents, Geocoding, Places Discovery and Map Display, plus totals. All twelve have Insights enabled and update when the value changes. The device samples the current request manager every scheduler cycle (approximately 30 seconds, longer if route refreshes are still pending), and **Refresh counters** updates immediately without a provider request. Pairing uses the stable local ID `app-api-usage` so Homey's standard list filters an already paired device.

These are **this app's local counters**, not a live TomTom account balance. They include reserved attempts, failed calls and retries across routes, setup and Flow actions, but cannot include other applications using the key. Budgets come from app settings and use exactly the same conservative rolling window as request enforcement (31 days plus UTC-day safety margin). Old buckets expire even without another API call. Key changes preserve the app ledger. Remaining counts use the full hard budget; scheduled calls still stop at the existing 90% threshold. Totals sum separate budgets and do not mean they are interchangeable. No counters are fabricated for unused TomTom products. Invalid accounting clears sensors to unknown and displays a warning.

New source: `drivers/tomtom/`, `measure_api_calls`, `measure_api_remaining` and `api_usage_scope` Compose capabilities/icons, and `test/usage.test.js`. Existing app scheduling, request manager and route driver receive focused additions. No dependencies or versions changed. Tests cover button migration/restarts, concurrent presses, errors, counting retries, budget changes, expiry, stable pairing, invalid accounting, deletion during refresh and scheduler failure isolation. No paid API calls were needed for this feature.

Manual verification after installing the updated app: keep existing routes, open one and press **Refresh data**, including with monitoring disabled. Add **TomTom API usage**, compare per-product counts with app settings, refresh a route, then wait for the counters or press **Refresh counters**. Inspect the twelve series in Homey Insights and restart to confirm preserved counts and a single refresh button. Homey device UI/Insights runtime remains unverified by this session. Publish validation passes with the supplied asset paths corrected; nothing was installed, committed, pushed or published.

One-line changelog: Add route refresh buttons and a TomTom API usage device with per-product used/remaining local budgets and Insights.

Sources: [Homey capabilities/options/icons](https://apps.developer.homey.app/the-basics/devices/capabilities), [Device lifecycle/capability methods](https://apps-sdk-v3.developer.homey.app/Device.html), [Orbis Routing v3](https://docs.tomtom.com/routing-api/documentation/tomtom-orbis-maps/v3/calculate-route), [Orbis Incident Details v2](https://docs.tomtom.com/traffic-api/documentation/tomtom-orbis-maps/v2/traffic-incidents/incident-details).
