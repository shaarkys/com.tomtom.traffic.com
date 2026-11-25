# EV Journey Planner

An EV Journey device represents one trip. Multiple trips can use the same vehicle profile. Tap the device’s refresh button or run **Calculate EV journey** to request a plan. You can also test a route explicitly while pairing. Adding a journey, restarting the app, changing a profile or receiving a battery update does not request an EV route.

## Set up a journey

1. Enable **Long Distance EV Routing** on the TomTom key in the app settings. Under the request limits, choose how many EV routing attempts Homey may make. Address searches also require access to the existing geocoding service. Coordinates, Homey’s home location and saved locations resolve locally.
2. Add an **EV Journey** device. Find and confirm the origin, destination and any intermediate points. Select a shared vehicle or create a custom profile using its **usable** battery capacity. Enter the current charge and desired arrival reserve. Any generic starting values are estimates. Use measurements or specifications for the exact vehicle.
3. Select departure now or enter a planned departure, then choose automatic charging stops or a no-stop calculation. A manual weather scenario describes conditions for this particular departure. Use externally supplied weather for dated observations or forecasts.
4. Save the device. After calculating, open its Repair screen for the stop-by-stop itinerary, including available coordinates, operator, arrival and target charge, and charging time. Repair also edits the trip and shared vehicle profiles. Profile edits apply to all journeys that use that vehicle.

## What the planner calculates

The planner first requests a route with `manualFastest` and no charging waypoints. Starting with the desired destination reserve plus the safety margin, it walks TomTom’s cumulative consumption points backwards. When TomTom omits a progress sample at a waypoint, the planner uses the reported arrival charge for that leg. Conflicting readings at the same location leave feasibility or the departure recommendation unknown. An uphill stretch can determine the minimum even if the final descent recovers energy. The calculation checks usable capacity at each point and cross-checks the reported arrival and reachable distance. The minimum can exceed 100%. Missing or inconsistent progress can leave it unavailable. Recommendations round up to the next tenth of a percent or kWh. The additional kWh refers to charging **before departure to make the no-stop trip**.

If the selected strategy allows stops and the no-stop calculation cannot establish feasibility at the current charge, the planner requests `automaticFastest`. Distance, journey time, consumption and arrival charge then describe the selected itinerary. The no-stop departure requirement comes from a separately evaluated stop-free route. Driving time is the total journey time less charging time, including TomTom’s stop overhead. Station details and travel times are estimates. The planner does not check live stall availability, prices or payment acceptance.

The driver exposes current, target, required departure and estimated arrival charge, additional kWh, total and per-100-km consumption, distance, driving and charging time, total time, stop count and summary, planning and weather status, calculation time, and the battery reading’s source and timestamp. Unavailable numeric fields are left empty. **Get last result** retrieves the historical observation and its freshness flag even when updated inputs require another calculation.

If only the explicitly configured critical arrival reserve can be met, the result displays the selected itinerary and its actual arrival charge. The status `critical_reserve_only` means the desired target was missed. If the charging-stop request fails after a successful no-stop calculation, `automatic_unavailable` preserves that calculation and exposes a safe `automatic_error` code. Its distance, energy and stop count describe only the no-stop route. Feasibility of an automatic itinerary is unknown.

## Vehicle model

TomTom limits regeneration when the battery is full. If the battery starts full or reaches capacity on the route, the response can hide energy that a lower departure charge would have recovered. The app leaves the minimum departure charge unavailable and reports the reason through `departure_estimate_error`. The arrival and reachability estimates still apply to the actual starting charge.

Capacity and reserves are in kWh and percent respectively. Enter the vehicle’s measured consumption as 1–25 distinct speed and consumption pairs. Charging uses up to 20 battery support points, plus the compatible plugs and the power limits of the vehicle’s AC or DC equipment. Example JSON formats are shown below. The values illustrate units and syntax only.

```json
{
  "consumptionCurve": [[30, 14], [80, 17], [120, 23]],
  "chargingCurve": [[0, 80], [60, 70], [85, 40], [100, 10]],
  "connectors": [
    {"currentType": "DC", "plugTypes": ["Combo_to_IEC_62196_Type_2_Base"], "maxPowerInkW": 80},
    {"currentType": "AC3", "plugTypes": ["IEC_62196_Type_2_Outlet"], "maxPowerInkW": 11}
  ]
}
```

