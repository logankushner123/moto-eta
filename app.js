const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt()};`);
const MILE = 1609.344, MIN = 6e4;

/* ---------- ETA math (speeds in mph) ---------- */
const MAX_IN_TRAFFIC = 85, OPEN_BIKE = 90;
const HIGHWAY = 55; // a clear stretch counts as open road when cars normally do this or more
const WEIGHT = { SLOW: 1, TRAFFIC_JAM: 3 };
// The rider's pace is kept per traffic speed. Up to 60 it's mph over traffic, from 60 up it's their own speed in mph.
// Regular roads use a percent over normal, since red lights make "normal" very slow downtown.
const BANDS = {
  crawl: { to: 15, start: 10, min: 0, max: 25, name: 'Under 15' },
  slow: { to: 35, start: 10, min: 0, max: 25, name: '15 to 35' },
  mid: { to: 60, start: 10, min: 0, max: 25, name: '35 to 60' },
  fast: { to: 70, start: OPEN_BIKE, min: HIGHWAY, max: OPEN_BIKE, name: '60 to 70' },
  top: { to: Infinity, start: OPEN_BIKE, min: HIGHWAY, max: OPEN_BIKE, name: 'Over 70' },
  street: { start: 6, min: 0, max: 20 },
};
const OWN = { fast: true, top: true }; // bands that hold a speed, not an amount over traffic
const bandFor = traffic => Object.keys(BANDS).find(k => traffic < BANDS[k].to) || 'top';

// Times each part of the route by car and by motorcycle.
// Google says where it is slow, but not the speed there. So the trip's delay is spread over the
// slow stretches (jams get 3 times the weight), which gives a traffic speed for each one.
// For future times Google gives only the total delay. Then traffic is assumed to run at half the
// normal speed, on as much of the road as it takes to add up to that delay.
// pace(band) gives the rider's number for a band.
function estimate(trip, pace) {
  const street = 1 + pace('street') / 100;
  const free = trip.parts.reduce((t, p) => t + p.hours, 0), delay = trip.car / 60 - free;
  const total = trip.parts.reduce((t, p) => t + p.hours * (WEIGHT[p.kind] || 0), 0);
  const k = total ? Math.max(0, delay) / total : 0;
  const guess = trip.future && !total && delay > 0 ? Math.min(.9, delay / free) : 0;
  const split = (miles, hours, times) => { // a slow stretch
    const traffic = miles / (hours * times), normal = miles / hours, k = bandFor(traffic), p = pace(k);
    let mph = Math.min(MAX_IN_TRAFFIC, OWN[k] ? Math.min(p, traffic + 15) : traffic + p);
    // Off the freeway, passing traffic never means going faster than the rider's usual pace on that road.
    if (normal < HIGHWAY) mph = Math.min(mph, normal * street);
    return { car: hours * times, moto: miles / Math.max(mph, traffic) };
  };
  const clear = (miles, hours) => {
    const normal = miles / hours;
    if (normal < HIGHWAY) return { car: hours, moto: hours / street };
    return { car: hours, moto: miles / pace(normal < 70 ? 'fast' : 'top') };
  };
  const segs = trip.parts.map(p => {
    let t;
    if (WEIGHT[p.kind]) t = split(p.miles, p.hours, 1 + k * WEIGHT[p.kind]);
    else if (guess) {
      const s = split(p.miles * guess, p.hours * guess, 1 + delay / (free * guess)), c = clear(p.miles * (1 - guess), p.hours * (1 - guess));
      t = { car: s.car + c.car, moto: s.moto + c.moto };
    } else t = clear(p.miles, p.hours);
    const normal = p.miles / p.hours, traffic = p.miles / t.car, fast = normal >= HIGHWAY;
    // Which band riding here teaches. On a regular road with barely slow traffic the road sets the pace, so it teaches nothing.
    const band = !WEIGHT[p.kind] ? (fast ? (normal < 70 ? 'fast' : 'top') : 'street') : fast || traffic + 15 <= normal ? bandFor(traffic) : '';
    return { a: p.a, b: p.b, band, normal, traffic, ...t };
  });
  // Any delay with no slow stretch to blame is stops, and the bike waits too.
  const rest = trip.car / 60 - segs.reduce((t, s) => t + s.car, 0);
  segs.forEach((s, i) => { const x = rest * trip.parts[i].hours / free; s.car += x; s.moto += x; });
  return { segs, moto: 60 * segs.reduce((t, s) => t + s.moto, 0), car: trip.car };
}
// Minutes left from a point on the route, in meters from its start.
function timeLeft(est, pos) {
  let car = 0, moto = 0;
  for (const s of est.segs) if (s.b > pos) { const f = Math.min(1, (s.b - pos) / (s.b - s.a)); car += s.car * f; moto += s.moto * f; }
  return { car: car * 60, moto: moto * 60 };
}

/* ---------- Geometry ---------- */
const RAD = Math.PI / 180;
const gap = (a, b) => Math.hypot((b.lng - a.lng) * RAD * Math.cos((a.lat + b.lat) / 2 * RAD), (b.lat - a.lat) * RAD) * 6371008;
const bearing = (a, b) => (Math.atan2((b.lng - a.lng) * Math.cos(a.lat * RAD), b.lat - a.lat) / RAD + 360) % 360;
const ahead = (p, deg, m) => ({ lat: p.lat + m * Math.cos(deg * RAD) / 111195, lng: p.lng + m * Math.sin(deg * RAD) / (111195 * Math.cos(p.lat * RAD)) });
const turnBy = (from, to) => ((to - from + 540) % 360) - 180;
function decode(str) {
  const pts = []; let i = 0, lat = 0, lng = 0;
  const next = () => { let b, n = 0, r = 0; do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << n; n += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < str.length) { lat += next(); lng += next(); pts.push({ lat: lat / 1e5, lng: lng / 1e5 }); }
  return pts;
}
// Nearest point on the route between two distances along it.
function snap(trip, p, lo = 0, hi = Infinity) {
  const kx = Math.cos(p.lat * RAD), { pts, at } = trip;
  let best = { d: Infinity };
  for (let i = 1; i < pts.length; i++) {
    if (at[i] < lo) continue;
    if (at[i - 1] > hi) break;
    const a = pts[i - 1], b = pts[i], x = (b.lng - a.lng) * kx, y = b.lat - a.lat, n = x * x + y * y;
    const f = n ? Math.max(0, Math.min(1, ((p.lng - a.lng) * kx * x + (p.lat - a.lat) * y) / n)) : 0;
    const q = { lat: a.lat + y * f, lng: a.lng + (b.lng - a.lng) * f }, d = gap(p, q);
    if (d < best.d) best = { ...q, d, i, pos: at[i - 1] + (at[i] - at[i - 1]) * f, bearing: n ? bearing(a, b) : best.bearing || 0 };
  }
  return best;
}

/* ---------- Google route -> trip ---------- */
const secs = s => parseFloat(s) || 0;
// Cuts the route wherever a step or a traffic reading changes, so each part has one normal speed and one traffic kind.
function readRoute(r, names, future) {
  const pts = decode(r.polyline.encodedPolyline), at = [0];
  for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + gap(pts[i - 1], pts[i]));
  const scale = r.distanceMeters / (at.at(-1) || 1);
  at.forEach((m, i) => { at[i] = m * scale; });
  const reads = (r.travelAdvisory?.speedReadingIntervals || []).filter(x => WEIGHT[x.speed]).map(x => {
    const a = x.startPolylinePointIndex || 0, b = x.endPolylinePointIndex ?? pts.length - 1;
    return { kind: x.speed, a: at[a], b: at[b], pts: pts.slice(a, b + 1) };
  });
  const parts = [], steps = [], legEnds = [];
  let pos = 0;
  r.legs.forEach((leg, n) => {
    for (const s of leg.steps) {
      const len = s.distanceMeters || 0, hours = secs(s.staticDuration) / 3600, end = pos + len;
      const [text, ...more] = (s.navigationInstruction?.instructions || 'Continue').split('\n');
      steps.push({ a: pos, b: end, text, more, kind: s.navigationInstruction?.maneuver || '' });
      if (len && hours) {
        const cuts = [...new Set([pos, end, ...reads.flatMap(x => [x.a, x.b]).filter(m => m > pos && m < end)])].sort((a, b) => a - b);
        for (let i = 1; i < cuts.length; i++) {
          const a = cuts[i - 1], b = cuts[i], mid = (a + b) / 2;
          parts.push({ a, b, kind: reads.find(x => x.a <= mid && x.b >= mid)?.kind || 'NORMAL', miles: (b - a) / MILE, hours: hours * (b - a) / len });
        }
      }
      pos = end;
    }
    legEnds.push(pos);
    steps.push({ a: pos, b: pos, text: `Arrive at ${names[n]}`, more: [], kind: 'ARRIVE' });
  });
  return { name: r.description || '', line: r.polyline.encodedPolyline, pts, at, parts, steps, legEnds, future, slow: reads, meters: r.distanceMeters, car: secs(r.duration) / 60 };
}

/* ---------- State ---------- */
const HOME = { lat: 37.3349, lng: -121.8881, kind: 'default' }; // downtown San Jose
let view = 'home', gps = null, gpsOff = false, start = HOME, dest = null, stops = [], trips = [], trip = null;
let when = { mode: 'now' }, follow = true, job = 0, nav = null, picking = 'dest', back = 'home';
const load = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const prefs = { ...load('moto-eta') };
$('roads').checked = !!prefs.roads;
let recent = load('moto-eta-places');
recent = Array.isArray(recent) ? recent.filter(p => p?.id && p.name) : [];

/* The rider's pace has two parts: their usual number for each band, learned over many rides, and how much
   faster or slower than usual they're riding today. "Today" moves fast, and starts over after 3 hours without riding. */
const learned = { bands: {}, today: {} };
const okNum = p => Number.isFinite(p?.v) && p.t >= 0;
for (const k in BANDS) learned.bands[k] = okNum(prefs.pace?.bands?.[k]) ? prefs.pace.bands[k] : { v: BANDS[k].start, t: 0 };
for (const k of ['traffic', 'open']) { const p = prefs.pace?.today?.[k]; learned.today[k] = okNum(p) ? p : { v: 0, t: 0, at: 0 }; }
if (prefs.pace?.slow) { // saved by an older version that had one number for all traffic: start from there
  const o = prefs.pace;
  for (const [k, p] of [['crawl', o.slow], ['slow', o.slow], ['mid', o.slow], ['fast', o.open], ['top', o.open], ['street', o.street]]) if (okNum(p)) learned.bands[k] = { v: p.v, t: 0 };
}
const todayFor = band => band === 'street' ? null : learned.today[OWN[band] ? 'open' : 'traffic'];
const usual = band => learned.bands[band].v;
const pace = band => {
  const b = BANDS[band], d = todayFor(band), extra = d && Date.now() - d.at < 180 * MIN ? d.v : 0;
  return Math.round(Math.max(b.min, Math.min(b.max, usual(band) + extra)));
};
const savePace = () => { prefs.pace = learned; save('moto-eta', prefs); };
// Compares each stretch just ridden with the traffic Google reported there.
let last = null;
function learn() {
  const now = { t: Date.now(), pos: nav.pos, trip }, was = last;
  if (!nav.on) { last = null; return; }
  const s = (now.t - (was?.t || 0)) / 1000;
  if (was && s < 3) return; // too short to measure well
  last = now;
  if (!was || was.trip !== trip || s > 20) return;
  const mph = (now.pos - was.pos) / s * 3600 / MILE, seg = estOf(trip).segs.find(x => x.b > (now.pos + was.pos) / 2);
  nav.still = mph < 2 ? (nav.still || 0) + s : 0;
  if (!seg?.band || mph < 0 || mph > 130 || nav.still > 90) return; // bad GPS, or parked
  if (OWN[seg.band] && mph < 40) return; // a jam Google missed says nothing about open road pace
  const x = seg.band === 'street' ? (mph / seg.normal - 1) * 100 : OWN[seg.band] ? mph : mph - seg.traffic;
  const p = learned.bands[seg.band], d = todayFor(seg.band);
  if (d) {
    if (now.t - d.at > 180 * MIN) { d.v = 0; d.t = 0; }
    d.v += (x - p.v - d.v) * s / (240 + d.t + s); // about 4 minutes of riding gets halfway to today's pace
    d.v = Math.max(-15, Math.min(15, d.v));
    d.t = Math.min(600, d.t + s); d.at = now.t;
  }
  p.v += (x - p.v) * s / (900 + p.t + s); // the starting guess counts as 15 minutes of riding
  p.t = Math.min(4 * 3600, p.t + s); // the last few hours in each kind of traffic count most
}
const estOf = t => { const key = Object.keys(BANDS).map(k => pace(k)).join(); if (t.estKey !== key) { t.estKey = key; t.est = estimate(t, pace); } return t.est; };
function setView(v) {
  morph(() => { view = v; document.body.dataset.view = v; $('card').classList.remove('small'); });
  measure(); label();
}
// Runs a change that makes the card taller or shorter, and slides it to the new size.
const EASE = 'cubic-bezier(.32,.72,0,1)', calm = matchMedia('(prefers-reduced-motion:reduce)');
let slide = null, cardH = 0, inside = false, still = false;
function morph(change, from) {
  if (inside) return change();
  const card = $('card'), h = from ?? card.offsetHeight;
  slide?.cancel(); slide = null;
  card.style.height = '';
  inside = true;
  try { change(); } finally { inside = false; }
  cardH = card.offsetHeight;
  if (still || calm.matches || Math.abs(cardH - h) < 2) return;
  const run = slide = card.animate([{ height: `${h}px` }, { height: `${cardH}px` }], { duration: 380, easing: EASE });
  run.onfinish = () => { if (slide === run) slide = null; if (nav && gps && follow) tick(); }; // keep the arrow above the card
}
function measure() { document.documentElement.style.setProperty('--card', `${view === 'search' ? 0 : $('card').offsetHeight}px`); }
new ResizeObserver(measure).observe($('card'));

let toastTimer;
function toast(text, stay) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  if (!stay) toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

/* ---------- Map ---------- */
let map, useMap, traffic, me, from, pin, tag, stopPins = [], lines = [], doneLine, places, Spot;
// Google only names the reason in the console, so catch it there and show it on screen.
let mapError = '';
const logError = console.error;
console.error = (...a) => {
  mapError = /Google Maps JavaScript API error: (\w+)/.exec(a.join(' '))?.[1] || mapError;
  logError.apply(console, a);
};
window.gm_authFailure = () => setTimeout(() => toast(`Google refused the map key ending in ${window.MOTO_KEY.slice(-4)}. Reason: ${mapError || 'not given'}.`, true), 300);

const pinSVG = c => `<svg class="pin" width="36" height="46" viewBox="0 0 36 46"><path d="M18 44C18 34 4 29 4 17a14 14 0 0 1 28 0c0 12-14 17-14 27Z" fill="${c}" stroke="#fff" stroke-width="2"/><circle cx="18" cy="17" r="5.5" fill="#fff"/></svg>`;
// Clean charcoal colors like Apple Maps at night, with shops and extra labels hidden.
function mapStyle() {
  const c = { land: '#2a2b2e', park: '#2c3d31', wild: '#2d332f', water: '#17364f', built: '#323338', edge: '#3d3e44', road: '#4b4d54', case: '#232427', big: '#6f6a5c', bigCase: '#232427', text: '#c9cace', halo: '#232427', waterText: '#7fb0d6' };
  const s = (featureType, elementType, ...stylers) => ({ featureType, elementType, stylers });
  const off = { visibility: 'off' };
  return [
    s('all', 'labels.text.fill', { color: c.text }), s('all', 'labels.text.stroke', { color: c.halo }),
    s('landscape', 'geometry', { color: c.land }), s('landscape.natural.landcover', 'geometry', { color: c.wild }), s('landscape.natural.terrain', 'geometry', off),
    s('landscape.man_made', 'geometry.fill', { color: c.built }), s('landscape.man_made', 'geometry.stroke', { color: c.edge }),
    s('poi', 'geometry', { color: c.built }), s('poi', 'labels', off), s('poi.park', 'geometry', { color: c.park }), s('poi.park', 'labels.text', { visibility: 'on' }),
    s('transit', 'all', off), s('water', 'geometry', { color: c.water }), s('water', 'labels.text.fill', { color: c.waterText }),
    s('road', 'geometry.fill', { color: c.road }), s('road', 'geometry.stroke', { color: c.case }),
    s('road.highway', 'geometry.fill', { color: c.big }), s('road.highway', 'geometry.stroke', { color: c.bigCase }),
    s('road.local', 'labels.icon', off), s('administrative.land_parcel', 'all', off), s('administrative.neighborhood', 'labels', off),
  ];
}
const showTraffic = () => traffic?.setMap(prefs.roads && !dest ? map : null);
async function startMap() {
  if (!window.MOTO_KEY) return toast('The key in config.js did not load. Check that line for a missing quote.', true);
  await new Promise((ok, no) => {
    window.mapReady = ok;
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(window.MOTO_KEY)}&v=weekly&loading=async&callback=mapReady`;
    s.onerror = no;
    document.head.append(s);
  });
  const G = google.maps;
  const [{ Map, TrafficLayer, OverlayView }, lib] = await Promise.all([G.importLibrary('maps'), G.importLibrary('places')]);
  places = lib;
  const makeMap = (el, more) => new Map(el, {
    center: map?.getCenter() || HOME, zoom: 12, colorScheme: 'DARK', backgroundColor: '#2a2b2e', ...more,
    disableDefaultUI: true, gestureHandling: 'greedy', clickableIcons: false, keyboardShortcuts: false,
  });
  // Google only takes our colors on a map that can't turn. So there are two: a clean one for planning,
  // and one that turns with the rider. With MOTO_MAP_ID in config.js (a map style made in Google Cloud), one map does both.
  const maps = {}, id = window.MOTO_MAP_ID;
  useMap = riding => {
    const ride = riding && !id, k = ride ? 'ride' : 'plan';
    if (!maps[k]) { maps[k] = makeMap($(ride ? 'ridemap' : 'map'), id ? { mapId: id, renderingType: 'VECTOR' } : ride ? { renderingType: 'VECTOR' } : { renderingType: 'RASTER', styles: mapStyle() }); listen(maps[k]); }
    map = maps[k];
    $('ridemap').classList.toggle('away', !ride);
    $('map').classList.toggle('away', ride);
  };

  // A plain HTML marker, so it can be styled and turned with CSS.
  Spot = class extends OverlayView {
    constructor(html) { super(); this.el = document.createElement('div'); this.el.className = 'spot'; this.el.innerHTML = html; }
    onAdd() { this.getPanes().floatPane.append(this.el); }
    onRemove() { this.el.remove(); }
    draw() { const p = this.at && this.getProjection()?.fromLatLngToDivPixel(new G.LatLng(this.at)); if (p) this.el.style.transform = `translate(${p.x}px,${p.y}px)`; }
    put(at) { this.at = { lat: at.lat, lng: at.lng }; if (this.getMap() === map) this.draw(); else this.setMap(map); }
    hide() { this.setMap(null); }
  };
  from = new Spot('<div class="from"></div>');
  pin = new Spot(pinSVG('#e0342b'));
  tag = new Spot('<div class="tag"></div>');
  me = new Spot('<div class="me"><svg viewBox="0 0 46 46"><path d="M19 7 30 30 19 25 8 30Z" fill="#fff" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg></div>');
  const listen = map => {
    map.addListener('heading_changed', () => { for (const s of [me, from, pin, tag, ...stopPins]) if (s.getMap()) s.draw(); });
    map.addListener('dragstart', () => setFollow(false));
    map.addListener('click', e => {
      if (view === 'search') return closeSearch();
      if (gps || view === 'nav') return;
      start = { ...e.latLng.toJSON(), kind: 'pin' };
      drawStart();
      if (dest) getRoute(); else toast('Start point moved here.');
    });
  };
  useMap(false);
  traffic = new TrafficLayer(); showTraffic();
  locate();
}
function drawStart() { if (start.kind === 'gps' || view === 'nav') from.hide(); else from.put(start); }
function setFollow(on) { follow = on; $('locate').classList.toggle('on', on && !!gps); }
function clearRoute() {
  pin?.hide(); tag?.hide();
  for (const x of stopPins) x.hide();
  for (const l of lines) l.setMap(null);
  stopPins = []; lines = []; doneLine = null;
}
// The picked route is blue with its slow parts marked. The others are pale, and a tap picks them.
function drawRoutes() {
  clearRoute();
  if (!trip) return;
  const add = (path, strokeColor, strokeWeight, zIndex, pick) => {
    const l = new google.maps.Polyline({ map, path, strokeColor, strokeWeight, zIndex, clickable: !!pick });
    if (pick) l.addListener('click', () => choosing(pick));
    lines.push(l);
    return l;
  };
  const w = nav ? 10 : 7;
  if (!nav) for (const t of trips) if (t !== trip) { add(t.pts, '#1d2126', w + 4, 1, t); add(t.pts, '#7389a8', w, 2, t); }
  add(trip.pts, '#2550dc', w + 4, 3);
  add(trip.pts, '#4493f8', w, 4);
  for (const s of trip.slow) add(s.pts, s.kind === 'SLOW' ? '#f59300' : '#d92d20', w, 5);
  if (nav) doneLine = add([], '#8e949c', w + 4, 6);
  pin.put(trip.pts.at(-1));
  stopPins = trip.legEnds.slice(0, -1).map(m => { const s = new Spot(pinSVG('#e07b00')); s.put(trip.pts[trip.at.findIndex(x => x >= m - 1)] || trip.pts.at(-1)); return s; });
}
function fit(list, fromIndex = 0) {
  if (!map) return;
  const box = new google.maps.LatLngBounds(), wide = innerWidth >= 720;
  for (const t of list) t.pts.slice(fromIndex).forEach(p => box.extend(p));
  map.moveCamera({ heading: 0, tilt: 0 });
  const top = nav ? $('banner').getBoundingClientRect().bottom : 30;
  map.fitBounds(box, { top: top + 40, left: wide ? 470 : 34, right: nav ? 84 : 34, bottom: wide ? 60 : (cardH || $('card').offsetHeight) + 46 });
}

