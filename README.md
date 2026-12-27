# Moto ETA

A phone-style map that shows how long a trip takes by motorcycle when you lane-split, next to the car time.

It uses the Google Maps JavaScript API, Places API (New), and Routes API with live traffic. There is no build step. Open `index.html` from any web server.

## Speed rules

- In traffic: traffic speed plus your delta (+5 to +15 mph), never over 85 mph.
- On open road: up to 90 mph.
- On clear roads where cars normally go under 55 mph: same pace as a car.

Search a place and you get up to three routes, each with motorcycle and car times. Pick one and hit Start for the steps.

Traffic is always live. Google reports where the slow stretches are but not their speed, so the app works it out from the trip's delay.

## The API key

`config.js` holds a browser key, which every visitor can see. In Google Cloud, restrict it to your site's address and to the three APIs above.

Times are estimates, not safe or legal speeds. Lane-splitting laws vary by state.
