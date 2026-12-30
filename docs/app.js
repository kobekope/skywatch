// Skywatch – shows aircraft near a fixed location and where to look for them.
'use strict';

(function () {
  const CFG = window.SKYWATCH_CONFIG;
  const TYPES = window.AIRCRAFT_TYPES || {};
  const DEG = Math.PI / 180;
  const FT = 0.3048;            // feet -> metres
  const KT = 0.514444;          // knots -> m/s
  const EARTH_R = 6371008.8;    // mean earth radius (m)
  const MAX_EXTRAPOLATE_S = 120;
  const LOW_ELEVATION_DEG = 3;  // below this, buildings/trees usually block the view
  const params = new URLSearchParams(location.search);
  const DEMO = !CFG.apiBase || params.get('demo') === '1';

  // ---------- state ----------
  const settings = loadSettings();
  const state = {
    planes: new Map(),     // hex -> { ac, t0 }  (ac = raw adsb.lol record, t0 = position time in s)
    selected: null,
    view: params.get('view') || localStorage.getItem('skywatch.view') || 'map',
    heading: null,         // device compass heading in degrees, null if off
    lastFetch: 0,
    nextFetch: 0,
    error: null,
    showGround: localStorage.getItem('skywatch.ground') === '1',
  };
  const routes = loadRouteCache();
  const routeQueue = [];
  let routeBusy = false;

  // ---------- settings & storage ----------
  function loadSettings() {
    const d = CFG.defaults;
    let s = {};
    try { s = JSON.parse(localStorage.getItem('skywatch.settings')) || {}; } catch (e) { /* ignore */ }
    return {
      lat: num(s.lat, d.lat),
      lon: num(s.lon, d.lon),
      radiusKm: num(s.radiusKm, d.radiusKm),
      pollSeconds: Math.max(20, num(s.pollSeconds, d.pollSeconds)),
      custom: !!s.custom,
    };
  }
  function saveSettings() {
    localStorage.setItem('skywatch.settings', JSON.stringify(settings));
  }
  function num(v, dflt) { const n = parseFloat(v); return Number.isFinite(n) ? n : dflt; }

  function loadRouteCache() {
    try { return JSON.parse(localStorage.getItem('skywatch.routes')) || {}; } catch (e) { return {}; }
  }
  function saveRouteCache() {
    const now = Date.now();
    for (const [k, v] of Object.entries(routes)) {
      const maxAge = v.route ? 7 * 864e5 : 864e5;
      if (now - v.ts > maxAge) delete routes[k];
    }
    try { localStorage.setItem('skywatch.routes', JSON.stringify(routes)); } catch (e) { /* quota */ }
  }

  function todayKey() { return 'skywatch.count.' + new Date().toISOString().slice(0, 10); }
  function bumpCounter() {
    const k = todayKey();
    const n = (parseInt(localStorage.getItem(k), 10) || 0) + 1;
    localStorage.setItem(k, n);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key.startsWith('skywatch.count.') && key !== k) localStorage.removeItem(key);
    }
    return n;
  }
  function counter() { return parseInt(localStorage.getItem(todayKey()), 10) || 0; }

  // ---------- geometry ----------
  // WGS84 geodetic -> earth-centred cartesian
  function ecef(lat, lon, h) {
    const a = 6378137, e2 = 6.69437999014e-3;
    const p = lat * DEG, l = lon * DEG, s = Math.sin(p);
    const n = a / Math.sqrt(1 - e2 * s * s);
    return [(n + h) * Math.cos(p) * Math.cos(l), (n + h) * Math.cos(p) * Math.sin(l), (n * (1 - e2) + h) * s];
  }
  // Azimuth (deg from north, clockwise), elevation (deg above horizon), slant range (m)
  function lookAngles(obs, lat, lon, h) {
    const o = ecef(obs.lat, obs.lon, obs.alt), t = ecef(lat, lon, h);
    const dx = t[0] - o[0], dy = t[1] - o[1], dz = t[2] - o[2];
    const p = obs.lat * DEG, l = obs.lon * DEG;
    const sp = Math.sin(p), cp = Math.cos(p), sl = Math.sin(l), cl = Math.cos(l);
    const e = -sl * dx + cl * dy;
    const n = -sp * cl * dx - sp * sl * dy + cp * dz;
    const u = cp * cl * dx + cp * sl * dy + sp * dz;
    const horiz = Math.hypot(e, n);
    return {
      az: (Math.atan2(e, n) / DEG + 360) % 360,
      el: Math.atan2(u, horiz) / DEG,
      slant: Math.hypot(horiz, u),
    };
  }
  function groundDistance(lat1, lon1, lat2, lon2) {
    const dp = (lat2 - lat1) * DEG, dl = (lon2 - lon1) * DEG;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dl / 2) ** 2;
    return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  // Move a point along a bearing by dist metres (great circle)
  function destination(lat, lon, bearing, dist) {
    const d = dist / EARTH_R, b = bearing * DEG, p1 = lat * DEG, l1 = lon * DEG;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return [p2 / DEG, ((l2 / DEG + 540) % 360) - 180];
  }

  const DIRS = ['Norden', 'Nordosten', 'Osten', 'Südosten', 'Süden', 'Südwesten', 'Westen', 'Nordwesten'];
  const DIRS_SHORT = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
  function dirIndex(az) { return Math.round(az / 45) % 8; }

  // ---------- aircraft model ----------
  function isGround(ac) { return ac.alt_baro === 'ground'; }
  function altitudeFt(ac) {
    if (typeof ac.alt_geom === 'number') return ac.alt_geom;
    if (typeof ac.alt_baro === 'number') return ac.alt_baro;
    return 0;
  }
  function callsign(ac) { return (ac.flight || '').trim(); }

  // Current estimated position of a plane (dead reckoning since last report)
  function current(p, nowS) {
    const ac = p.ac;
    let lat = ac.lat, lon = ac.lon, altFt = altitudeFt(ac);
    const dt = Math.min(MAX_EXTRAPOLATE_S, Math.max(0, nowS - p.t0));
    if (!isGround(ac) && typeof ac.gs === 'number' && typeof ac.track === 'number') {
      [lat, lon] = destination(lat, lon, ac.track, ac.gs * KT * dt);
      const rate = typeof ac.geom_rate === 'number' ? ac.geom_rate : ac.baro_rate;
      if (typeof rate === 'number') altFt = Math.max(0, altFt + rate * dt / 60);
    }
    const obs = { lat: settings.lat, lon: settings.lon, alt: 0 };
    const look = lookAngles(obs, lat, lon, altFt * FT);
    const dist = groundDistance(settings.lat, settings.lon, lat, lon);
    return { lat, lon, altFt, dist, ...look, stale: nowS - p.t0 > MAX_EXTRAPOLATE_S };
  }

  function visiblePlanes(nowS) {
    const out = [];
    for (const [hex, p] of state.planes) {
      if (!state.showGround && isGround(p.ac)) continue;
      const c = current(p, nowS);
      if (c.dist > settings.radiusKm * 1000 * 1.05) continue;
      out.push({ hex, ac: p.ac, c });
    }
    out.sort((a, b) => a.c.slant - b.c.slant);
    return out;
  }

  // ---------- data loading ----------
  async function fetchPlanes() {
    state.lastFetch = Date.now();
    state.nextFetch = state.lastFetch + settings.pollSeconds * 1000;
    if (DEMO) { demoTick(); return; }
    // Round to ~1 km for privacy, enlarge radius to compensate.
    const lat = settings.lat.toFixed(2), lon = settings.lon.toFixed(2);
    const radiusNm = Math.min(250, Math.ceil((settings.radiusKm + 2) / 1.852));
    try {
      const res = await fetch(`${CFG.apiBase}/point/${lat}/${lon}/${radiusNm}`);
      bumpCounter();
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || 'HTTP ' + res.status);
      }
      const data = await res.json();
      const nowS = (data.now || Date.now()) / 1000;
      const fresh = new Map();
      for (const ac of data.ac || []) {
        if (typeof ac.lat !== 'number' || typeof ac.lon !== 'number') continue;
        fresh.set(ac.hex, { ac, t0: nowS - (ac.seen_pos || 0) });
      }
      state.planes = fresh;
      state.error = null;
      for (const p of fresh.values()) queueRoute(callsign(p.ac));
    } catch (e) {
      state.error = 'Abruf fehlgeschlagen (' + e.message + ')';
    }
    render();
  }

  // Look up origin/destination for a callsign at adsbdb.com (cached, one request at a time)
  function queueRoute(cs) {
    if (!cs || routes[cs] || routeQueue.includes(cs) || DEMO) return;
    routeQueue.push(cs);
    if (!routeBusy) nextRoute();
  }
  async function nextRoute() {
    const cs = routeQueue.shift();
    if (!cs) { routeBusy = false; return; }
    routeBusy = true;
    try {
      const res = await fetch(CFG.routeApi + encodeURIComponent(cs));
      if (res.status === 404 || res.ok) {
        const data = res.ok ? await res.json() : null;
        const fr = data && data.response && data.response.flightroute;
        routes[cs] = { ts: Date.now(), route: fr ? simplifyRoute(fr) : null };
        saveRouteCache();
        render();
      }
    } catch (e) { /* network error: try again on next poll */ }
    setTimeout(nextRoute, 350);
  }
  function simplifyRoute(fr) {
    const ap = (a) => a && { iata: a.iata_code, icao: a.icao_code, city: a.municipality, name: a.name, country: a.country_name, lat: a.latitude, lon: a.longitude };
    return {
      airline: fr.airline && fr.airline.name,
      flightIata: fr.callsign_iata,
      from: ap(fr.origin),
      to: ap(fr.destination),
    };
  }
  // Route databases are sometimes outdated. A route is plausible if the plane is
  // roughly on the way: detour via its position at most 25 % + 150 km longer.
  function routePlausible(r, c) {
    if (!r || !r.from || !r.to || typeof r.from.lat !== 'number' || typeof r.to.lat !== 'number') return true;
    const direct = groundDistance(r.from.lat, r.from.lon, r.to.lat, r.to.lon);
    const via = groundDistance(r.from.lat, r.from.lon, c.lat, c.lon) + groundDistance(c.lat, c.lon, r.to.lat, r.to.lon);
    if (via > direct * 1.25 + 150000) return false;
    // low planes (< 2000 m) are climbing out or landing: must be near one end of the route
    if (c.altFt * FT < 2000) {
      const near = Math.min(groundDistance(r.from.lat, r.from.lon, c.lat, c.lon), groundDistance(r.to.lat, r.to.lon, c.lat, c.lon));
      if (near > 60000) return false;
    }
    return true;
  }

  function routeOf(ac) {
    if (ac._demoRoute) return ac._demoRoute;
    const r = routes[callsign(ac)];
    return r ? r.route : undefined; // undefined = not loaded yet, null = unknown
  }

  // ---------- demo mode ----------
  const DEMO_FLIGHTS = [
    ['DLH400', 'Lufthansa', 'FRA', 'Frankfurt', 'JFK', 'New York', 'B748'],
    ['RYR8AB', 'Ryanair', 'STN', 'London', 'BGY', 'Bergamo', 'B38M'],
    ['EWG7KM', 'Eurowings', 'DUS', 'Düsseldorf', 'PMI', 'Palma', 'A320'],
    ['UAE45', 'Emirates', 'DXB', 'Dubai', 'FRA', 'Frankfurt', 'A388'],
    ['BAW902', 'British Airways', 'LHR', 'London', 'FRA', 'Frankfurt', 'A320'],
    ['THY1PX', 'Turkish Airlines', 'IST', 'Istanbul', 'HAM', 'Hamburg', 'A21N'],
    ['AFR1418', 'Air France', 'CDG', 'Paris', 'PRG', 'Prag', 'A319'],
    ['KLM34T', 'KLM', 'AMS', 'Amsterdam', 'VIE', 'Wien', 'E295'],
    ['CFG1KT', 'Condor', 'FRA', 'Frankfurt', 'HRG', 'Hurghada', 'A21N'],
    ['SWR283', 'Swiss', 'ZRH', 'Zürich', 'BER', 'Berlin', 'BCS3'],
    ['QTR69', 'Qatar Airways', 'DOH', 'Doha', 'FRA', 'Frankfurt', 'A359'],
    ['DLH9TA', 'Lufthansa', 'MUC', 'München', 'HAM', 'Hamburg', 'A20N'],
  ];
  function demoTick() {
    const nowS = Date.now() / 1000;
    // drop planes that left the area, then refill
    for (const [hex, p] of state.planes) {
      if (current(p, nowS).dist > settings.radiusKm * 1000) state.planes.delete(hex);
    }
    let i = 0;
    while (state.planes.size < DEMO_FLIGHTS.length && i++ < 50) {
      const f = DEMO_FLIGHTS[Math.floor(Math.random() * DEMO_FLIGHTS.length)];
      const hex = 'demo' + f[0];
      if (state.planes.has(hex)) continue;
      const [lat, lon] = destination(settings.lat, settings.lon, Math.random() * 360, Math.sqrt(Math.random()) * settings.radiusKm * 900);
      const cruise = Math.random() < 0.7;
      state.planes.set(hex, {
        t0: nowS,
        ac: {
          hex, flight: f[0], t: f[6], r: 'D-DEMO', lat, lon,
          alt_baro: cruise ? 30000 + Math.round(Math.random() * 9) * 1000 : 4000 + Math.round(Math.random() * 12000),
          gs: cruise ? 420 + Math.random() * 80 : 220 + Math.random() * 80,
          track: Math.random() * 360,
          baro_rate: cruise ? 0 : (Math.random() < 0.5 ? -1200 : 1500),
          _demoRoute: { airline: f[1], from: { iata: f[2], city: f[3] }, to: { iata: f[4], city: f[5] } },
        },
      });
    }
    render();
  }

  // ---------- compass ----------
  function stopCompass() {
    window.removeEventListener('deviceorientationabsolute', onOrientation);
    window.removeEventListener('deviceorientation', onOrientation);
    state.heading = null;
    $('#btn-compass').classList.remove('active');
    render();
  }
  async function toggleCompass() {
    if ($('#btn-compass').classList.contains('active')) { stopCompass(); return; }
    if (typeof DeviceOrientationEvent === 'undefined') { alert('Dieses Gerät hat keinen Kompass.'); return; }
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        if (await DeviceOrientationEvent.requestPermission() !== 'granted') return;
      } catch (e) { alert('Kompass-Zugriff nicht erlaubt.'); return; }
    }
    const evt = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(evt, onOrientation);
    $('#btn-compass').classList.add('active');
    setTimeout(() => {
      if (state.heading === null && $('#btn-compass').classList.contains('active')) {
        stopCompass();
        alert('Kein Kompass-Signal. Auf dem Computer gibt es meist keinen Kompass – probier es auf dem Handy.');
      }
    }, 3000);
  }
  function onOrientation(e) {
    let h = null;
    if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;          // iOS
    else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;                // Android
    if (h === null) return;
    const screenAngle = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
    h = (h + screenAngle + 360) % 360;
    // smooth (shortest way around the circle)
    if (state.heading === null) state.heading = h;
    else {
      const diff = ((h - state.heading + 540) % 360) - 180;
      state.heading = (state.heading + diff * 0.25 + 360) % 360;
    }
  }

  // ---------- rendering ----------
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtKm = (m) => m < 10000 ? (m / 1000).toFixed(1).replace('.', ',') + ' km' : Math.round(m / 1000) + ' km';
  const fmtAlt = (ft) => Math.round(ft * FT / 10) * 10 + ' m';
  const fmtInt = (n) => Math.round(n).toLocaleString('de-DE');
  const PLANE_PATH = 'M0,-1 L0.12,-0.35 L0.85,0.15 L0.85,0.3 L0.12,0.05 L0.1,0.6 L0.35,0.8 L0.35,0.92 L0,0.82 L-0.35,0.92 L-0.35,0.8 L-0.1,0.6 L-0.12,0.05 L-0.85,0.3 L-0.85,0.15 L-0.12,-0.35 Z';

  function routeText(r, c, long) {
    if (r === undefined) return '…';
    if (!r || !r.from || !r.to) return 'Strecke unbekannt';
    const a = (x) => long ? `${esc(x.city || x.name)} (${esc(x.iata || x.icao)})` : esc(x.iata || x.icao);
    const text = `${a(r.from)} → ${a(r.to)}`;
    if (routePlausible(r, c)) return text;
    return long
      ? `<s>${text}</s> <span class="small">– laut Datenbank, passt aber nicht zur Position (veraltet?)</span>`
      : `<s>${text}</s> ?`;
  }

  function render() {
    const nowS = Date.now() / 1000;
    const planes = visiblePlanes(nowS);
    if (params.get('select') === 'first' && !state.selected && planes.length && ['localhost', '127.0.0.1'].includes(location.hostname)) {
      state.selected = planes.find((p) => p.c.el > 10) ? planes.find((p) => p.c.el > 10).hex : planes[0].hex;
    }
    renderStatus(planes.length);
    renderRadar(planes);
    renderList(planes);
    renderDetail(planes.find((p) => p.hex === state.selected), planes.length);
  }

  function renderStatus(n) {
    const el = $('#status');
    const parts = [];
    if (DEMO) parts.push('<span class="demo">Demo-Modus (simulierte Flugzeuge)</span>');
    if (state.error) parts.push(`<span class="err">${esc(state.error)}</span>`);
    parts.push(`${n} Flugzeug${n === 1 ? '' : 'e'} im Umkreis von ${settings.radiusKm} km`);
    if (state.lastFetch) {
      const ago = Math.round((Date.now() - state.lastFetch) / 1000);
      const next = Math.max(0, Math.round((state.nextFetch - Date.now()) / 1000));
      parts.push(document.hidden ? 'pausiert' : `aktualisiert vor ${ago} s, nächste in ${next} s`);
    }
    if (!DEMO) parts.push(`${counter()} Abfragen heute`);
    if (!settings.custom) parts.push('Beispiel-Standort Frankfurt – oben „Standort“ festlegen');
    el.innerHTML = parts.join(' · ');
  }

  function project(c) {
    // returns [x, y] in radar units (radius 1) or null if not drawable
    const rot = state.heading || 0;
    let r;
    if (state.view === 'sky') {
      if (c.el < 0) return null;
      r = (90 - c.el) / 90;
    } else {
      r = Math.min(1, c.dist / (settings.radiusKm * 1000));
    }
    const a = (c.az - rot) * DEG;
    return [r * Math.sin(a), -r * Math.cos(a)];
  }

  function renderRadar(planes) {
    const svg = $('#radar');
    const rot = state.heading || 0;
    let s = '';
    // facing wedge when compass is on
    if (state.heading !== null) {
      s += `<path class="facing" d="M0,0 L${Math.sin(-30 * DEG)},${-Math.cos(-30 * DEG)} A1,1 0 0 1 ${Math.sin(30 * DEG)},${-Math.cos(30 * DEG)} Z"/>`;
    }
    // rings
    const rings = state.view === 'sky' ? [[1 / 3, '60°'], [2 / 3, '30°'], [1, '0°']] : [1 / 3, 2 / 3, 1].map((f) => [f, Math.round(settings.radiusKm * f) + ' km']);
    for (const [f, label] of rings) {
      s += `<circle class="ring" r="${f}"/>`;
      s += `<text class="ring-label" x="${(f * Math.sin(155 * DEG) + 0.015).toFixed(3)}" y="${(-f * Math.cos(155 * DEG) - 0.015).toFixed(3)}">${label}</text>`;
    }
    for (let d = 0; d < 360; d += 45) {
      const a = (d - rot) * DEG;
      s += `<line class="axis" x1="0" y1="0" x2="${Math.sin(a)}" y2="${-Math.cos(a)}"/>`;
    }
    ['N', 'O', 'S', 'W'].forEach((t, i) => {
      const a = (i * 90 - rot) * DEG;
      s += `<text class="cardinal${i === 0 ? ' north' : ''}" x="${1.07 * Math.sin(a)}" y="${-1.07 * Math.cos(a)}">${t}</text>`;
    });
    s += '<circle class="me" r="0.018"/>';

    // selected plane: line from centre
    const sel = planes.find((p) => p.hex === state.selected);
    if (sel) {
      const xy = project(sel.c);
      if (xy) s += `<line class="trail" x1="0" y1="0" x2="${xy[0]}" y2="${xy[1]}"/>`;
    }
    // planes (selected last = on top)
    const ordered = planes.filter((p) => p.hex !== state.selected).concat(sel ? [sel] : []);
    for (const p of ordered) {
      const xy = project(p.c);
      if (!xy) continue;
      const cls = ['plane', p.c.el < LOW_ELEVATION_DEG ? 'low' : '', p.hex === state.selected ? 'sel' : ''].join(' ');
      const size = p.hex === state.selected ? 0.05 : 0.036;
      const track = typeof p.ac.track === 'number' ? p.ac.track : 0;
      const label = callsign(p.ac) || p.ac.r || p.hex;
      s += `<g class="${cls}" data-hex="${esc(p.hex)}" transform="translate(${xy[0].toFixed(4)},${xy[1].toFixed(4)})">`;
      s += `<circle class="hit" r="0.06"/>`;
      s += `<path d="${PLANE_PATH}" transform="rotate(${(track - rot).toFixed(1)}) scale(${size})"/>`;
      s += `<text x="0.05" y="0.015">${esc(label)}</text></g>`;
    }
    svg.innerHTML = s;

    $('#view-hint').textContent = state.view === 'sky'
      ? 'Himmel: Mitte = genau über dir, Rand = Horizont. Grau = sehr tief am Horizont, wahrscheinlich verdeckt.'
      : 'Karte: Draufsicht, Norden oben' + (state.heading !== null ? ' – gedreht nach deiner Blickrichtung (hell markiert).' : '.');
  }

  function renderList(planes) {
    const ul = $('#list');
    if (!planes.length) {
      ul.innerHTML = `<li class="empty">${state.lastFetch ? 'Gerade keine Flugzeuge im Umkreis.' : 'Lade …'}</li>`;
      return;
    }
    ul.innerHTML = planes.map((p) => {
      const { c, ac } = p;
      const r = routeOf(ac);
      const where = c.el >= 0 ? `${DIRS_SHORT[dirIndex(c.az)]} ${Math.round(c.az)}° · ${Math.round(c.el)}° hoch` : `${DIRS_SHORT[dirIndex(c.az)]} · unter Horizont`;
      return `<li data-hex="${esc(p.hex)}" class="${p.hex === state.selected ? 'sel' : ''}">
        <span class="cs">${esc(callsign(ac) || ac.r || p.hex)}</span>
        <span class="where">${where}</span>
        <span class="route">${routeText(r, c, false)}${ac.t ? ' · ' + esc(TYPES[ac.t] || ac.t) : ''}</span>
        <span class="meta">${isGround(ac) ? 'am Boden' : fmtAlt(c.altFt)} · ${fmtKm(c.dist)}</span>
      </li>`;
    }).join('');
  }

  function renderDetail(p, count) {
    const box = $('#detail');
    if (!p) {
      box.classList.add('hidden');
      if (state.selected && count) state.selected = null;
      return;
    }
    const { c, ac } = p;
    const r = routeOf(ac);
    const dir = DIRS[dirIndex(c.az)];
    let look = c.el >= 0
      ? `Schau nach ${dir} (${Math.round(c.az)}°), ${Math.round(c.el)}° über dem Horizont`
      : `Richtung ${dir} (${Math.round(c.az)}°), noch unter dem Horizont`;
    let turn = '';
    if (state.heading !== null) {
      const rel = ((c.az - state.heading + 540) % 360) - 180;
      turn = Math.abs(rel) < 12 ? 'Genau vor dir ↑' : `Dreh dich ${Math.round(Math.abs(rel))}° nach ${rel > 0 ? 'rechts ↻' : 'links ↺'}`;
    }
    const lowNote = c.el >= 0 && c.el < LOW_ELEVATION_DEG ? ' – sehr tief, wahrscheinlich hinter Bäumen oder Häusern' : '';
    const rate = typeof ac.baro_rate === 'number' ? ac.baro_rate : ac.geom_rate;
    const climb = typeof rate === 'number' && Math.abs(rate) > 300 ? (rate > 0 ? ' ↗ steigt' : ' ↘ sinkt') : '';
    const speed = typeof ac.gs === 'number' ? fmtInt(ac.gs * 1.852) + ' km/h' : '–';
    const link = ac._demoRoute ? '' : `<a href="https://globe.adsb.lol/?icao=${encodeURIComponent(ac.hex)}" target="_blank" rel="noopener">Auf der Weltkarte ansehen ↗</a>`;
    box.classList.remove('hidden');
    box.innerHTML = `
      <p class="look">${look}${lowNote}</p>
      ${turn ? `<p class="turn">${turn}</p>` : ''}
      <div class="title">
        <h3>${esc(callsign(ac) || ac.r || ac.hex)}${r && r.airline && routePlausible(r, c) ? ' · ' + esc(r.airline) : ''}</h3>
        <button class="close" title="Schließen">✕</button>
      </div>
      <p class="route-big">${routeText(r, c, true)}</p>
      <dl>
        <dt>Flugzeug</dt><dd>${esc(TYPES[ac.t] || ac.t || '–')}${ac.r ? ' · ' + esc(ac.r) : ''}</dd>
        <dt>Flughöhe</dt><dd>${isGround(ac) ? 'am Boden' : fmtAlt(c.altFt) + ' (' + fmtInt(c.altFt) + ' ft)'}${climb}</dd>
        <dt>Tempo</dt><dd>${speed}</dd>
        <dt>Entfernung</dt><dd>${fmtKm(c.dist)} (Luftlinie zum Flugzeug ${fmtKm(c.slant)})</dd>
      </dl>
      ${link}`;
  }

  // ---------- UI wiring ----------
  function select(hex) {
    state.selected = state.selected === hex ? null : hex;
    render();
  }

  function openSettings() {
    const f = $('#settings-form');
    f.lat.value = settings.lat;
    f.lon.value = settings.lon;
    f.radius.value = settings.radiusKm;
    f.poll.value = settings.pollSeconds;
    $('#radius-out').value = settings.radiusKm;
    $('#poll-out').value = settings.pollSeconds;
    $('#geo-msg').textContent = '';
    $('#settings').showModal();
  }

  function init() {
    $('#radar').addEventListener('click', (e) => {
      const g = e.target.closest('[data-hex]');
      if (g) select(g.dataset.hex);
    });
    $('#list').addEventListener('click', (e) => {
      const li = e.target.closest('[data-hex]');
      if (li) select(li.dataset.hex);
    });
    $('#detail').addEventListener('click', (e) => {
      if (e.target.closest('.close')) select(state.selected);
    });
    document.querySelectorAll('.view-toggle button').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === state.view);
      b.addEventListener('click', () => {
        state.view = b.dataset.view;
        localStorage.setItem('skywatch.view', state.view);
        document.querySelectorAll('.view-toggle button').forEach((x) => x.classList.toggle('active', x === b));
        render();
      });
    });
    $('#opt-ground').checked = state.showGround;
    $('#opt-ground').addEventListener('change', (e) => {
      state.showGround = e.target.checked;
      localStorage.setItem('skywatch.ground', state.showGround ? '1' : '0');
      render();
    });
    $('#btn-compass').addEventListener('click', toggleCompass);
    $('#btn-settings').addEventListener('click', openSettings);

    const form = $('#settings-form');
    form.radius.addEventListener('input', () => { $('#radius-out').value = form.radius.value; });
    form.poll.addEventListener('input', () => { $('#poll-out').value = form.poll.value; });
    $('#btn-geo').addEventListener('click', () => {
      const msg = $('#geo-msg');
      if (!navigator.geolocation) { msg.textContent = 'Standortabfrage wird nicht unterstützt.'; return; }
      msg.textContent = 'Suche Standort …';
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          form.lat.value = pos.coords.latitude.toFixed(5);
          form.lon.value = pos.coords.longitude.toFixed(5);
          msg.textContent = `Gefunden (Genauigkeit ca. ${Math.round(pos.coords.accuracy)} m). Jetzt speichern.`;
        },
        (err) => { msg.textContent = 'Standort nicht verfügbar: ' + err.message; },
        { enableHighAccuracy: true, timeout: 15000 }
      );
    });
    $('#settings').addEventListener('close', () => {
      if ($('#settings').returnValue !== 'save') return;
      const lat = parseFloat(form.lat.value), lon = parseFloat(form.lon.value);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const moved = lat !== settings.lat || lon !== settings.lon;
      Object.assign(settings, {
        lat, lon,
        radiusKm: parseFloat(form.radius.value),
        pollSeconds: parseFloat(form.poll.value),
        custom: settings.custom || moved,
      });
      saveSettings();
      if (moved) state.planes.clear();
      fetchPlanes();
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() >= state.nextFetch) fetchPlanes();
    });

    // poll loop: only while the tab is visible, to save the daily quota
    setInterval(() => {
      if (!document.hidden && Date.now() >= state.nextFetch) fetchPlanes();
    }, 1000);
    // animation loop
    setInterval(() => { if (!document.hidden && state.heading === null) render(); }, 500);
    setInterval(() => { if (state.heading !== null && !document.hidden) render(); }, 100);

    render();
    fetchPlanes();
  }

  init();
})();
