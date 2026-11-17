# Home Assistant reference integration review

Research date: 2026-11-16. This is a source review, not a runtime test. Repositories were inspected through GitHub at the revisions below; branches, releases and issue lists may subsequently change. Recommendations target native Homey SDK v3 and the current Orbis contracts described in [API_RESEARCH.md](API_RESEARCH.md).

## 1. Sources and licensing

| Project | Inspected revision | Observed license | Relevant dependency evidence |
|---|---|---|---|
| [somansch/tomtom](https://github.com/somansch/tomtom) | [`bdf4934ff78e0030d1c74c264c0d74e80fa3caea`](https://github.com/somansch/tomtom/tree/bdf4934ff78e0030d1c74c264c0d74e80fa3caea), latest observed release v1.3.1 | [MIT, copyright 2026 somansch](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/LICENSE) | Manifest has no additional Python `requirements`; relies on HA components/runtime. This does not establish that bundled assets or all HA dependencies share that license |
| [golles/ha-tomtom-travel-time](https://github.com/golles/ha-tomtom-travel-time) | [`9b351012982496b7478e3bcf30ea08365bb2084b`](https://github.com/golles/ha-tomtom-travel-time/tree/9b351012982496b7478e3bcf30ea08365bb2084b), latest observed release v0.1.7 | [MIT, copyright 2025–2026 golles](https://github.com/golles/ha-tomtom-travel-time/blob/9b351012982496b7478e3bcf30ea08365bb2084b/LICENSE) | Manifest pins `tomtom-apis==0.1.4`; Python project requires Python ≥3.14.2 and current HA. Source manifest version differs from release tag |
| [golles/tomtom-apis-python](https://github.com/golles/tomtom-apis-python) | [`4022880a89f691164297570dc2c5402e3dd56f5d`](https://github.com/golles/tomtom-apis-python/tree/4022880a89f691164297570dc2c5402e3dd56f5d), inspected as 0.1.4 dependency source | [MIT, copyright 2024–2026 golles](https://github.com/golles/tomtom-apis-python/blob/4022880a89f691164297570dc2c5402e3dd56f5d/LICENSE) | Declares aiohttp, geojson, mashumaro and orjson; Python client is not a Homey dependency |

Actual LICENSE files and dependency declarations were read. A complete transitive license audit of Python packages/frontend assets was not performed because none is being adopted. Before future copying, audit the exact selected artifacts and transitive code, not merely the top-level repository badge. MIT permits reuse subject to its notice conditions; translation to JavaScript does not remove those obligations. Keep the Homey app's GPLv3 license while preserving any included MIT notices and texts.

No implementation, fixtures, artwork or source comments were copied into this app during research. Architectural observations below are independently expressed. `THIRD_PARTY_REFERENCES.md` is intentionally not created until actual adoption occurs.

## 2. Reference A — somansch/tomtom

### Architecture and useful behavior

The project combines live routes, geographic-area/tracker queries, incident data, route planning and frontend presentation. Its core is a shared API/client and usage layer with HA coordinators and config entries. It is much broader than the proposed Homey MVP.

Relevant inspected files under `custom_components/tomtom/`:

| File | Findings | Recommendation |
|---|---|---|
| [`api.py`](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/custom_components/tomtom/api.py) | REST requests, routing/geocoding/incident parsers, request gate, usage, geometry helpers and persistent detail cache | **Reimplement** a smaller endpoint-specific Orbis client; adapt separation of concerns, not legacy contracts |
| [`coordinator.py`](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/custom_components/tomtom/coordinator.py) | Route refresh, traffic-section membership, slower detail enrichment, schedule windows, first-seen state and geometry changes | **Adapt patterns** into Homey scheduler/device lifecycle; do not port HA coordinator mechanics |
| [`route_match.py`](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/custom_components/tomtom/route_match.py) | Mean-latitude projection, distance to polyline and spatial grid; its own comments distinguish proximity from authoritative routing sections | **Defer** geometry matching; primary MVP uses provider section evidence. If later translating helpers, retain attribution and add independent edge-case tests |
| [`quota.py`](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/custom_components/tomtom/quota.py) | Usage estimates, warning thresholds, configurable incident daily limit | **Adapt policy**, but reserve before dispatch and enforce independent product caps |
| [`config_flow.py`](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/custom_components/tomtom/config_flow.py) | Endpoint choices, address confirmation, route review, optional return route, schedule/detail options and edit paths | **Adapt UX sequence** into Homey pair/repair; simplify advanced controls |
| [`planner.py`](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/custom_components/tomtom/planner.py) | HA websocket search/preview/save routes, defaults and route report output | **Do not port transport/UI**; reuse the idea of explicit preview before saving, implemented through supported Homey pairing handlers |
| [`const.py`](https://github.com/somansch/tomtom/blob/bdf4934ff78e0030d1c74c264c0d74e80fa3caea/custom_components/tomtom/const.py) and manifest | Configuration/category defaults, service limits and HA metadata | **Reimplement** stable app-owned IDs from current Orbis strings; do not copy legacy numeric codes as a new API contract |

### API generation and parsing risks

The client uses legacy Routing `/routing/1`, Search `/search/2`, Traffic Incident Details `/traffic/services/5` and Flow tile APIs. Routing requests ask for legacy timing fields such as `computeTravelTimeFor=all`. The parsed free-flow/historical timing and numeric incident assumptions cannot simply be renamed into Orbis v3.

The geocoder requests one result and uses the first. Pairing includes a confirmation step, which is useful, but the raw lookup is not a safe unattended ambiguity strategy. Homey dynamic queries must reject ambiguity or use previously confirmed coordinates. Do not invent a provider confidence score absent from the current contract.

Incident processing starts from route sections and enriches event IDs, which is preferable to treating every bbox event as on-route. However, the legacy join removes prefixes and reconstructs a `TTI-<model>-<event>` ID using a hardcoded model prefix with probes. **Do not adopt that workaround for Orbis.** Require a direct, verified ID contract; otherwise retain basic section-derived monitoring.

### Scheduling, cache and budgets

The inspected request gate paces traffic installation-wide and limits concurrency. Usage is shared rather than independently allocated to every entity. Live-route and detail cadences are separate, and overnight windows belong to their starting weekday. These are useful policies to preserve independently in Homey.

Details are cached persistently for up to 14 days with a 3,000-entry bound, keyed by event/language; once-known details can be reused instead of refreshed on every route poll. That controls calls, but is neither evidence of lawful retention nor proof that a cached severity/description is current. Homey should use a shorter bounded cache, retain distinct observation times and never let old enrichment overwrite newer routing-section facts.

The local usage implementation counts completed responses, schedules delayed saves, and tracks an exhausted-product state partly in memory. A request that times out after reaching TomTom may still be billable. Homey should debit before dispatch, conservatively keep uncertain debits, retain product-specific blocked state and document power-loss limitations. Never reset counters on route deletion or key rotation.

Its quota handling distinguishes a structured insufficient-funds response from authentication errors. The request code also uses a short retry path for 429. Current TomTom documentation says 429 can indicate exhausted usage or prepaid balance; Homey must not assume every 429 is short-term QPS pressure or shorten a provider's long Retry-After value. The inspected default daily Details cap of 80 fits 2,480 calls in a 31-day month, but leaves little reserve under the 2,500 allowance. Prefer explicit monthly/rolling caps and an interactive reserve.

### Events and defects informing the design

Coordinator geometry signatures detect changed routes; first-seen persistence reduces repeated notifications after restart. These ideas do not by themselves distinguish clearing, no-longer-observed and route avoidance. Homey needs the explicit lifecycle in [ARCHITECTURE.md](ARCHITECTURE.md#g-data-models-and-responsibilities), including baseline initialization and successful-observation grace periods.

The observed [v1.3.0 release](https://github.com/somansch/tomtom/releases/tag/v1.3.0) describes fixes around quota failures, midnight schedules, enrichment failure affecting route availability, restart notifications and stale planner previews. Treat these as concrete regression scenarios: quota refusal should not delete configuration; failed optional enrichment should not discard valid routing; restart should not replay unchanged incidents; previews must match the configuration being saved. The observed v1.3.1 change concerns frontend loader retry behavior and does not validate Homey API behavior.

The recursively inspected tree had no dedicated test suite directory. CI/static validation is not equivalent to unit coverage of incident identity, geometry or budgets. The public issue response returned no items at inspection time; that is not proof of defect-free behavior. No upstream tests were run.

Do not import the dashboard, HA entity-per-incident presentation, tile proxy, extra third-party traffic sources, speed-camera feeds or their storage policies. They expand permissions, rights review and maintenance without meeting an essential Homey requirement.

## 3. Reference B — golles/ha-tomtom-travel-time

### Architecture and useful behavior

This is a focused travel-time integration: config flow resolves locations/options; a coordinator calls a separately packaged TomTom client; sensors project duration, distance and delay. It is a useful simplicity reference but does not provide the full incident lifecycle or shared product budgeting needed here.

Relevant inspected files under `custom_components/tomtom_travel_time/`:

| File | Findings | Recommendation |
|---|---|---|
| [`coordinator.py`](https://github.com/golles/ha-tomtom-travel-time/blob/9b351012982496b7478e3bcf30ea08365bb2084b/custom_components/tomtom_travel_time/coordinator.py) | Resolves every route location; passes options; reads first route summary; wraps failures with safer errors | **Adapt validation/error patterns**; implement direct Orbis mapping and preserve seconds until display |
| [`helpers.py`](https://github.com/golles/ha-tomtom-travel-time/blob/9b351012982496b7478e3bcf30ea08365bb2084b/custom_components/tomtom_travel_time/helpers.py) | Coordinate parsing, HA entity/zone lookup, geocoding; rejects unresolved entity values instead of geocoding them | **Reimplement parser** for Homey text/tag inputs; never enumerate external HA/Homey entities |
| [`config_flow.py`](https://github.com/golles/ha-tomtom-travel-time/blob/9b351012982496b7478e3bcf30ea08365bb2084b/custom_components/tomtom_travel_time/config_flow.py) | Key/location validation, selectable route preferences, reconfiguration and interval options | **Adapt UX principles**; native Homey repair/settings keep a stable device UUID |
| [`sensor.py`](https://github.com/golles/ha-tomtom-travel-time/blob/9b351012982496b7478e3bcf30ea08365bb2084b/custom_components/tomtom_travel_time/sensor.py) | Duration, distance, delay sensors and config-entry-derived identities | **Reimplement** using Homey capabilities; one route device instead of three HA entities |
| [`model.py`](https://github.com/golles/ha-tomtom-travel-time/blob/9b351012982496b7478e3bcf30ea08365bb2084b/custom_components/tomtom_travel_time/model.py) | Small data models | **Adapt minimality**; add explicit completeness/freshness and incident provenance |
| [`diagnostics.py`](https://github.com/golles/ha-tomtom-travel-time/blob/9b351012982496b7478e3bcf30ea08365bb2084b/custom_components/tomtom_travel_time/diagnostics.py) | Redacts configured API key | **Strengthen independently**: Homey diagnostics must also redact addresses, coordinates and names |
| [`tests/`](https://github.com/golles/ha-tomtom-travel-time/tree/9b351012982496b7478e3bcf30ea08365bb2084b/tests) | Coordinator/helper tests inspected, plus sensor/diagnostic test organization and fixtures | **Adapt scenarios**, not HA testing framework or real-location fixtures |

### Behavior to retain and change

The coordinator obtains every location before routing and refuses an unresolved input. This avoids silently dropping a waypoint or endpoint and calculating a different journey. The Homey app should preserve that invariant even though MVP uses only two endpoints.

Travel duration and delay are rounded upward to whole minutes in the coordinator, while distance is converted to kilometres. Homey should keep seconds/meters in normalized models and round only at capability/token formatting boundaries. Early rounding can produce surprising threshold crossings and loses useful precision.

The helper understands HA identifiers, but Homey should consume ordinary text/coordinates from tags instead of depending on vehicle brands or another app's internal objects. Like Reference A, first-result geocoding is insufficient for unattended ambiguous text. Confirm candidates during pairing and reject ambiguous action input.

The inspected coordinator handles timeout/client failures and sanitizes HTTP errors. Nevertheless, literal key replacement alone is not a complete secret/privacy strategy, and debug logging resolved locations is inappropriate for default Homey diagnostics. Build safe errors from allowed fields rather than serializing raw request objects.

The client uses legacy routing response names through `tomtom-apis==0.1.4`. Neither that wrapper nor its Python runtime/dependencies should enter Homey. Its separate client package is useful evidence of keeping transport distinct from sensors, not a reason to introduce a new JavaScript package or generic provider abstraction.

There is no comparable shared monthly budget/cache/incident lifecycle in this focused integration. Five-minute polling per configured entry can look cheap in isolation while concurrent Homey devices and Flows exceed product quotas. Add the common request manager before background monitoring.

### Tests, recent changes and reported defects

The inspected coordinator/helper tests cover request failures, timeouts, error redaction, configurable intervals and unresolved location handling. Use equivalent synthetic Node tests, including errors after a provider request might already have been billed. Tests were reviewed, not run against HA or TomTom.

[PR #316](https://github.com/golles/ha-tomtom-travel-time/pull/316), addressing issue #292, fixes unresolved HA location inputs that could previously be omitted and produce an unintended route. This directly motivates the Homey rule that every endpoint must resolve or the calculation fails. [PR #317](https://github.com/golles/ha-tomtom-travel-time/pull/317) concerns configurable updates and safer errors. The observed v0.1.7 release includes that work; v0.1.6 contains the location fix. Recent dependency/lock maintenance is not evidence that all runtime or privacy issues are resolved.

The inspected open-issue list chiefly exposed dependency maintenance; it was not an exhaustive audit of historical defects. No absence-of-bugs claim is made.

## 4. Cross-project decisions for Homey

| Concern | Reference approaches | Native Homey possibility | Proposed decision |
|---|---|---|---|
| Persistent journey | HA config entries and multiple sensors/entities | One driver/device with multiple capabilities | Directional route UUID; retain identity during edits |
| Dynamic queries | Planner websocket UI or entity-derived coordinates | Text action arguments with per-execution Advanced Flow tokens | App-level actions sharing the same services, no “last result” global |
| Monitoring | HA coordinator intervals | App-owned scheduler plus device lifecycle | One timer/queue, explicit schedules, cleanup and revision checks |
| Incidents | A uses route sections, enrichment and geometry helpers; B lacks full incident monitoring | Custom device triggers and state | Section evidence first, optional verified enrichment; no clearance inference |
| Geocoding | Search then first result; A confirms in configuration | Custom candidate selection in pair/repair | Explicit confirmation, deterministic dynamic ambiguity errors |
| Budget | A shared usage/quota; B simple recurring calls | App settings persistence and shared service | Per-product pre-dispatch reservation with conservative limits |
| History | HA sensor history/storage | Numeric capability Insights | Technical fit, but disabled until provider rights are established |
| Reconfiguration | Config/options/reconfigure flows | Settings and repair | Stable UUID plus revision invalidation, preserve Flow IDs |
| Dependencies | Python clients/HA frontend/runtime | Built-in Node HTTP and supported SDK | No new production dependencies for MVP |
| Testing | A limited visible unit-test evidence; B focused pytest suite | Node built-in runner and mocked Homey boundaries | Synthetic pure/integration tests plus separately authorized hardware validation |

No direct code reuse is currently recommended for the core API client: the API generation and platform lifecycle differ materially. Well-tested small geometry helpers could become useful later, but only after a demonstrated requirement, exact source attribution and edge-case testing. Prefer independently implementing the compact core over translating broad HA subsystems.

## 5. Conditions before actual reuse

For any later copied or materially adapted code, record repository, author/copyright, exact file and revision, adopted portions and modifications in `docs/THIRD_PARTY_REFERENCES.md`. Include the required license text in the distributed package, not only a source URL. Audit nested/bundled code and assets separately. Preserve concise source attribution in implementation where helpful.

Upstream release notes and passing tests do not establish Homey SDK compatibility, current Orbis schema correctness, Czech road coverage, or provider data rights. Those remain independent verification tasks in the implementation roadmap.