/* ---------- Location ---------- */
let lastFix = null;
function onFix(p) {
  const c = p.coords, now = { lat: c.latitude, lng: c.longitude, acc: c.accuracy || 0, kind: 'gps', t: Date.now(), speed: c.speed, heading: c.heading };
  // Phones leave out speed and direction at times, so work them out from the last spot.
  if (lastFix) {
    const d = gap(lastFix, now), s = (now.t - lastFix.t) / 1000;
    if (now.speed == null || now.speed < 0) now.speed = s > 0 ? d / s : 0;
    if (now.heading == null || !(now.heading >= 0) || now.speed < 1) now.heading = d > 4 ? bearing(lastFix, now) : lastFix.heading;
    if (d > 4 || s > 5) lastFix = now;
  } else lastFix = now;
  const first = !gps;
  gps = now;
  if (nav) return tick();
  me.put(gps);
  if (start.kind === 'default') {
    start = gps; drawStart();
    if (dest) return getRoute();
    map.setCenter(gps); map.setZoom(15);
  } else {
    if (start.kind === 'gps' && !dest) start = gps;
    if (follow && view === 'home') map.panTo(gps);
  }
  if (first) setFollow(follow);
}
let watch = null, precise = true;
function onNoFix(e) {
  if (gps) return;
  // A slow or missing GPS signal gets one more try with the quicker, rougher method.
  if (e && e.code !== 1 && precise) return locate(false);
  if (gpsOff) return;
  gpsOff = true;
  drawStart();
  const why = !e ? 'This browser has no location.' : e.code === 1 ? 'Location is blocked for this site.' : 'Your phone could not find its location.';
  toast(nav ? `${why} Turn it on for live directions.` : `${why} ${start.kind === 'default' ? 'Starting in San Jose. ' : ''}Tap the map to move your start.`);
}
function locate(exact = true) {
  precise = exact;
  if (!navigator.geolocation) return onNoFix();
  if (watch !== null) navigator.geolocation.clearWatch(watch);
  watch = navigator.geolocation.watchPosition(onFix, onNoFix, { enableHighAccuracy: exact, timeout: 12000, maximumAge: exact ? 1000 : 60000 });
}
$('locate').onclick = () => {
  if (!map) return;
  if (!gps) { gpsOff = false; locate(); if (!nav) map.panTo({ lat: start.lat, lng: start.lng }); return; }
  setFollow(true);
  if (nav) return tick();
  if (start.kind !== 'gps') { start = gps; drawStart(); if (dest) return getRoute(); }
  map.panTo(gps); map.setZoom(Math.max(map.getZoom(), 15));
};

