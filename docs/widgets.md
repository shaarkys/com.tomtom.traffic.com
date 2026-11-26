# Route dashboard widgets

In the Homey dashboard editor, add **Route overview** or **Route status** from TomTom Traffic & Travel Time and select a route device. Add a separate widget instance for each route you want to follow.

| Widget | Contents |
| --- | --- |
| Route overview | Map, travel time, distance, traffic delay, arrival, incident count and up to three incident descriptions |
| Route status | Compact travel time, distance, traffic delay, arrival and incident count |

Travel times below 60 minutes are displayed in minutes; longer journeys use hours and minutes. Values are rounded down to whole minutes, with positive values below one minute shown as `<1 min`. Distance is shown in kilometres. Widgets use the Homey language by default and respect an explicit English or Czech selection in app settings.

**Traffic delay** is the delay reported by TomTom. **Without reported delay** subtracts that delay from the journey duration. This is not a learned commute average or a historical comparison. Arrival is TomTom's estimate from the displayed observation and is hidden when that observation becomes stale.

**Current**, **Partial**, **Last known** and **Waiting** distinguish fresh, incomplete, stale and missing data. Unknown incident counts and missing metrics use a dash, not zero. Up to three incident entries are displayed; the count includes all reported route incidents. Descriptions depend on the route's incident-detail settings and provider availability.

## Requests and maps

The visible widget reads the app's in-memory route snapshot every 30 seconds. These reads do not contact TomTom. While the map is being generated, Route overview checks the local cache every three seconds. Once a map is ready, its bytes are fetched when the path or its visible traffic highlights change. The original map and attribution footer are displayed without cropping.

**Refresh route** uses the existing manual device refresh, including its request sharing, limits and error handling. This can spend routing/incident requests and, when the path changes, map requests. It works even when scheduled monitoring is off. Opening a widget does not enable monitoring or start a route refresh.

Maps require **Show route map** on the device, a successful route refresh and Map Display API access on the TomTom key. A disabled, waiting or unavailable map is explained in the widget. App restarts clear the in-memory route/map cache; the next scheduled or manual refresh restores it.

## Development and verification

The shared frontend source is in `widget-ui/`. Run `npm run build:widgets` after editing it. This copies the assets into each widget's `public/` directory; Homey serves each widget in its own scope. Do not edit generated public files directly. `widget.compose.json` files are the manifest sources; Homey CLI regenerates root `app.json`.

Run `npm run lint`, `npm test` and `homey app validate --level publish`. Unit tests cover selected-device lookup, cached reads, partial/stale states, map revision checks, refresh errors and duration boundaries. Each widget has a pair of text-free illustrations for the picker, exported as transparent 1024 × 1024 PNGs for light and dark mode.

Browser checks with a mocked Homey bridge cover both layouts, light/dark themes, narrow widths, Czech, quota errors, removed devices, cached-map reuse, manual refresh and page lifecycle cleanup. These do not establish real Homey integration behavior.

### Homey smoke test after an authorized installation

1. Add each widget to a dashboard, choose different route devices, and confirm each shows the selected device's name and values.
2. Enable route maps on one device and refresh it. Check that the map and its attribution appear. Turn maps off and confirm the widget explains the state.
3. Compare journeys below and above 60 minutes with device values. Check distance, incident count, delay and observation time.
4. Leave the dashboard visible without pressing Refresh route. API counters should change only for normal scheduled work; widget reads must not cause extra TomTom calls.
5. Press Refresh route. Confirm the values update through the normal quota controls and unchanged geometry reuses its map.
6. Disable scheduled monitoring and let an observation become stale. Confirm Last known and no arrival estimate, then manually refresh.
7. Switch dashboard theme, test a narrow mobile layout, and delete a selected test route. Confirm the widget offers reselection without showing old metrics.

Reference: [Homey widget documentation](https://apps.developer.homey.app/the-basics/widgets).
