# Route map camera image

Each route device registers a Homey camera image named **Route map**. The default-enabled **Show route map** setting controls generation. The existing primary route's geometry is drawn over a TomTom Static Image background, with a green A (start), red B (end) and the caption returned by TomTom's Copyrights API. The map represents the path, without changing travel times, incident markers or alternatives drawn into it.

The first successful route observation generates the image. Subsequent observations compare the existing geometry fingerprint: unchanged geometry and Homey image reads make no map requests. Viewing the image streams the existing PNG; it never exposes a provider URL or API key. Route changes regenerate it asynchronously, so map latency/failures do not turn a successful traffic refresh into an error. Only one generation runs per device; the latest route wins. Configuration changes, disabled maps and deleted devices cannot publish obsolete results.

The current image is held in memory only. Restarting the app loses it, and the next successful route refresh generates it again. There is no map history or disk cache in the app. Failed generation shows an unavailable placeholder and is retried on a later route observation after a 15-minute cooldown, subject to the shared request manager's limits. Disabling maps shows a disabled placeholder. Missing geometry, polar coordinates beyond 85 degrees, routes spanning the antimeridian, oversized responses and unsupported attribution text fail safely rather than showing a misleading image.

## Requests and accounting

- Static map: `GET /map/1/staticimage`, one request per generated path image, plus bounded retries on transient failures.
- Copyright caption: `GET /map/2/copyrights/caption.json`, shared across route devices while the response's cache directives permit it (at most 24 hours). The live sample returned `©TomTom` with a 24-hour max-age.
- Both consume the new local `maps` budget, default 1,000 attempts in the same rolling window as other products. This is an app safety cap, not a statement of TomTom account entitlement. Zero disables map requests. Background map work obeys the existing 90% reserve.
- The TomTom API usage device gains **Map calls** and **Maps remaining** with Insights, preserving its identity and ledger. Total counters now include maps. App settings expose the new budget.

Static Image requires a query-string key. The app fetches it internally with redirects disabled, passes only the resulting PNG to Homey and logs safe error codes. Explicit `no-store`/`no-cache` map responses are not retained. The tested static endpoint returned no cache-control, expiry or ETag headers; this implementation holds only the current derived display frame in memory. This technical behavior is not a determination of the user's contractual caching/redistribution rights; the existing provider-terms release review remains applicable.

## Rendering and compatibility

The new production dependency is `pngjs@7.0.0` (MIT, no runtime dependencies, Node >=14.19), compatible with the app's Node >=22 target. It decodes and encodes PNGs in JavaScript without platform-specific native binaries. The image is 640 × 428 pixels: 640 × 400 for the map and a separate attribution footer. PNG dimensions and response size are checked before decoding; drawing work is bounded. Static Image v1's 512-pixel base world scale was established by inspecting the live overlay against the returned road map.

The renderer and image lifecycle are in `lib/map-renderer.js` and `lib/route-image.js`. The routing normalizer retains the primary geometry; existing Flow tokens remain unchanged. No app version was bumped. Existing route/device IDs, settings, histories and Flows are retained. Only the two map counters are added to existing API usage devices.

## Verification

Executed: 67 passing Node tests, clean ESLint, publish-level Homey validation, generated manifest inspection and whitespace checks. Coverage includes projection/viewport bounds, malformed geometry/PNGs, stable image reads, route-change redraws, concurrent observations, failure isolation, cooldown/recovery, reset/deletion races, disable behavior, map quota/body limits, attribution reuse and existing-account migration. `npm audit --omit=dev` reports zero vulnerabilities; the full install audit reports nine high-severity findings in the existing development dependency tree, which was not upgraded in this feature.

Six authorized live requests were used: an initial static image and caption check, then one public Kuřim–Brno route, its caption and map, followed by a corrected-scale map. The final overlay was visually inspected and aligned with the road background. The credential was held in the test process only, never written to source or fixtures. This establishes sample provider integration and rendering, not physical Homey runtime behavior.

After installing the update, keep the paired routes, refresh one and open **Route map**. Confirm A/B alignment. Reopen the image and refresh the same route: Map calls should stay unchanged if the path is identical. Change the route through repair or a preference that actually produces a different path and confirm one new image. Disable/re-enable **Show route map**, restart the app, and inspect the two map Insights series on the API usage device. Map generation is asynchronous, so the camera can briefly show an updating placeholder after traffic values have refreshed. No installation, publication, commit or push was performed by this implementation session.

Sources: [Homey images](https://apps.developer.homey.app/advanced/images), [Device camera image API](https://apps-sdk-v3.developer.homey.app/Device.html#setCameraImage), [TomTom Static Image](https://docs.tomtom.com/map-display-api/documentation/tomtom-maps/v1/raster/static-image), [Copyright captions](https://docs.tomtom.com/map-display-api/documentation/tomtom-maps/v2/copyrights/copyrights), [pngjs](https://github.com/pngjs/pngjs).