/* ---------- Search: Places API (New) ---------- */
const svg = (d, turn = 0) => `<svg class="i" viewBox="0 0 24 24"${turn ? ` style="transform:rotate(${turn}deg)"` : ''}>${d}</svg>`;
const ICON = {
  pin: svg('<path d="M12 21c0-5-7-7-7-12a7 7 0 0 1 14 0c0 5-7 7-7 12Z"/><circle cx="12" cy="9" r="2.5"/>'),
  find: svg('<circle cx="11" cy="11" r="7"/><path d="m16 16 5 5"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  join: svg('<path d="M14.5 6.5a7 7 0 1 0 0 11"/><circle cx="9" cy="12" r="2" fill="currentColor"/><path d="M12 12h10M18 8l4 4-4 4"/>'),
};
let items = [], asked = 0, timer;
function show(list, icon, note = '') {
  items = list;
  $('list').innerHTML = list.map((p, i) => `<li><button type="button" data-i="${i}">${ICON[icon]}<span><b>${esc(p.name)}</b><small>${esc(p.sub || '')}</small></span>${p.away ? `<i>${esc(p.away)} ${p.unit || 'mi'}</i>` : ''}</button></li>`).join('') + (note ? `<li><p>${esc(note)}</p></li>` : '');
}
const forTrip = () => picking === 'dest' || picking === 'stop'; // the other searches set a Home or Work address
function idle() {
  show(recent, 'clock', recent.length || forTrip() ? '' : 'Type an address.');
  if (forTrip()) $('list').insertAdjacentHTML('afterbegin', `<li class="near">${['Gas', 'Food', 'Coffee', 'Parking'].map(n => `<button type="button" data-near="${n}">${n}</button>`).join('')}</li>`);
}
/* Nearby search: "gas station" lists the closest open ones. When adding a stop, it looks along the route instead. */
const TYPES = [[/^(gas|gas stations?|fuel|petrol)$/i, 'gas_station', 'gas station'], [/^(food|restaurants?|places? to eat)$/i, 'restaurant', 'restaurant'], [/^(coffee|coffee shops?|cafes?)$/i, 'coffee_shop', 'coffee shop'], [/^parking( lots?)?$/i, 'parking', 'parking']];
const typeOf = text => TYPES.find(t => t[0].test(text));
// Any search can go to the nearby list. Words that clearly mean a kind of place go there without a tap.
const KINDS = /^(.+ (food|restaurants?|shops?|stores?|bars?|places?|stations?|repair|parts|dealers?|gear)|bars?|pubs?|brewery|breweries|wineries|pizza|pizzerias?|burgers?|tacos?|burritos?|sushi|ramen|pho|bbq|barbecue|wings|sandwich(es)?|breakfast|brunch|lunch|dinner|dessert|ice cream|donuts?|boba|bakery|bakeries|diners?|fast food|takeout|vegan|seafood|steak(house)?s?|mechanics?|auto repair|tires?|oil change|car wash(es)?|hotels?|motels?|campgrounds?|camping|hospitals?|urgent care|pharmacy|pharmacies|doctors?|dentists?|vets?|atms?|banks?|post office|police|grocery|groceries|supermarkets?|convenience|malls?|shopping|gyms?|parks?|beach(es)?|trails?|hikes?|hiking|viewpoints?|scenic views?|lakes?|museums?|movies?|theaters?|cinemas?|arcades?|bowling|zoos?|library|libraries|airports?|bathrooms?|restrooms?|toilets?|rest (stop|area)s?|ev charg(ing|ers?)|barbers?|hair salons?|nail salons?|laundromats?|church(es)?|things to do)$/i;
const NEAR_ME = /\s+(near ?by|near me|close to me|around me)$/i;
const isKind = text => NEAR_ME.test(text) || typeOf(text) || KINDS.test(text);
const clean = text => text.replace(NEAR_ME, '').trim();
// Some places by name ("docent brewing"), some by kind ("brewery"). Names list every match, closest first.
// Kinds list open places first. With quiet on, the list on screen only changes if there's a real name match.
const words = t => t.toLowerCase().normalize('NFD').replace(/['’.\u0300-\u036f]/g, '').replace(/^the /, '').split(/[^a-z0-9]+/).filter(Boolean);
const named = (name, text) => { const n = words(name), q = words(text); return q.length && n[0]?.startsWith(q[0]) && q.every(w => n.some(x => x.startsWith(w))); };
async function nearby(raw, quiet) {
  const n = quiet ? asked : ++asked, text = clean(raw), known = typeOf(text), kind = isKind(raw), here = gps || start, along = picking === 'stop' && trip;
  if (!quiet) show([], 'pin', 'Searching…');
  const done = nav ? nav.pos : 0;
  const find = async openNow => {
    const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': window.MOTO_KEY, 'X-Goog-FieldMask': 'places.id,places.displayName,places.shortFormattedAddress,places.location' },
      body: JSON.stringify({
        textQuery: known ? known[2] : text, pageSize: 20, ...(openNow && { openNow }), ...(known && { includedType: known[1], strictTypeFiltering: true }),
        ...(along ? { searchAlongRouteParameters: { polyline: { encodedPolyline: trip.line } }, ...(nav && gps && { routingParameters: { origin: { latitude: gps.lat, longitude: gps.lng } } }) }
          // Foods and names: best matches first, sorted by distance below. Other kinds: simply the closest.
          : { rankPreference: !kind || /( food| restaurants?|brewery|breweries)$/i.test(text) ? 'RELEVANCE' : 'DISTANCE', locationBias: { circle: { center: { latitude: here.lat, longitude: here.lng }, radius: 8000 } } }),
      }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error?.message || res.status);
    return d.places || [];
  };
  try {
    // Google can filter by open, so asking both ways tells which ones are open.
    const [open, all] = await Promise.all([find(true), find(false)]);
    if (n !== asked) return;
    const isOpen = new Set(open.map(p => p.id));
    let list = [...new Map([...open, ...all].map(p => [p.id, p])).values()].map(p => {
      const at = { lat: p.location.latitude, lng: p.location.longitude }, s = along && snap(trip, at, done), m = along ? s.pos - done : gap(here, at);
      return { id: p.id, name: p.displayName?.text || p.shortFormattedAddress, sub: `${isOpen.has(p.id) ? 'Open' : 'May be closed'} • ${p.shortFormattedAddress || ''}`, open: isOpen.has(p.id), m, off: along ? s.d : 0, away: round(m / MILE), unit: along ? 'mi ahead' : 'mi' };
    }).filter(p => !along || (p.m > 100 && p.off < 5000));
    const hits = kind ? [] : list.filter(p => named(p.name, text));
    if (quiet && !hits.some(p => p.m < 60000)) return; // far away ones are likelier a city or landmark, which Google's suggestions handle better
    if (hits.length) list = hits;
    asked++; // these results win over any slower search still running
    list.sort((a, b) => (kind ? b.open - a.open : 0) || a.m - b.m);
    show(list, 'pin', list.length ? '' : along ? 'Nothing found along your route.' : 'Nothing found nearby.');
    $('list').scrollTop = 0;
  } catch (e) {
    console.error(e);
    if (n === asked && !quiet) show([], 'pin', 'Search is not answering. Try again.');
  }
}
function openSearch(what) {
  picking = what;
  if (view !== 'search') back = view;
  $('q').value = '';
  $('q').placeholder = { stop: 'Add a stop', home: 'Your home address', work: 'Your work address' }[what] || 'Where to?';
  setView('search'); idle();
}
function closeSearch() { clearTimeout(timer); asked++; $('q').value = ''; $('q').blur(); $('q').placeholder = 'Where to?'; setView(back); }
const round = m => m < 10 ? m.toFixed(1) : Math.round(m).toLocaleString();
async function suggest(text, pickFirst) {
  const n = ++asked;
  if (!places) return show([], 'pin', 'Google Maps is not ready. Check your connection.');
  try {
    const o = gps || start, origin = { lat: o.lat, lng: o.lng };
    const { suggestions } = await places.AutocompleteSuggestion.fetchAutocompleteSuggestions({ input: text, origin, locationBias: { center: origin, radius: 12000 } });
    if (n !== asked) return;
    const list = suggestions.map(s => s.placePrediction).filter(Boolean).map(p => ({
      id: p.placeId, name: p.mainText?.text || p.text.text, sub: p.secondaryText?.text || '', away: p.distanceMeters ? round(p.distanceMeters / MILE) : '',
    }));
    if (pickFirst && list.length) return choose(list[0]);
    show(list, 'pin', list.length || forTrip() ? '' : 'No places found.');
    if (forTrip() && !/^\d/.test(text)) $('list').insertAdjacentHTML('afterbegin', `<li><button type="button" data-near="${esc(text)}">${ICON.find}<span><b>${esc(clean(text))}</b><small>${picking === 'stop' && trip ? 'Search along my route' : 'Search near me'}</small></span></button></li>`);
  } catch (e) {
    console.error(e);
    if (n === asked) show([], 'pin', 'Search is not answering. Try again.');
  }
}
// iPhones slide the whole page up to show a text box that's low on the screen, which pushed the search bar out of view.
// So the bar moves to the top first, with no animation, and only then gets the keyboard.
function startSearch(what) {
  const was = still; still = true;
  openSearch(what);
  still = was;
  keyboard();
  $('q').focus({ preventScroll: true });
}
function keyboard() {
  const v = window.visualViewport;
  if (!v || v.scale > 1.01) return;
  if (view === 'search' && (scrollY || document.body.scrollTop)) { scrollTo(0, 0); document.body.scrollTop = 0; }
  const root = document.documentElement.style;
  root.setProperty('--vh', `${v.height}px`);
  root.setProperty('--kb', `${Math.max(0, document.body.clientHeight - v.offsetTop - v.height)}px`);
}
window.visualViewport?.addEventListener('resize', keyboard);
window.visualViewport?.addEventListener('scroll', keyboard);
addEventListener('scroll', keyboard);
$('q').addEventListener('blur', () => setTimeout(() => { scrollTo(0, 0); keyboard(); }, 50));
$('bar').addEventListener('click', () => { if (view === 'home') startSearch('dest'); });
$('q').addEventListener('focus', () => { if (view === 'home') startSearch('dest'); });
$('q').addEventListener('input', () => {
  const text = $('q').value.trim();
  clearTimeout(timer);
  if (text.length < 2) { asked++; return idle(); }
  // Plain words like "gas station" go straight to the nearby list.
  const near = forTrip() && isKind(text);
  timer = setTimeout(() => {
    if (near) return nearby(text);
    suggest(text);
    // After a pause, look for places by that name too.
    if (forTrip() && text.length > 3 && !/^\d/.test(text)) timer = setTimeout(() => nearby(text, true), 500);
  }, near ? 500 : 250);
});
$('q').addEventListener('keydown', e => { if (e.key === 'Escape') closeSearch(); });
$('bar').addEventListener('submit', e => { e.preventDefault(); clearTimeout(timer); const t = $('q').value.trim(); if (!t) return; if (forTrip() && !/^\d/.test(t)) { $('q').blur(); nearby(t); } else suggest(t, true); });
$('cancel').onclick = closeSearch;
$('list').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.near) { clearTimeout(timer); $('q').value = b.dataset.near; $('q').blur(); nearby(b.dataset.near); } else choose(items[b.dataset.i]); });

