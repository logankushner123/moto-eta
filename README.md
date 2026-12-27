# Moto ETA

A phone-style map that shows how long a trip takes by motorcycle when you lane-split, next to the car time.

It uses the Google Maps JavaScript API, Places API (New), and Routes API with live traffic. There is no build step. Open `index.html` from any web server.

## Speed rules

- In traffic: traffic speed plus 5 to 15 mph, never over 85 mph.
- On regular roads: 0 to 20% over the road's normal speed, even when passing traffic.
- On open freeway: up to 90 mph.
- It starts at +10, 6% and 90, then learns the rider's real pace from GPS during live directions. This stays on the phone.

Search a place and you get up to three routes, each with motorcycle and car times. Add up to three stops, or pick a time to leave at or arrive by. Hit Start for live directions with voice.

Search a kind of place, like "gas station", "restaurants" or "thai food", to list the closest open ones first. Search a name, like "taco bell", to list every one nearby. While adding a stop, it searches along the route. Google gives 5,000 of these a month free, and each search uses two.

Home and Work are kept only on your phone. The map is always dark.

To show it like an app on iPhone: open it in Safari, tap Share, then Add to Home Screen.

## Map colors

Google only takes colors from the code on a map that can't turn, so the planning map and the riding map are separate. To color both, import `map-style.json` as a map style in Google Cloud, link it to a JavaScript vector map ID (dark mode, rotation on), and add `window.MOTO_MAP_ID = 'your id';` to `config.js`.

## Google usage

Google gives 1,000 free routes a month on this key. Each route search uses one. Live directions use one more about every 10 minutes, and one each time you go off route. "Arrive by" can use two. The menu shows what is left, counting only the phone you are on.

For future trips Google gives the total delay but not where it is slow, so those motorcycle times are a rougher guess.

Traffic is always live. Google reports where the slow stretches are but not their speed, so the app works it out from the trip's delay.

## The API key

`config.js` holds a browser key, which every visitor can see. In Google Cloud, restrict it to your site's address and to the three APIs above.

Times are estimates, not safe or legal speeds. Lane-splitting laws vary by state.
