const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt()};`);
const MILE = 1609.344;

/* ---------- ETA math (speeds in mph) ---------- */
const MAX_IN_TRAFFIC = 85, OPEN_BIKE = 90;
const HIGHWAY = 55; // a clear stretch counts as open road when cars normally do this or more

const splitSpeed = (traffic, delta) => Math.max(traffic, Math.min(traffic + delta, MAX_IN_TRAFFIC));

// Uses the slow stretches Google reports on this route.
// Google says where it is slow, but not the speed there. So the trip's total delay is spread over
// the slow stretches (jams get 3 times the weight), which gives a traffic speed for each one.
// On clear slower roads the bike keeps the car's pace, since 90 only makes sense on a freeway.
const WEIGHT = { SLOW: 1, TRAFFIC_JAM: 3 };
function estimate(trip, delta) {
  const slow = trip.parts.filter(p => WEIGHT[p.kind]);
  const total = slow.reduce((t, p) => t + p.hours * WEIGHT[p.kind], 0);
  const k = total ? Math.max(0, trip.car - trip.free) / 60 / total : 0;
  let saved = 0, slowMiles = 0, openMiles = 0;
  const speeds = [];
  for (const p of trip.parts) {
    const normal = p.miles / p.hours;
    if (WEIGHT[p.kind]) {
      const hours = p.hours * (1 + k * WEIGHT[p.kind]);
      const traffic = p.miles / hours;
      saved += hours - p.miles / splitSpeed(traffic, delta);
      slowMiles += p.miles;
      speeds.push(traffic);
    } else if (normal >= HIGHWAY) {
      openMiles += p.miles;
      saved += Math.max(0, p.hours - p.miles / OPEN_BIKE);
    }
  }
  return { moto: trip.car - saved * 60, slowMiles, openMiles, low: Math.min(...speeds), high: Math.max(...speeds) };
}

/* ---------- Google route -> trip ---------- */
const secs = s => parseFloat(s) || 0;
function decode(str) {
  const pts = []; let i = 0, lat = 0, lng = 0;
  const next = () => { let b, n = 0, r = 0; do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << n; n += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < str.length) { lat += next(); lng += next(); pts.push({ lat: lat / 1e5, lng: lng / 1e5 }); }
  return pts;
}
const gap = (a, b) => { const r = Math.PI / 180, x = (b.lng - a.lng) * r * Math.cos((a.lat + b.lat) / 2 * r), y = (b.lat - a.lat) * r; return Math.hypot(x, y) * 6371008; };

// Cuts the route wherever a step or a traffic reading changes, so each part has
// one normal speed (from its step) and one traffic kind.
function readRoute(r) {
  const pts = decode(r.polyline.encodedPolyline), at = [0];
  for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + gap(pts[i - 1], pts[i]));
  const scale = r.distanceMeters / (at.at(-1) || 1);
  const reads = (r.travelAdvisory?.speedReadingIntervals || []).map(x => {
    const a = x.startPolylinePointIndex || 0, b = x.endPolylinePointIndex ?? pts.length - 1;
    return { kind: x.speed, a: at[a] * scale, b: at[b] * scale, pts: pts.slice(a, b + 1) };
  });
  const steps = r.legs.flatMap(l => l.steps), parts = [];
  let pos = 0;
  for (const s of steps) {
    const len = s.distanceMeters || 0, hours = secs(s.staticDuration) / 3600, end = pos + len;
    if (len && hours) {
      let slow = 0;
      for (const x of reads) {
        const m = Math.min(end, x.b) - Math.max(pos, x.a);
        if (m > 0 && WEIGHT[x.kind]) { parts.push({ kind: x.kind, miles: m / MILE, hours: hours * m / len }); slow += m; }
      }
      if (len - slow > 1) parts.push({ kind: 'NORMAL', miles: (len - slow) / MILE, hours: hours * (len - slow) / len });
    }
    pos = end;
  }
  return { name: r.description || '', pts, parts, steps, slow: reads.filter(x => WEIGHT[x.kind]), miles: r.distanceMeters / MILE, car: secs(r.duration) / 60, free: secs(r.staticDuration) / 60 };
}

/* ---------- State ---------- */
const HOME = { lat: 37.3349, lng: -121.8881, kind: 'default' }; // downtown San Jose
let start = HOME, gps = null, gpsOff = false, dest = null, trips = [], trip = null, follow = true, job = 0;
const load = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const old = load('moto-eta') || {};
if (typeof old.delta === 'string') $('delta').value = old.delta;
let recent = load('moto-eta-places');
recent = Array.isArray(recent) ? recent.filter(p => p?.id && p.name) : [];

let toastTimer;
function toast(text, stay) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  if (!stay) toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

/* ---------- Map ---------- */
let map, traffic, me, from, pin, lines = [], places;
window.gm_authFailure = () => toast('Google refused the map key. Check its restrictions in Google Cloud.', true);

async function startMap() {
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
  map = new Map($('map'), {
    center: HOME, zoom: 12, colorScheme: 'DARK', backgroundColor: '#17191d',
    disableDefaultUI: true, gestureHandling: 'greedy', clickableIcons: false, keyboardShortcuts: false,
  });
  traffic = new TrafficLayer({ map });

  // A plain HTML marker, so the blue dot can pulse with CSS.
  class Spot extends OverlayView {
    constructor(html) { super(); this.el = document.createElement('div'); this.el.className = 'spot'; this.el.innerHTML = html; }
    onAdd() { this.getPanes().floatPane.append(this.el); }
    onRemove() { this.el.remove(); }
    draw() { const p = this.at && this.getProjection()?.fromLatLngToDivPixel(new G.LatLng(this.at)); if (p) this.el.style.transform = `translate(${p.x}px,${p.y}px)`; }
    put(at) { this.at = { lat: at.lat, lng: at.lng }; if (this.getMap()) this.draw(); else this.setMap(map); }
    hide() { this.setMap(null); }
  }
  from = new Spot('<div class="from"></div>');
  pin = new Spot('<svg class="pin" width="36" height="46" viewBox="0 0 36 46"><path d="M18 44C18 34 4 29 4 17a14 14 0 0 1 28 0c0 12-14 17-14 27Z" fill="#ea4335" stroke="#8c1d13" stroke-width="1.5"/><circle cx="18" cy="17" r="5.5" fill="#fff"/></svg>');
  me = new Spot('<div class="me"></div>');

  map.addListener('dragstart', () => setFollow(false));
  map.addListener('click', e => {
    if (!$('list').hidden) return closeList();
    if (gps) return;
    start = { ...e.latLng.toJSON(), kind: 'pin' };
    drawStart();
    if (dest) getRoute(); else toast('Start point moved here.');
  });
  locate();
}
function drawStart() { if (start.kind === 'gps') from.hide(); else from.put(start); }
function setFollow(on) { follow = on; $('locate').classList.toggle('on', on && !!gps); }
function clearRoute() {
  pin?.hide();
  for (const l of lines) l.setMap(null);
  lines = [];
}
// The picked route is blue with its slow parts marked. The others are gray, and a tap picks them.
function drawRoutes() {
  clearRoute();
  const add = (path, strokeColor, strokeWeight, zIndex, pick) => {
    const l = new google.maps.Polyline({ map, path, strokeColor, strokeWeight, zIndex, clickable: !!pick });
    if (pick) l.addListener('click', () => choosing(pick));
    lines.push(l);
  };
  for (const t of trips) if (t !== trip && !open) { add(t.pts, '#20252c', 11, 1, t); add(t.pts, '#8d99a8', 6, 2, t); }
  add(trip.pts, '#174ea6', 10, 3);
  add(trip.pts, '#4285f4', 6, 4);
  for (const s of trip.slow) add(s.pts, s.kind === 'SLOW' ? '#f9ab00' : '#ea4335', 6, 5);
  pin.put(trip.pts.at(-1));
}

/* ---------- Location ---------- */
function onFix(p) {
  gps = { lat: p.coords.latitude, lng: p.coords.longitude, kind: 'gps' };
  me.put(gps);
  if (start.kind === 'default') {
    start = gps;
    drawStart();
    if (dest) return getRoute();
    map.setCenter(gps); map.setZoom(15);
  } else {
    if (start.kind === 'gps' && !dest) start = gps;
    if (follow) map.panTo(gps);
  }
  setFollow(follow);
}
function onNoFix() {
  if (gps || gpsOff) return;
  gpsOff = true;
  drawStart();
  toast(start.kind === 'default' ? 'Location is off. Starting in San Jose. Tap the map to move your start.' : 'Location is off. Turn it on in your browser settings.');
}
let watch = null;
function locate() {
  if (!navigator.geolocation) return onNoFix();
  if (watch !== null) navigator.geolocation.clearWatch(watch);
  watch = navigator.geolocation.watchPosition(onFix, onNoFix, { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 });
}
$('locate').onclick = () => {
  if (!map) return;
  if (gps) {
    setFollow(true);
    if (start.kind !== 'gps') { start = gps; drawStart(); if (dest) return getRoute(); }
    map.panTo(gps); map.setZoom(Math.max(map.getZoom(), 15));
  } else {
    gpsOff = false;
    locate();
    map.panTo({ lat: start.lat, lng: start.lng });
  }
};

/* ---------- Search: Places API (New) ---------- */
const ICON = {
  search: '<svg class="i" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m16 16 5 5"/></svg>',
  back: '<svg class="i" viewBox="0 0 24 24"><path d="M20 12H4M11 5l-7 7 7 7"/></svg>',
  pin: '<svg class="i" viewBox="0 0 24 24"><path d="M12 21c0-5-7-7-7-12a7 7 0 0 1 14 0c0 5-7 7-7 12Z"/><circle cx="12" cy="9" r="2.5"/></svg>',
  clock: '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
};
let items = [], asked = 0, timer;
$('back').innerHTML = ICON.search;

function show(list, icon, note = '') {
  items = list;
  $('list').innerHTML = list.map((p, i) => `<li><button type="button" data-i="${i}">${ICON[icon]}<span><b>${esc(p.name)}</b><small>${esc(p.sub || '')}</small></span>${p.away ? `<i>${esc(p.away)} mi</i>` : ''}</button></li>`).join('')
    + (note ? `<li><p>${esc(note)}</p></li>` : '');
  $('list').hidden = false;
  $('back').innerHTML = ICON.back;
  $('back').setAttribute('aria-label', 'Close search');
}
function closeList() {
  clearTimeout(timer); asked++;
  $('list').hidden = true;
  $('back').innerHTML = ICON.search;
  $('back').setAttribute('aria-label', 'Search');
  $('q').blur();
}
const round = m => m < 10 ? m.toFixed(1) : Math.round(m).toLocaleString();
async function suggest(text, pickFirst) {
  const n = ++asked;
  if (!places) return show([], 'pin', 'Google Maps is not ready. Check your connection.');
  try {
    const origin = { lat: start.lat, lng: start.lng };
    const { suggestions } = await places.AutocompleteSuggestion.fetchAutocompleteSuggestions({ input: text, origin, locationBias: { center: origin, radius: 50000 } });
    if (n !== asked) return;
    const list = suggestions.map(s => s.placePrediction).filter(Boolean).map(p => ({
      id: p.placeId, name: p.mainText?.text || p.text.text, sub: p.secondaryText?.text || '',
      away: p.distanceMeters ? round(p.distanceMeters / MILE) : '',
    }));
    if (pickFirst && list.length) return choose(list[0]);
    show(list, 'pin', list.length ? '' : 'No places found.');
  } catch (e) {
    console.error(e);
    if (n === asked) show([], 'pin', 'Search is not answering. Try again.');
  }
}
const idle = () => show(recent, 'clock', recent.length ? '' : 'Type an address or a place.');
$('q').addEventListener('focus', () => { $('q').select(); if (!$('q').value || dest) idle(); else suggest($('q').value.trim()); });
$('q').addEventListener('input', () => {
  const text = $('q').value.trim();
  $('clear').hidden = !$('q').value;
  clearTimeout(timer);
  if (text.length < 2) { asked++; return idle(); }
  timer = setTimeout(() => suggest(text), 250);
});
$('q').addEventListener('keydown', e => { if (e.key === 'Escape') closeList(); });
$('bar').addEventListener('submit', e => { e.preventDefault(); clearTimeout(timer); const t = $('q').value.trim(); if (t) suggest(t, true); });
$('back').onclick = () => $('list').hidden ? $('q').focus() : closeList();
$('clear').onclick = () => { endTrip(); $('q').focus(); };
$('list').addEventListener('click', e => { const b = e.target.closest('button'); if (b) choose(items[b.dataset.i]); });

function choose({ id, name, sub }) {
  dest = { id, name, sub };
  $('q').value = name;
  $('clear').hidden = false;
  recent = [dest, ...recent.filter(r => r.id !== id)].slice(0, 6);
  save('moto-eta-places', recent);
  closeList();
  if (gps && start.kind === 'gps') start = gps;
  getRoute();
}

/* ---------- Route: Routes API with live traffic ---------- */
const MASK = ['description', 'duration', 'staticDuration', 'distanceMeters', 'polyline.encodedPolyline', 'travelAdvisory.speedReadingIntervals',
  'legs.steps.distanceMeters', 'legs.steps.staticDuration', 'legs.steps.startLocation', 'legs.steps.navigationInstruction'].map(f => 'routes.' + f).join();
async function getRoute() {
  if (!map) return;
  const n = ++job;
  trips = []; trip = null;
  setFollow(false);
  $('toast').hidden = true;
  openSteps(false); clearRoute(); drawStart();
  traffic.setMap(null); // the routes carry their own traffic colors
  render('Finding routes…');
  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': window.MOTO_KEY, 'X-Goog-FieldMask': MASK },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: start.lat, longitude: start.lng } } },
        destination: { placeId: dest.id },
        travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', computeAlternativeRoutes: true, units: 'IMPERIAL', extraComputations: ['TRAFFIC_ON_POLYLINE'],
      }),
    });
    const d = await res.json();
    if (n !== job) return;
    if (!res.ok) throw new Error(d.error?.message || res.status);
    if (!d.routes?.[0]?.distanceMeters) return render('No road route found. Try another place or start.');
    const delta = +$('delta').value;
    trips = d.routes.filter(r => r.distanceMeters).map(readRoute).sort((a, b) => estimate(a, delta).moto - estimate(b, delta).moto).slice(0, 3);
    trip = trips[0]; // the fastest by motorcycle
  } catch (e) {
    console.error(e);
    if (n === job) render('Routing is not answering right now.', true);
    return;
  }
  drawRoutes();
  listSteps();
  render();
  setTimeout(() => { if (n === job) fit(trips); }, 60); // after the map shrinks to sit above the sheet
}
function fit(list) {
  const box = new google.maps.LatLngBounds();
  for (const t of list) t.pts.forEach(p => box.extend(p));
  const wide = innerWidth >= 720;
  map.fitBounds(box, { top: wide ? 60 : 120, bottom: wide ? 60 : 32, left: wide ? 500 : 32, right: wide ? 60 : 32 });
}
function choosing(t) {
  if (open || t === trip) return;
  trip = t;
  drawRoutes(); listSteps(); paint();
}
function endTrip() {
  job++;
  dest = trip = null; trips = [];
  clearRoute();
  traffic?.setMap(map);
  $('q').value = ''; $('clear').hidden = true;
  openSteps(false);
  if (gps && start.kind === 'gps') start = gps;
  render();
}
$('retry').onclick = getRoute;

/* ---------- Trip sheet ---------- */
const span = min => { const m = Math.max(1, Math.round(min)), h = Math.floor(m / 60); return h ? `${h} hr${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`; };
const clock = min => new Date(Date.now() + min * 6e4).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const range = (a, b) => [...new Set([Math.round(a), Math.round(b)])].join(' to ');
let message = '', canRetry = false, shown = '';

function render(text = '', retry = false) { message = text; canRetry = retry; paint(); }
function paint() {
  const delta = +$('delta').value;
  $('deltaOut').textContent = `+${delta} mph`;

  const live = trip && estimate(trip, delta);
  $('now').textContent = !trip ? 'Pick a destination to see your speeds.'
    : [live.slowMiles >= .05 ? `Slow traffic for ${live.slowMiles.toFixed(1)} mi moving ${range(live.low, live.high)} mph. You ride ${range(splitSpeed(live.low, delta), splitSpeed(live.high, delta))} mph.` : 'No slow traffic on this route.',
      live.openMiles >= .05 && `Open road for ${live.openMiles.toFixed(1)} mi at up to ${OPEN_BIKE} mph.`].filter(Boolean).join(' ');

  $('sheet').hidden = !dest;
  if (!dest) return;
  $('wait').textContent = message;
  $('wait').hidden = !message;
  $('retry').hidden = !canRetry;
  $('act').hidden = !trip;
  const html = (open ? [trip] : trips).map(t => {
    const { moto } = estimate(t, delta), saved = Math.max(0, Math.round(t.car) - Math.round(moto));
    return `<button data-i="${trips.indexOf(t)}" aria-pressed="${t === trip}">
      <span><b><small>Moto</small> ${span(moto)}</b><small>${clock(moto)} • ${round(t.miles)} mi${t.name ? ` • ${esc(t.name)}` : ''}</small></span>
      <span><b><small>Car</small> ${span(t.car)}</b><small>${saved ? `Save ${span(saved)}` : 'Same time'}</small></span></button>`;
  }).join('');
  if (html !== shown) {
    const had = $('routes').contains(document.activeElement);
    $('routes').innerHTML = shown = html;
    if (had) $('routes').querySelector('[aria-pressed=true]')?.focus();
  }
}
$('routes').addEventListener('click', e => { const b = e.target.closest('button'); if (b) choosing(trips[b.dataset.i]); });
setInterval(paint, 30000);
new ResizeObserver(() => document.documentElement.style.setProperty('--sheet', `${$('sheet').offsetHeight}px`)).observe($('sheet'));

/* ---------- Steps ---------- */
const far = m => m >= 161 ? `${(m / MILE).toFixed(1)} mi` : `${Math.max(10, Math.round(m * 3.28084 / 10) * 10)} ft`;
function arrow(kind = '') {
  const size = /UTURN/.test(kind) ? 180 : /SHARP/.test(kind) ? 135 : /SLIGHT|RAMP|FORK|MERGE/.test(kind) ? 45 : 90;
  const deg = /LEFT/.test(kind) ? -size : /RIGHT/.test(kind) ? size : 0;
  return `<svg class="i" viewBox="0 0 24 24" style="transform:rotate(${deg}deg)"><path d="M12 21V4M5 11l7-7 7 7"/></svg>`;
}
function listSteps() {
  $('steps').firstElementChild.innerHTML = trip.steps.map((s, i) => {
    const [text, ...more] = (s.navigationInstruction?.instructions || 'Continue').split('\n');
    return `<li><button data-i="${i}">${arrow(s.navigationInstruction?.maneuver)}<span>${esc(text)}<small>${[far(s.distanceMeters || 0), ...more.map(esc)].join(' • ')}</small></span></button></li>`;
  }).join('');
  $('steps').scrollTop = 0;
}
$('steps').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const { latitude: lat, longitude: lng } = trip.steps[b.dataset.i].startLocation.latLng;
  setFollow(false);
  map.setZoom(16); map.setCenter({ lat, lng });
  if (innerWidth >= 720) map.panBy(-230, 0); else map.panBy(0, -40);
});

let open = false;
const tall = () => Math.round(Math.max(120, Math.min(innerHeight * .46, innerHeight - 370)));
function openSteps(yes) {
  open = yes && !!trip;
  $('steps').style.height = open ? `${tall()}px` : '0';
  $('steps').inert = !open;
  $('go').textContent = open ? 'Back to routes' : 'Start';
  $('go').setAttribute('aria-expanded', open);
}
// Opening the steps locks in the picked route. Closing them brings the other choices back.
function go(yes) {
  if (!trip || yes === open) return openSteps(open);
  openSteps(yes);
  drawRoutes(); paint();
  const n = job;
  setTimeout(() => { // after the sheet settles
    if (n !== job || !trip) return;
    if (!open) return fit(trips);
    const { lat, lng } = start.kind === 'gps' ? gps : start;
    map.setZoom(15); map.setCenter({ lat, lng });
    setFollow(start.kind === 'gps');
  }, 320);
}
$('go').onclick = () => go(!open);
addEventListener('resize', () => { if (open) openSteps(true); });
$('gear').onclick = () => { closeList(); $('moto-settings').showModal(); };

// Drag the top of the sheet. A tap on the handle toggles.
{
  let y0 = null, h0 = 0, moved = false;
  const grip = $('grip'), steps = $('steps');
  grip.addEventListener('pointerdown', e => {
    if (e.target.closest('#retry')) return;
    y0 = e.clientY; h0 = steps.offsetHeight; moved = false;
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', e => {
    if (y0 === null || !trip) return;
    const dy = y0 - e.clientY;
    if (Math.abs(dy) > 6) moved = true;
    if (moved) { steps.classList.add('drag'); steps.style.height = `${Math.max(0, Math.min(tall(), h0 + dy))}px`; }
  });
  const end = e => {
    if (y0 === null) return;
    const dy = y0 - e.clientY; y0 = null;
    steps.classList.remove('drag');
    if (moved) go(Math.abs(dy) > 40 ? dy > 0 : open);
    else if (e.type === 'pointerup' && e.clientY < grip.getBoundingClientRect().top + 44) go(!open);
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  $('handle').addEventListener('click', e => { if (e.detail === 0) go(!open); }); // keyboard
}

/* ---------- Settings ---------- */
$('done').onclick = () => $('moto-settings').close();
$('moto-settings').addEventListener('click', e => { if (e.target === $('moto-settings') && e.clientY < $('moto-settings').getBoundingClientRect().top) $('moto-settings').close(); });
$('moto-settings').addEventListener('input', () => {
  paint();
  save('moto-eta', { delta: $('delta').value });
});
// iOS ignores user-scalable=no, so stop pinch zoom of the page itself. The map handles its own pinch.
for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, e => e.preventDefault());

paint(); openSteps(false);
startMap().catch(e => { console.error(e); toast('Google Maps did not load. Check your connection and reload.', true); });