function choose({ id, name, sub }) {
  sub = sub?.replace(/^(Open|May be closed) • /, ''); // only true right now
  const p = { id, name, sub };
  if (picking === 'home' || picking === 'work') {
    spots[picking] = p; save('moto-eta-spots', spots); paintSpots(); closeSearch();
    return toast(`${LABEL[picking]} saved.`);
  }
  recent = [p, ...recent.filter(r => r.id !== id)].slice(0, 8);
  save('moto-eta-places', recent);
  if (picking === 'stop') stops.push(p); else { dest = p; stops = []; when = { mode: 'now' }; }
  closeSearch();
  if (nav) return reroute('stop');
  setView('plan');
  if (gps && start.kind === 'gps') start = gps;
  getRoute();
}

/* Home and Work: kept on this phone only */
const LABEL = { home: 'Home', work: 'Work' }, spots = { ...load('moto-eta-spots') };
function paintSpots() {
  for (const k in LABEL) {
    $(k).querySelector('small').textContent = spots[k]?.name || 'Add';
    $(`${k}at`).textContent = spots[k] ? [spots[k].name, spots[k].sub].filter(Boolean).join(', ') : 'Not set';
  }
}
for (const k in LABEL) $(k).onclick = () => {
  if (!spots[k]) return startSearch(k);
  picking = 'dest'; back = 'home';
  choose(spots[k]);
};
for (const b of document.querySelectorAll('[data-set]')) b.onclick = () => { $('settings').close(); startSearch(b.dataset.set); };