The first curve pairs km/h with kWh/100 km. The second pairs battery percent with kW. The adapter converts the latter to kWh support points in TomTom’s recommended `chargingParameters` body. It uses piecewise-linear interpolation and supplies one shared battery curve plus compatible connectors. TomTom’s older `chargingModes` uses a different time-to-charge representation. Optional inputs include mass in kg, acceleration and recuperation efficiencies, elevation efficiencies, base auxiliary load and stop overhead. [Charging parameters](https://docs.tomtom.com/electric-vehicle/ev-routing/charging-parameters/general-info) · [Consumption model](https://docs.tomtom.com/electric-vehicle/ev-routing/consumption-model-integration) · [Parameter mapping](https://docs.tomtom.com/electric-vehicle/ev-routing/api-requirements/online-routing-api)

## Weather estimates

Weather adjustment takes place in Homey before routing. Its optional coefficients default to zero so a measured baseline can include effects the driver already observes.

- The percentage applied to the speed-consumption curve combines an explicit correction, rainfall in mm/h times the user’s rain coefficient, and estimated headwind in km/h times the user’s headwind coefficient. The combined correction is limited to −30% through +75%.
- Wind direction is the direction the wind **comes from**. The model projects it onto the direct initial bearing for a single leg between 1 and 300 km, away from the pole. Curved roads can have a different heading. It gives no tailwind credit.
- Extra HVAC demand adds to the base auxiliary kW. An explicit HVAC value overrides the temperature estimate. Otherwise the model multiplies degrees below the reference temperature (default 18 °C) by the user’s heating coefficient, capped at 15 kW. Driving and charging conditions along a long route can differ from the supplied scenario.
- External weather requires a validity interval covering the requested departure. A manual scenario without explicit dates is bound to a three-hour window beginning at the selected departure, or at entry time for departure now. Changing the departure keeps the original window. Missing or out-of-window weather uses the base model with a **missing** or **stale** status. Weather status identifies the input source, and the weather-adjusted token records whether the vehicle model actually changed.

## Advanced Flow examples

| When | Then |
| --- | --- |
| A vehicle integration reports a new battery percentage | Set current EV battery SoC on one journey using that vehicle. Every journey sharing the profile sees the update. |
| A weather integration provides a forecast for the trip | Update the journey weather scenario. Supply its validity interval with a timezone. |
| A departure reminder runs | Calculate the journey. Use the action’s own required departure SoC, additional kWh, feasibility or charging-stop summary in the next card. |
| Additional charging becomes necessary | Send a notification with the result. Use a separate Flow if you want to control a charger. |

Other actions refresh the journey, set the arrival target or departure, and retrieve the last successful result. Conditions check whether the vehicle can reach its destination without charging, can complete the selected plan, needs additional charging, falls below an arrival threshold, has fresh data, or used weather adjustments. Conditions read local state. Triggers cover calculation completion, charging becoming necessary, a departure-SoC threshold crossing, infeasibility and a planning-status change. Thresholds and transition baselines persist across restarts.

## Requests, storage and access

The EV adapter posts to `/routing/1/calculateLongDistanceEVRoute/{locations}/json` on `api.tomtom.com`. The API key is a query parameter on this endpoint. Diagnostics record the product, HTTP status and elapsed time. TomTom’s endpoint still lists `vehicleEngineType=electric` as required despite marking the field deprecated. The existing Route driver continues to use Orbis v3. EV planning uses the routing response for station details and requires no EV Search or weather-provider subscription. Your TomTom account agreement governs service access and permitted use of its results. [Endpoint contract](https://docs.tomtom.com/long-distance-ev-routing-api/documentation/tomtom-maps/long-distance-ev-routing) · [TomTom terms](https://docs.tomtom.com/legal/terms-and-conditions)

TomTom lists 2,500 free EV requests per month. Homey’s default is **500 attempts** in the existing rolling usage window. Set the local limit to zero to disable new EV requests. A fresh calculation normally costs one or two requests. A transient failure may add one retry per request. The existing TomTom API device shows EV attempts and remaining local budget. Requests made by other apps sharing the key are outside Homey’s ledger. [TomTom pricing](https://docs.tomtom.com/pricing)

Profiles live in app settings. Journey inputs, the last normalized result and trigger baselines live in the device store. Matching requests in flight share the work. Reuse of completed requests respects provider cache directives and is capped at one minute. A saved observation is eligible for fresh conditions for up to 15 minutes and expires sooner when inputs, departure or applicable weather change. A Flow-supplied battery reading expires after 24 hours. Supply a new reading or explicitly confirm a manual value before calculating again.

EV and ordinary requests share the same start-time spacing and usage ledger. One EV request can run alongside one ordinary request so long-distance calculations do not occupy the existing traffic request slot. A future `Retry-After` on a transient EV failure blocks that product until the indicated time. A new on-demand calculation can then retry.

## Camera and dashboard widget

Open **Route map** on the EV Journey device after calculating. The camera shows the selected itinerary from A to B. A green lightning pin marks each planned public charging stop at the road location used by the route. Repair shows the corresponding stop details.

On a Homey dashboard, add the app’s EV Journey widget and select one journey. The widget uses the same camera frame and offers a manual calculation. Opening the camera, opening the widget and reading its status use the existing result without requesting a new TomTom route or map.

**Show route map** is enabled by default in the journey’s advanced settings. A new path uses the shared Map Display budget for its basemap and, when needed, the TomTom copyright caption. The route and pin overlay is drawn locally. Turn the setting off to use EV planning without Map Display access. An unavailable basemap or missing route geometry leaves the numeric journey result usable. Frames and route shapes are held in memory. After an app restart, calculate again to create the frame. Changing the journey or letting the calculation expire clears the current frame.

## Homey smoke test

With an authorized test installation and key, pair two journeys sharing a profile. Confirm pairing alone leaves the EV counter unchanged. Set the profile SoC through Flow and check both devices. Calculate a short trip, then a longer trip that requires a compatible charger. Compare the reported distance, charge reserve, charging minutes and stop details with the returned itinerary. Repeat with expired weather, then verify a fresh forecast uses the configured coefficients. Repair one destination, restart the app, and check the saved inputs, historical result and counters. Run an existing Route Flow and open its widget to check backward compatibility.

For the camera and widget, select the same EV journey in both views. Calculate a trip with a public charging stop and compare its lightning pin with the stop in Repair. Reopen both views and check that the EV and Map counters hold steady. Switch off **Show route map**, change the destination, then re-enable and calculate. Check that both views show only the new trip.