/* Swipe the card up or down. Each view has an open and a closed size. */
const isOpen = () => view === 'search' || (view === 'plan' ? !$('card').classList.contains('small') : view === 'nav' && !$('more').hidden);
function openCard(yes) {
  if (view === 'nav') { $('more').hidden = !yes; $('stats').setAttribute('aria-expanded', yes); }
  else if (view === 'plan') $('card').classList.toggle('small', !yes);
  else if (yes && view === 'home') openSearch('dest');
  else if (!yes && view === 'search') closeSearch();
  label();
}
function label() { $('grip').setAttribute('aria-expanded', isOpen()); }
$('grip').onclick = () => morph(() => openCard(!isOpen()));
let drag = null, dragged = 0;
$('card').addEventListener('pointerdown', e => {
  const list = e.target.closest('#list,#routes');
  if (!e.isPrimary || (list && list.scrollHeight > list.clientHeight + 1) || (list?.id === 'list')) return;
  drag = { y: e.clientY, id: e.pointerId, last: e.clientY, t: e.timeStamp, v: 0, on: false };
});
addEventListener('pointermove', e => {
  if (!drag || e.pointerId !== drag.id) return;
  const card = $('card'), dy = drag.y - e.clientY;
  if (!drag.on) {
    if (Math.abs(dy) < 8) return;
    drag.on = true; drag.from = card.offsetHeight; drag.open = isOpen();
    slide?.cancel(); slide = null;
    // Riding: show the hidden buttons right away so the card uncovers them as it grows.
    if (view === 'nav' && !drag.open && dy > 0) { openCard(true); drag.peek = true; drag.max = card.offsetHeight; }
  }
  drag.v = (drag.last - e.clientY) / Math.max(1, e.timeStamp - drag.t) * .6 + drag.v * .4;
  drag.last = e.clientY; drag.t = e.timeStamp;
  // Past either end the card still moves, only less, so it feels like it's on a spring.
  const soft = drag.open ? dy > 0 : dy < 0;
  let h = drag.from + (soft ? dy / 6 : dy);
  if (drag.max && h > drag.max) h = drag.max + (h - drag.max) / 6;
  card.style.height = `${Math.max(70, h)}px`;
});
function drop(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag; drag = null;
  if (!d.on) return;
  dragged = Date.now();
  const dy = d.y - d.last, far = Math.abs(dy) > 60 || Math.abs(d.v) > .4, open = far ? dy > 0 : d.open;
  morph(() => { if (open !== isOpen()) openCard(open); }, $('card').offsetHeight);
}
addEventListener('pointerup', drop);
addEventListener('pointercancel', drop);
// A swipe that ends on a button shouldn't press it.
$('card').addEventListener('click', e => { if (Date.now() - dragged < 80) { e.stopPropagation(); e.preventDefault(); } }, true);

/* ---------- Routes API ---------- */
const MASK = ['description', 'duration', 'staticDuration', 'distanceMeters', 'polyline.encodedPolyline', 'travelAdvisory.speedReadingIntervals',
  'legs.steps.distanceMeters', 'legs.steps.staticDuration', 'legs.steps.navigationInstruction'].map(f => 'routes.' + f).join();
// Google gives 1,000 free routes a month, shared by everyone on this key, and starts over at midnight Pacific.
// A web page can't read Google's own count, so this counts what this phone has used.
const FREE = 1000;
const month = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }).slice(0, 7);
function used(add = 0) {
  let u = load('moto-eta-used');
  if (u?.month !== month() || !(u.n >= 0)) u = { month: month(), n: 0 };
  if (add) { u.n += add; save('moto-eta-used', u); }
  return u.n;
}
function paintQuota() {
  const known = Object.values(learned.bands).some(p => p.t);
  $('pace').innerHTML = Object.keys(BANDS).filter(k => BANDS[k].name).map(k => `<li><span>${BANDS[k].name}</span><b>${OWN[k] ? `${pace(k)} mph` : `+${pace(k)} mph`}</b></li>`).join('') + `<li><span>Regular roads</span><b>+${pace('street')}%</b></li>`;
  $('pacenote').textContent = `${known ? 'Learned from your rides.' : 'Starting guesses.'} It keeps adjusting during live directions, to your usual style and to how you ride that day.`;
  const n = used();
  $('tripsleft').textContent = Math.max(0, FREE - n).toLocaleString();
  $('tripsbar').value = Math.max(0, FREE - n);
  $('tripsnote').textContent = `This phone has used ${n.toLocaleString()}. Friends share the same 1,000, but their trips aren't counted here. Live directions use 1 more about every 10 minutes and each time you go off route.`;
}
async function ask(origin, depart) {
  const location = { latLng: { latitude: origin.lat, longitude: origin.lng } };
  if (nav && origin.speed > 3 && origin.heading != null) location.heading = Math.round(origin.heading) % 360;
  const names = [...stops, dest].map(p => p.name);
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': window.MOTO_KEY, 'X-Goog-FieldMask': MASK },
    body: JSON.stringify({
      origin: { location }, destination: { placeId: dest.id }, intermediates: stops.map(s => ({ placeId: s.id })),
      travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE_OPTIMAL', computeAlternativeRoutes: true, units: 'IMPERIAL',
      polylineQuality: 'HIGH_QUALITY', extraComputations: ['TRAFFIC_ON_POLYLINE'], ...(depart && { departureTime: depart.toISOString() }),
    }),
  });
  const d = await res.json();
  if (!res.ok) throw new Error(d.error?.message || res.status);
  used(1);
  return (d.routes || []).filter(r => r.distanceMeters).map(r => readRoute(r, names, !!depart)).sort((a, b) => estOf(a).moto - estOf(b).moto).slice(0, 3);
}
const soon = 2 * MIN;
async function askTimed(origin) {
  if (when.mode === 'now') return ask(origin);
  if (when.mode === 'leave') return ask(origin, when.at - Date.now() > soon ? when.at : null);
  // Google can't plan a drive backward from an arrival time. So guess when to leave, then correct it once.
  const leave = min => { const t = new Date(when.at - min * MIN); return t - Date.now() > soon ? t : null; };
  const guess = trip ? estOf(trip).moto : 45;
  let list = await ask(origin, leave(guess));
  if (list.length && Math.abs(estOf(list[0]).moto - guess) > 8) list = await ask(origin, leave(estOf(list[0]).moto));
  return list;
}
async function getRoute() {
  if (!map) return;
  const n = ++job;
  setFollow(false);
  $('toast').hidden = true;
  clearRoute(); drawStart();
  showTraffic(); // the routes carry their own traffic colors
  render('Finding routes…');
  try {
    const list = await askTimed(start);
    if (n !== job) return;
    trips = list; trip = list[0] || null;
    if (!trip) return render('No road route found. Try another place or start.');
  } catch (e) {
    console.error(e);
    if (n === job) { trips = []; trip = null; render('Routing is not answering right now.', true); }
    return;
  }
  trip.asked = Date.now();
  drawRoutes(); render();
  setTimeout(() => { if (n === job && view === 'plan') fit(trips); }, 60);
}
function choosing(t) { if (nav || t === trip) return; trip = t; drawRoutes(); paint(); }
function endTrip() {
  job++;
  stopNav();
  dest = trip = null; trips = []; stops = []; when = { mode: 'now' };
  clearRoute();
  showTraffic();
  setView('home');
  if (gps) { start = gps; me.put(gps); }
  drawStart(); paint();
}
$('shut').onclick = $('end').onclick = endTrip;
$('retry').onclick = getRoute;
$('add').onclick = $('ridestop').onclick = () => {
  if (stops.length >= 3) return toast('You can add up to 3 stops.');
  startSearch('stop');
};
$('stops').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { stops.splice(b.dataset.i, 1); getRoute(); } });

/* ---------- Route picker ---------- */
const span = min => { const m = Math.max(1, Math.round(min)), h = Math.floor(m / 60); return h ? `${h} hr${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`; };
const hm = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const clock = t => { const d = new Date(t), day = d - Date.now() < 12 * 60 * MIN || d.toDateString() === new Date().toDateString() ? '' : d.toLocaleDateString([], { weekday: 'short' }) + ' '; return day + hm(d); };
const range = (a, b) => [...new Set([Math.round(a), Math.round(b)])].join(' to ');
let message = '', canRetry = false, shown = '';
function render(text = '', retry = false) { message = text; canRetry = retry; morph(paint); }
const leaving = () => when.mode === 'leave' ? Math.max(when.at, Date.now()) : Date.now();
function paint() {
  const est = trip && estOf(trip);
  if (nav) return paintNav();
  if (!dest) return;
  $('place').textContent = dest.name;
  $('when').textContent = when.mode === 'now' ? 'Leave now' : `${when.mode === 'leave' ? 'Leave' : 'Arrive by'} ${clock(when.at)}`;
  $('stops').innerHTML = stops.map((s, i) => `<li><span>Stop: ${esc(s.name)}</span><button data-i="${i}" aria-label="Remove ${esc(s.name)}">Remove</button></li>`).join('');
  const late = !message && trip && when.mode === 'arrive' && Date.now() + est.moto * MIN > +when.at + MIN;
  $('wait').textContent = message || (late ? `You can't make it by ${clock(when.at)}. Leaving now gets you there at ${clock(Date.now() + est.moto * MIN)}.` : '');
  $('wait').hidden = !$('wait').textContent;
  $('retry').hidden = !canRetry;
  const ok = trip && !message;
  $('routes').hidden = $('go').hidden = !ok;
  if (!ok) return;
  const html = trips.map((t, i) => {
    const { moto, car } = estOf(t), saved = Math.max(0, Math.round(car) - Math.round(moto));
    const time = when.mode === 'arrive' && !late ? `Leave ${clock(when.at - moto * MIN)}` : clock(+leaving() + moto * MIN);
    return `<button data-i="${i}" aria-pressed="${t === trip}">
      <span><b><small>Moto</small> ${span(moto)}</b><small>${time} • ${round(t.meters / MILE)} mi${t.name ? ` • ${esc(t.name)}` : ''}</small></span>
      <span><b>Car ${span(car)}</b><small>${saved ? `Save ${span(saved)}` : 'Same time'}</small></span></button>`;
  }).join('');
  if (html !== shown || !$('routes').firstChild) {
    const had = $('routes').contains(document.activeElement);
    $('routes').innerHTML = shown = html;
    if (had) $('routes').querySelector('[aria-pressed=true]')?.focus();
  }
}
$('routes').addEventListener('click', e => { const b = e.target.closest('button'); if (b) choosing(trips[b.dataset.i]); });
setInterval(paint, 15000);

/* ---------- Leave at / arrive by ---------- */
const modeNow = () => document.querySelector('[name=mode]:checked').value;
const local = d => new Date(d - d.getTimezoneOffset() * MIN).toISOString().slice(0, 16);
function showTime() { $('atbox').hidden = modeNow() === 'now'; $('timebad').textContent = ''; }
$('when').onclick = () => {
  $(`m-${when.mode}`).checked = true;
  $('at').min = local(new Date());
  $('at').value = local(when.at || new Date(Math.ceil((Date.now() + 30 * MIN) / (15 * MIN)) * 15 * MIN));
  showTime();
  $('timing').showModal();
};
$('timing').addEventListener('input', showTime);
$('timeok').onclick = () => {
  const mode = modeNow(), at = new Date($('at').value);
  if (mode !== 'now' && !(at > Date.now())) { $('timebad').textContent = 'Pick a time later than now.'; return; }
  when = mode === 'now' ? { mode } : { mode, at };
  $('timing').close();
  getRoute();
};

/* ---------- Live directions ---------- */
const REFRESH = 10 * MIN; // how often to ask Google for new traffic. Each ask uses one of the month's free routes.
let wake = null, muted = !!prefs.muted;
async function stayAwake() { try { wake = nav && !document.hidden ? await navigator.wakeLock?.request('screen') : null; } catch {} }
addEventListener('pagehide', () => { if (nav) savePace(); });
document.addEventListener('visibilitychange', () => { if (nav && document.hidden) savePace(); if (nav && !document.hidden) { stayAwake(); tick(); } });

function startNav() {
  if (!trip) return;
  const old = when.mode !== 'now' || start.kind !== 'gps' || Date.now() - (trips[0].asked || 0) > 3 * MIN;
  when = { mode: 'now' };
  nav = { pos: 0, joined: false, off: 0, from: gps || start, said: new Set(), fresh: Date.now(), askedAt: 0, busy: false, reached: stops.length };
  setView('nav');
  useMap(true);
  openCard(false);
  setFollow(true);
  drawStart(); drawRoutes(); listSteps(); toggleSteps(!gps);
  stayAwake();
  speak('Starting route.');
  if (gps) { tick(); if (old) reroute('fresh'); }
  else { map.moveCamera({ center: trip.pts[0], zoom: 16 }); paintNav(); toast('Turn on location for live directions.'); }
}
function stopNav() {
  if (!nav) return;
  nav = null; last = null;
  savePace();
  cancelAnimationFrame(frame); cam = null;
  wake?.release?.(); wake = null;
  window.speechSynthesis?.cancel();
  toggleSteps(false);
  useMap(false);
  if (me.el.firstChild) me.el.firstChild.style.transform = '';
  const at = gps || start;
  map.moveCamera({ center: { lat: at.lat, lng: at.lng }, heading: 0, tilt: 0, zoom: 14 });
  setFollow(true);
}
$('go').onclick = startNav;

// Runs on every GPS update.
function tick() {
  if (!nav || !gps) return;
  if (!nav.done) {
    const limit = Math.max(40, Math.min(gps.acc, 80) * 1.3);
    let s = snap(trip, gps, nav.pos - 150, nav.pos + 1500);
    if (s.d > limit) { const all = snap(trip, gps); if (all.d < limit && (all.pos > nav.pos || !nav.joined)) s = all; }
    nav.on = s.d <= limit;
    if (nav.on) { nav.joined = true; nav.off = 0; nav.pos = s.pos; nav.at = s; }
    else {
      nav.off++;
      // Leaving a parking lot isn't a wrong turn, so give it some room before the route is joined.
      if (nav.off >= 3 && (nav.joined || gap(gps, nav.from) > 200)) reroute('off');
    }
    learn();
    while (trip.legEnds.length > 1 && (nav.pos > trip.legEnds[0] - 25 || near(trip.legEnds[0]))) {
      const s = stops.shift(), m = trip.legEnds.shift();
      nav.pos = Math.max(nav.pos, m); stopPins.shift()?.hide();
      if (s) { speak(`You've reached ${s.name}.`); toast(`You've reached ${s.name}.`); }
    }
    if (trip.legEnds.length === 1 && (nav.pos > trip.meters - 25 || near(trip.meters))) { nav.done = true; nav.pos = trip.meters; speak('You have arrived.'); }
    else {
      if (Date.now() - nav.fresh > REFRESH && timeLeft(estOf(trip), nav.pos).moto > 5) reroute('fresh');
      if (nav.on) prompt();
    }
  }
  const spot = nav.on ? nav.at : gps, heading = nav.on && nav.at.bearing >= 0 ? nav.at.bearing : gps.heading || 0;
  if (nav.on && doneLine) doneLine.setPath([...trip.pts.slice(0, nav.at.i), nav.at]);
  glide(spot, heading);
  paintNav();
}
// Close to a stop in a straight line counts too, since parking is rarely right on the route.
const near = m => m - nav.pos < 400 && gps.speed < 4 && gap(gps, trip.pts[Math.max(0, trip.at.findIndex(x => x >= m - 1))]) < 50;

async function reroute(why) {
  const wait = why === 'stop' ? 0 : 20000;
  if (!nav || nav.busy || !gps || Date.now() - nav.askedAt < wait) return;
  const me0 = nav, old = trip, pos = nav.pos;
  nav.busy = true; nav.askedAt = Date.now();
  if (why !== 'fresh') toast(why === 'off' ? 'Rerouting…' : 'Adding your stop…');
  try {
    const list = await ask(gps);
    if (nav !== me0) return;
    let pick = list[0];
    if (why === 'fresh' && pick) {
      // Stay on the road the rider picked. Only the times and traffic should change.
      const same = t => { let hit = 0, n = 0; for (let i = 0; i < t.pts.length; i += Math.ceil(t.pts.length / 60)) { n++; if (snap(old, t.pts[i], pos - 200).d < 60) hit++; } return hit / n; };
      const best = list.map(t => ({ t, s: same(t) })).sort((a, b) => b.s - a.s)[0];
      pick = best.s > .7 ? best.t : null;
    }
    nav.fresh = Date.now();
    if (pick) {
      trip = pick; trips = [pick];
      nav.pos = 0; nav.off = 0; nav.from = gps; nav.at = null; nav.on = false;
      if (why !== 'fresh') nav.joined = false;
      drawRoutes(); listSteps();
    }
    if (why !== 'fresh') $('toast').hidden = true;
  } catch (e) {
    console.error(e);
    if (why !== 'fresh') toast('No connection. Still using your last route.');
  }
  if (nav === me0) { nav.busy = false; tick(); }
}

/* Camera: glides between GPS updates and turns with the road. */
let frame, cam = null;
function glide(spot, heading) {
  me.put(cam || spot);
  const kmh = (gps.speed || 0) * 3.6, zoom = kmh > 80 ? 15.5 : kmh > 45 ? 16.3 : 17.3;
  const a = cam || { lat: spot.lat, lng: spot.lng, heading, zoom }, t0 = performance.now();
  const jump = calm.matches || !cam || gap(a, spot) > 400, turn = turnBy(a.heading, heading);
  cancelAnimationFrame(frame);
  const step = now => {
    if (!nav) return;
    const f = jump ? 1 : Math.min(1, (now - t0) / 1000);
    cam = { lat: a.lat + (spot.lat - a.lat) * f, lng: a.lng + (spot.lng - a.lng) * f, heading: (a.heading + turn * f + 360) % 360, zoom: a.zoom + (zoom - a.zoom) * f };
    const turns = map.getRenderingType?.() === 'VECTOR';
    if (follow) {
      // Keep the rider in the lower part of the map that's still showing, so more road ahead is visible.
      const z = turns ? cam.zoom : Math.round(zoom), top = $('banner').getBoundingClientRect().bottom, low = innerWidth >= 720 ? innerHeight : $('card').getBoundingClientRect().top;
      const px = top + (low - top) * (turns ? .72 : .5) - innerHeight / 2;
      const up = px * 156543 * Math.cos(cam.lat * RAD) / 2 ** z;
      map.moveCamera({ center: ahead(cam, turns ? cam.heading : 0, up), zoom: z, heading: turns ? cam.heading : 0, tilt: 0 });
    }
    me.put(cam);
    me.el.firstChild.style.transform = `rotate(${cam.heading - (turns ? map.getHeading() || 0 : 0)}deg)`;
    if (f < 1) frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
}

/* What's next */
const nextStep = () => { const i = trip.steps.findIndex((s, i) => i && s.a > nav.pos + 6); return i < 0 ? trip.steps.length - 1 : i; };
const feet = m => m >= 305 ? `${(m / MILE).toFixed(1)} mi` : `${Math.max(10, Math.round(m * 3.28084 / 50) * 50 || 10)} ft`;
function arrow(kind) {
  if (kind === 'ARRIVE') return ICON.pin;
  const left = /LEFT/.test(kind);
  if (/UTURN/.test(kind)) return svg(`<g${left ? '' : ' transform="matrix(-1 0 0 1 24 0)"'}><path d="M18 21V9a5 5 0 0 0-10 0v7M4 12l4 4 4-4"/></g>`);
  if (/ROUNDABOUT/.test(kind)) return svg('<circle cx="12" cy="10" r="4.5"/><path d="M12 22v-7.5M15.5 7 20 3M16 3h4v4"/>');
  if (/SLIGHT|RAMP|FORK|MERGE|SHARP/.test(kind)) return svg('<path d="M12 21V4M5 11l7-7 7 7"/>', (left ? -1 : /RIGHT/.test(kind) ? 1 : 0) * (/SHARP/.test(kind) ? 135 : 40));
  if (/LEFT|RIGHT/.test(kind)) return svg(`<g${left ? '' : ' transform="matrix(-1 0 0 1 24 0)"'}><path d="M18 21v-7a5 5 0 0 0-5-5H4M9 4 4 9l5 5"/></g>`);
  return svg('<path d="M12 21V4M5 11l7-7 7 7"/>');
}
let bannerKey = '';
function paintNav() {
  if (!nav || !trip) return;
  const i = nextStep(), s = trip.steps[i], after = trip.steps[i + 1], lost = !nav.done && gps && !nav.on;
  $('dist').textContent = nav.done || lost ? '' : feet(Math.max(0, s.a - nav.pos));
  $('dist').hidden = !$('dist').textContent;
  $('text').textContent = nav.done ? `You've arrived at ${dest.name}` : lost ? 'Proceed to the route' : s.text;
  const then = nav.done ? null : lost ? s : after, key = [nav.done, lost, s.kind, s.text, then?.text].join();
  // The next street's name sits on the map at the turn, like Apple's blue bubble.
  const road = /onto (.+?)(?: toward | \/|$)/.exec(s.text)?.[1], near = !nav.done && road && s.a - nav.pos < 1200;
  if (near) { tag.el.firstChild.textContent = road; tag.put(trip.pts[Math.max(0, trip.at.findIndex(x => x >= s.a - 1))]); } else tag.hide();
  if (key !== bannerKey) {
    bannerKey = key;
    $('icon').innerHTML = nav.done ? ICON.pin : lost ? ICON.join : arrow(s.kind);
    $('then').innerHTML = then ? `${arrow(then.kind)}<span>${esc(then.text)}</span>` : '';
  }
  const t = timeLeft(estOf(trip), nav.pos), min = nav.done ? 0 : Math.max(1, Math.round(t.moto)), saved = Math.round(t.car) - Math.round(t.moto);
  $('arrival').textContent = hm(Date.now() + min * MIN).replace(/ [AP]M$/i, '');
  $('left').textContent = min < 60 ? min : `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
  $('unit').textContent = min < 60 ? 'min' : 'hr';
  $('far').textContent = round((trip.meters - nav.pos) / MILE);
  $('versus').textContent = nav.done ? '' : `By car: ${hm(Date.now() + t.car * MIN)}${saved > 0 ? ` • You save ${span(saved)}` : ''}`;
}
function listSteps() {
  $('steps').innerHTML = trip.steps.map(s => `<li>${arrow(s.kind)}<span>${esc(s.text)}<small>${[s.b > s.a && feet(s.b - s.a), ...s.more.map(esc)].filter(Boolean).join(' • ')}</small></span></li>`).join('');
}
function toggleSteps(yes) {
  $('steps').hidden = !yes;
  $('turn').setAttribute('aria-expanded', yes);
  if (yes && nav) $('steps').children[nextStep()]?.scrollIntoView({ block: 'start' });
}
$('turn').onclick = () => toggleSteps($('steps').hidden);
$('stats').onclick = () => morph(() => openCard(!isOpen()));
$('over').onclick = () => { setFollow(false); toggleSteps(false); fit([trip], Math.max(0, (nav.at?.i || 1) - 1)); };

/* Voice */
const LONG = { Ave: 'Avenue', Blvd: 'Boulevard', Rd: 'Road', Dr: 'Drive', Hwy: 'Highway', Fwy: 'Freeway', Expy: 'Expressway', Pkwy: 'Parkway', Ln: 'Lane', Ct: 'Court', St: 'Street', N: 'North', S: 'South', E: 'East', W: 'West' };
function speak(text) {
  if (muted || !window.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(text.replace(/\bSt(?= [A-Z][a-z])/g, 'Saint').replace(/\b(Ave|Blvd|Rd|Dr|Hwy|Fwy|Expy|Pkwy|Ln|Ct|St|[NSEW])\b/g, w => LONG[w]));
  u.lang = 'en-US';
  speechSynthesis.speak(u);
}
// Speaks twice per turn: once with time to change lanes, once right before it.
function prompt() {
  const s = trip.steps[nextStep()], d = s.a - nav.pos, v = Math.max(5, gps.speed || 0), end = trip.pts[Math.max(0, trip.at.findIndex(x => x >= s.a - 1))];
  const key = `${s.text}${end.lat.toFixed(3)}${end.lng.toFixed(3)}`, close = d < Math.max(45, v * 7);
  if (nav.said.has(key + 1) || (!close && (d > Math.max(250, v * 35) || nav.said.has(key)))) return;
  nav.said.add(key);
  if (close) nav.said.add(key + 1);
  if (close && s.kind === 'ARRIVE') return; // arriving has its own message
  speak(close ? s.text : `In ${d > 1200 ? `${Math.round(d / MILE)} mile` + (d > 1.5 * MILE ? 's' : '') : d > 600 ? 'half a mile' : d > 320 ? 'a quarter mile' : `${Math.round(d * 3.28 / 100) * 100} feet`}, ${s.text}`);
}
function paintMute() {
  $('mute').innerHTML = svg(`<path d="M11 5 6 9H3v6h3l5 4Z" fill="currentColor"/>${muted ? '<path d="m4 3 17 18"/>' : '<path d="M15 9a4 4 0 0 1 0 6M18 6a8 8 0 0 1 0 12"/>'}`);
  $('mute').setAttribute('aria-pressed', !muted);
}
$('mute').onclick = () => { muted = !muted; prefs.muted = muted; save('moto-eta', prefs); paintMute(); if (muted) window.speechSynthesis?.cancel(); else speak('Voice on.'); };

/* ---------- Settings ---------- */
$('gear').onclick = () => { paint(); paintQuota(); paintSpots(); $('settings').showModal(); };
$('setok').onclick = () => $('settings').close();
$('settings').addEventListener('input', () => {
  prefs.roads = $('roads').checked; showTraffic();
  save('moto-eta', prefs);
  paint();
});
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d && e.clientY < d.getBoundingClientRect().top) d.close(); });
// iOS ignores user-scalable=no, so stop pinch zoom of the page itself. The map handles its own pinch.
for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, e => e.preventDefault());

/* ---------- Updates ---------- */
// A Home Screen app can hold on to an old copy for a long time. So each time it's opened, look for a newer
// version and load it, but only from the main screen, never in the middle of a search or a ride.
const VERSION = +/v=(\d+)/.exec(document.querySelector('script[src^="app.js"]')?.src)?.[1] || 0;
let checked = 0;
async function checkUpdate() {
  if (document.hidden || view !== 'home' || Date.now() - checked < MIN) return;
  checked = Date.now();
  try {
    const res = await fetch(location.pathname, { cache: 'reload' }), v = +/app\.js\?v=(\d+)/.exec(await res.text())?.[1];
    // Try each new version once, so a bad connection can't cause a reload loop.
    if (!(v > VERSION) || +sessionStorage.getItem('moto-eta-tried') === v || view !== 'home' || document.querySelector('dialog[open]')) return;
    sessionStorage.setItem('moto-eta-tried', v);
    location.reload();
  } catch {}
}
document.addEventListener('visibilitychange', checkUpdate);
addEventListener('pageshow', checkUpdate);

paintMute(); paintSpots(); paint(); measure(); label();
startMap().catch(e => { console.error(e); toast('Google Maps did not load. Check your connection and reload.', true); });
