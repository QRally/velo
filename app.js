const $ = id => document.getElementById(id);

// ---------- storage (IndexedDB) ----------
let db = null;
const openDB = () => new Promise((res, rej) => {
  const r = indexedDB.open('velo', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('points', { autoIncrement: true }); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
let warned = false;
function storageFailed() { if (!warned) { warned = true; toast('Cannot save on this device. Export your ride before closing.', 8000); } }
function write(store, fn) {
  if (!db) return storageFailed();
  try { const t = db.transaction(store, 'readwrite'); t.onerror = t.onabort = storageFailed; fn(t.objectStore(store)); t.commit?.(); }
  catch (e) { storageFailed(); }
}
const read = (store, method, key) => new Promise(res => {
  if (!db) return res(undefined);
  const r = db.transaction(store).objectStore(store)[method](key);
  r.onsuccess = () => res(r.result); r.onerror = () => res(undefined);
});
const put = (key, value) => write('kv', s => s.put(value, key));

// ---------- state ----------
let ride = Core.newRide(), track = [], pins = [], route = null;
let running = false, sim = null, speedMph = 0, lastFix = null, lastTick = Date.now(), altitude = null;
let watchId = null, voice = true, wantWake = false, wakeLock = null, offRoute = false, offCount = 0, lastAlert = 0, along = null, lastClimb = 0;
const tracker = Core.tracker();

const saveRide = () => { if (!sim) put('ride', { ride, pins, running, at: Date.now() }); };

function toast(text, ms = 3000) {
  const el = $('toast'); el.textContent = text; el.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.hidden = true, ms);
}
function say(text) {
  if (!voice || !('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text); u.lang = 'en-GB'; speechSynthesis.speak(u);
}
function gpsBadge(text, kind) { $('gps').textContent = text; $('gps').className = 'pill ' + kind; }

// ---------- dial ----------
const angle = mph => -135 + Math.max(0, Math.min(40, mph)) / 40 * 270;
(function ticks() {
  let svg = '';
  for (let m = 0; m <= 40; m++) {
    const a = angle(m), major = m % 5 === 0, r = (a - 90) * Math.PI / 180;
    svg += `<line x1="160" y1="20" x2="160" y2="${major ? 38 : 28}" stroke-width="${major ? 3 : 1}" transform="rotate(${a} 160 160)"/>`;
    if (major) svg += `<text x="${160 + 104 * Math.cos(r)}" y="${165 + 104 * Math.sin(r)}">${m}</text>`;
  }
  $('ticks').innerHTML = svg;
})();

// ---------- display ----------
const hms = s => [s / 3600, s / 60 % 60, s % 60].map(v => String(Math.floor(v)).padStart(2, '0')).join(':');
function render() {
  const avg = ride.moving > 0 ? ride.dist / (ride.moving / 3600) : 0;
  $('needle').setAttribute('transform', `rotate(${angle(speedMph)} 160 160)`);
  $('avgBug').setAttribute('transform', `rotate(${angle(avg)} 160 160)`);
  $('speed').textContent = speedMph.toFixed(1);
  $('dist').textContent = ride.dist.toFixed(2);
  $('moving').textContent = hms(ride.moving);
  $('elapsed').textContent = hms(ride.elapsed);
  $('avg').textContent = avg.toFixed(1);
  $('max').textContent = ride.max.toFixed(1);
  $('alt').textContent = altitude == null ? '---' : Math.round(altitude * 3.28084);
  $('ascent').textContent = Math.round(ride.ascent);
  const g = ride.grad;
  $('grad').textContent = (g > 0 ? '+' : '') + g.toFixed(1);
  $('gradLabel').textContent = g >= 8 ? 'Steep climb' : g >= 3.5 ? 'Climbing' : g <= -3.5 ? 'Descent' : 'Flat / rolling';
  $('pinCount').textContent = pins.length;
  $('ptCount').textContent = track.length;
  $('bStart').textContent = running ? 'Pause ride' : ride.elapsed ? 'Resume ride' : 'Start ride';
  $('bStart').className = 'btn big span2 ' + (running ? 'paused' : 'good');
}

function drawElevation() {
  const c = $('elev'), dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = 80;
  c.width = w * dpr; c.height = h * dpr;
  const x = c.getContext('2d'); x.scale(dpr, dpr);
  const pts = route ? route.points.filter(p => p.alt != null) : [];
  if (pts.length < 2) {
    $('elevRange').textContent = '';
    x.fillStyle = '#888'; x.font = '12px system-ui'; x.textAlign = 'center';
    x.fillText(route ? 'This route has no elevation data' : 'Load a GPX route to see its profile', w / 2, 44);
    return;
  }
  let lo = Infinity, hi = -Infinity;
  for (const p of pts) { lo = Math.min(lo, p.alt); hi = Math.max(hi, p.alt); }
  const total = route.points[route.points.length - 1].d || 1, step = Math.max(1, Math.floor(pts.length / 600));
  x.beginPath();
  pts.forEach((p, i) => {
    if (i % step && i !== pts.length - 1) return;
    const px = p.d / total * w, py = h - 6 - (p.alt - lo) / Math.max(10, hi - lo) * (h - 14);
    i ? x.lineTo(px, py) : x.moveTo(px, py);
  });
  x.strokeStyle = '#ea580c'; x.lineWidth = 2; x.stroke();
  if (along != null) { x.fillStyle = '#0284c7'; x.fillRect(along / total * w - 1, 0, 3, h); }
  $('elevRange').textContent = `${Math.round(lo * 3.28084)}–${Math.round(hi * 3.28084)} ft`;
}

// ---------- route ----------
function clearAlert() { offRoute = false; offCount = 0; $('offBanner').hidden = true; $('mapCard').classList.remove('off'); }
function setRoute(r, save) {
  route = r; along = null; clearAlert();
  $('routeName').textContent = r ? `${r.name} (${(r.points[r.points.length - 1].d / Core.M_PER_MILE).toFixed(1)} mi)` : 'Elevation profile';
  $('routeBadge').hidden = !r; $('routeBadge').textContent = 'Route loaded'; $('routeBadge').className = 'pill';
  VeloMap.set({ route: r ? r.points : [] });
  if (save && !sim) put('route', r);
  drawElevation();
}
function demoRoute() {
  const raw = [[52.1136,-4.0785,125],[52.1165,-4.072,140],[52.121,-4.0615,175],[52.1265,-4.049,225],[52.1315,-4.035,285],[52.134,-4.021,322],[52.129,-4.012,290],[52.1215,-4.0165,240],[52.1155,-4.028,195],[52.1105,-4.043,162],[52.1085,-4.0595,142],[52.1108,-4.0715,130],[52.1136,-4.0785,125]];
  let d = 0;
  const points = raw.map(([lat, lng, alt], i) => {
    if (i) d += Core.distance({ lat: raw[i - 1][0], lng: raw[i - 1][1] }, { lat, lng });
    return { lat, lng, alt, d };
  });
  return { name: 'Demo loop (straight lines, not roads)', points };
}
function checkRoute(fix) {
  if (!route) return;
  const n = Core.nearest(route.points, fix);
  const limit = (offRoute ? 30 : 45) + Math.min(fix.acc, 30);
  const out = n.off > limit;
  if (!out) along = n.along;
  offCount = out === offRoute ? 0 : offCount + 1;
  if (offCount >= 3) { offRoute = out; offCount = 0; if (!out) say('Back on route.'); lastAlert = 0; }
  $('offBanner').hidden = !offRoute; $('mapCard').classList.toggle('off', offRoute);
  $('routeBadge').textContent = offRoute ? 'Off route' : out ? 'Checking…' : 'On route';
  $('routeBadge').className = 'pill ' + (offRoute ? 'bad' : out ? 'warn' : 'ok');
  if (offRoute) {
    $('offBanner').textContent = `OFF ROUTE ${Math.round(n.off)} m`;
    if (Date.now() - lastAlert > 20000) { lastAlert = Date.now(); say(`Off route by ${Math.round(n.off)} metres.`); navigator.vibrate?.([200, 100, 200]); }
  }
}

// ---------- GPS ----------
function onFix(fix, heading) {
  const out = tracker.add(ride, fix, running);
  if (!out.good) { if (!sim) gpsBadge(`Weak GPS ±${Math.round(fix.acc)} m`, 'warn'); return; }
  const previous = lastFix;
  lastFix = fix; speedMph = out.mph; altitude = fix.alt;
  if (!sim) gpsBadge(`GPS locked ±${Math.round(fix.acc)} m`, 'ok');
  if (out.point) {
    const p = { lat: fix.lat, lng: fix.lng, alt: fix.alt, t: fix.t, seg: ride.seg };
    track.push(p);
    if (!sim) { write('points', s => s.add(p)); saveRide(); }
    const mile = Math.floor(ride.dist);
    if (mile > ride.mile) { ride.mile = mile; say(`${mile} ${mile === 1 ? 'mile' : 'miles'}. Average ${(ride.dist / Math.max(1, ride.moving) * 3600).toFixed(1)} miles per hour.`); }
    if (ride.grad >= 7.5 && fix.t - lastClimb > 60000) { lastClimb = fix.t; say(`Steep climb, ${Math.round(ride.grad)} percent.`); }
  }
  const changes = { rider: fix, track };
  if (heading >= 0 && out.mph > 2) changes.heading = heading;
  else if (previous && Core.distance(previous, fix) > 4) changes.heading = Math.atan2((fix.lng - previous.lng) * Math.cos(fix.lat * Math.PI / 180), fix.lat - previous.lat) * 180 / Math.PI;
  VeloMap.set(changes);
  checkRoute(fix); drawElevation(); render();
}
function startGPS() {
  if (!navigator.geolocation) return gpsBadge('No GPS', 'bad');
  if (watchId !== null) return;
  gpsBadge('Finding GPS…', 'warn');
  watchId = navigator.geolocation.watchPosition(pos => {
    if (sim) return;
    const c = pos.coords;
    onFix({ lat: c.latitude, lng: c.longitude, t: pos.timestamp || Date.now(), acc: c.accuracy, alt: c.altitude, altAcc: c.altitudeAccuracy, speed: c.speed }, c.heading);
  }, err => {
    if (sim) return;
    if (err.code === 1) { stopGPS(); gpsBadge('Location blocked', 'bad'); toast('Allow location for this app in your phone settings, then try again.', 7000); }
    else gpsBadge('GPS signal lost', 'bad');
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
}
function stopGPS() { if (watchId !== null) navigator.geolocation.clearWatch(watchId); watchId = null; }

// ---------- ride controls ----------
function setRunning(on) {
  tick();
  running = on; speedMph = 0; tracker.break();
  if (on) { if (ride.elapsed) ride.seg++; if (!sim) { startGPS(); setWake(true); navigator.storage?.persist?.(); } }
  saveRide(); render();
}
function tick() {
  const now = Date.now(), dt = (now - lastTick) / 1000;
  lastTick = now;
  const fresh = lastFix && now - lastFix.t < 5000;
  if (!fresh) speedMph = 0;
  const warn = $('recWarn');
  if (!running && !sim && fresh && speedMph >= 5) {
    warn.hidden = false;
    if (Date.now() - (tick.said || 0) > 60000) { tick.said = Date.now(); say('Ride is not recording.'); navigator.vibrate?.(300); }
  } else warn.hidden = true;
  if (!running) return;
  ride.elapsed += dt;
  const auto = $('autopause').checked;
  const paused = auto && !(fresh && speedMph >= 2);
  // Gaps (phone locked, app in background) never count as moving time with auto-pause on.
  if (!paused && (!auto || dt < 5)) ride.moving += dt;
  $('apState').textContent = !auto ? 'Auto-pause off' : paused ? 'Auto-paused' : 'Auto-pause on';
}

// ---------- simulation (never saved, real ride restored afterwards) ----------
function startSim() {
  if (running) return toast('Pause your ride before simulating.');
  stopGPS();
  sim = { backup: { ride, track, pins, route, altitude, lastFix }, metres: 0, detour: 0 };
  ride = Core.newRide(); track = []; pins = [];
  if (!route) setRoute(demoRoute());
  VeloMap.follow = true; VeloMap.set({ track, pins });
  $('bSim').textContent = 'Stop sim'; $('bSim').classList.add('on'); gpsBadge('SIMULATION', 'warn');
  setRunning(true);
  const stepSim = () => {
    const pts = route.points, total = pts[pts.length - 1].d || 1, d = sim.metres % total;
    let i = 1; while (i < pts.length - 1 && pts[i].d < d) i++;
    const a = pts[i - 1], b = pts[i], t = (d - a.d) / ((b.d - a.d) || 1), shift = sim.detour > 0 ? (sim.detour--, 0.0018) : 0;
    onFix({ lat: a.lat + (b.lat - a.lat) * t + shift, lng: a.lng + (b.lng - a.lng) * t, t: Date.now(), acc: 5,
      alt: a.alt == null || b.alt == null ? null : a.alt + (b.alt - a.alt) * t, altAcc: 5, speed: 7.5 }, -1);
    sim.metres += 7.5;
  };
  stepSim(); sim.timer = setInterval(stepSim, 1000);
}
function stopSim() {
  clearInterval(sim.timer);
  const b = sim.backup;
  running = false; speedMph = 0; tracker.break();
  ({ ride, track, pins, altitude, lastFix } = b);
  sim = null;
  setRoute(b.route);
  VeloMap.set({ track, pins, rider: lastFix });
  $('bSim').textContent = 'Simulate'; $('bSim').classList.remove('on'); $('apState').textContent = 'Auto-pause on';
  gpsBadge('GPS standby', 'warn'); render(); toast('Simulation cleared. Your own ride is unchanged.');
}

// ---------- pins and export ----------
function dropPin(name) {
  $('pinDlg').close();
  pins.push({ name, lat: lastFix.lat, lng: lastFix.lng, alt: lastFix.alt, t: Date.now() });
  VeloMap.set({ pins }); saveRide(); render(); toast(`Pin dropped: ${name}`);
}
async function exportGPX() {
  if (sim) return toast('Stop the simulation first.');
  if (track.length < 2 && !pins.length) return toast('Ride or drop a pin first.');
  const name = `velo-ride-${new Date(track[0]?.t || pins[0].t).toISOString().slice(0, 10)}.gpx`;
  const file = new File([Core.toGPX(track, pins)], name, { type: 'application/gpx+xml' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

// ---------- wake lock ----------
function wakeButton() { $('bWake').textContent = wakeLock ? 'Wake: on' : 'Wake: off'; $('bWake').classList.toggle('on', !!wakeLock); }
async function setWake(on) {
  wantWake = on;
  if (!('wakeLock' in navigator)) { if (on) toast('This browser cannot keep the screen awake.'); return; }
  try {
    if (on && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; wakeButton(); });
    } else if (!on && wakeLock) await wakeLock.release();
  } catch (e) { toast('Could not keep the screen awake.'); }
  wakeButton();
}

// ---------- tyres ----------
let unit = 'kg', tyreChecked = null;
const tyreInputs = () => ({ rider: parseFloat($('rider').value), bike: parseFloat($('bike').value), unit: $('wUnit').value, width: +$('width').value, setup: $('setup').value, surface: $('surface').value });
function calcTyre() {
  $('widthVal').textContent = $('width').value + ' mm';
  const r = Core.tyre(tyreInputs());
  for (const [k, v] of [['f', r.front], ['r', r.rear]]) {
    $(k + 'Psi').textContent = r.error ? '--' : v.toFixed(0);
    $(k + 'Bar').textContent = r.error ? '' : (v * 0.0689476).toFixed(1) + ' bar';
  }
  $('tyreWarn').textContent = r.error || r.warning; $('tyreWarn').hidden = !(r.error || r.warning);
  $('bSaveTyre').disabled = !!r.error;
  return r;
}
function changeUnit() {
  const next = $('wUnit').value;
  if (next === unit) return;
  const f = next === 'lbs' ? 2.20462262 : 1 / 2.20462262;
  for (const id of ['rider', 'bike']) { const v = parseFloat($(id).value); if (v >= 0) $(id).value = +(v * f).toFixed(1); }
  unit = next; calcTyre();
}
function showTyreStatus() {
  if (!tyreChecked) return;
  $('tyreMini').textContent = `Tyres: ${tyreChecked.front}F / ${tyreChecked.rear}R psi`;
  $('lastChecked').textContent = `Last checked: ${tyreChecked.at}`;
}

// ---------- wiring ----------
$('bStart').onclick = () => sim ? stopSim() : setRunning(!running);
$('bReset').onclick = () => {
  if (sim) return stopSim();
  if ((track.length || pins.length || ride.elapsed) && !confirm('Delete this ride and its pins? Export it first if you want to keep it.')) return;
  setRunning(false); ride = Core.newRide(); track = []; pins = []; along = null;
  write('points', s => s.clear()); saveRide(); VeloMap.set({ track, pins }); drawElevation(); render();
};
$('bSim').onclick = () => sim ? stopSim() : startSim();
$('bTest').onclick = () => {
  if (!sim) startSim();
  if (sim) { sim.detour = 10; toast('Simulating a detour…'); }
};
$('bDemo').onclick = () => { if (!sim) { setRoute(demoRoute(), true); VeloMap.fit(route.points); } };
$('bClear').onclick = () => { if (!sim && route && confirm('Remove the loaded route?')) setRoute(null, true); };
$('gpxFile').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  if (sim) stopSim();
  const r = Core.parseGPX(await file.text(), file.name.replace(/\.gpx$/i, ''));
  if (!r) return toast('No route found in that file.');
  setRoute(r, true); VeloMap.fit(r.points); toast(`Loaded ${r.name}`);
};
$('bCentre').onclick = () => { if (!sim) startGPS(); VeloMap.recentre(); };
$('recWarn').onclick = () => setRunning(true);
$('bPin').onclick = () => {
  if (!lastFix || (!sim && Date.now() - lastFix.t > 15000)) { if (!sim) startGPS(); return toast('Waiting for GPS. Try again once locked.'); }
  $('pinDlg').showModal();
};
document.querySelectorAll('[data-pin]').forEach(b => b.onclick = () => dropPin(b.dataset.pin));
$('bExport').onclick = exportGPX;
$('bWake').onclick = () => setWake(!wakeLock);
function applyPrefs(p) {
  voice = p.voice !== false; $('autopause').checked = p.autopause !== false;
  document.body.classList.toggle('night', !!p.night);
  $('bVoice').textContent = voice ? 'Voice: on' : 'Voice: off'; $('bVoice').classList.toggle('on', voice);
  $('bTheme').textContent = p.night ? 'Day' : 'Night';
}
const prefs = () => ({ voice, autopause: $('autopause').checked, night: document.body.classList.contains('night') });
function setPref(change) { const p = { ...prefs(), ...change }; applyPrefs(p); put('prefs', p); }
$('bVoice').onclick = () => { setPref({ voice: !voice }); voice ? say('Voice on') : window.speechSynthesis?.cancel(); };
$('bTheme').onclick = () => setPref({ night: !document.body.classList.contains('night') });
$('autopause').onchange = () => setPref({});
$('bTyres').onclick = $('tyreMini').onclick = () => { calcTyre(); $('tyreDlg').showModal(); };
for (const id of ['rider', 'bike', 'width', 'setup', 'surface']) $(id).oninput = calcTyre;
$('wUnit').onchange = changeUnit;
$('bSaveTyre').onclick = () => {
  const r = calcTyre();
  if (r.error) return;
  tyreChecked = { front: r.front.toFixed(0), rear: r.rear.toFixed(0), at: new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) };
  put('tyres', { inputs: tyreInputs(), checked: tyreChecked });
  showTyreStatus(); $('tyreDlg').close();
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveRide();
  else { if (wantWake) setWake(true); drawElevation(); }
});
addEventListener('pagehide', saveRide);
addEventListener('resize', drawElevation);

// ---------- start ----------
(async function init() {
  try { db = await openDB(); } catch (e) { storageFailed(); }
  applyPrefs(await read('kv', 'get', 'prefs') || {});
  const saved = await read('kv', 'get', 'ride');
  track = await read('points', 'getAll') || [];
  if (saved) { ride = saved.ride; pins = saved.pins; }
  const resume = saved && saved.running && Date.now() - saved.at < 20 * 60000;
  if (track.length) ride.seg = Math.max(ride.seg, track[track.length - 1].seg);
  setRoute(await read('kv', 'get', 'route') || null);
  const t = await read('kv', 'get', 'tyres');
  if (t) {
    for (const [id, key] of [['rider', 'rider'], ['bike', 'bike'], ['wUnit', 'unit'], ['width', 'width'], ['setup', 'setup'], ['surface', 'surface']]) $(id).value = t.inputs[key];
    unit = t.inputs.unit; tyreChecked = t.checked; showTyreStatus();
  }
  calcTyre();
  VeloMap.set({ track, pins });
  if (track.length) { VeloMap.fit(track); if (!resume) toast('Your saved ride is restored. Tap Resume to carry on.', 5000); }
  else if (route) VeloMap.fit(route.points);
  render();
  if (resume) { setRunning(true); toast('Ride resumed automatically after the app reloaded.', 6000); }
  else startGPS();
  setInterval(() => {
    tick(); render();
    const now = new Date(); $('clock').textContent = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    if (running && now.getSeconds() % 3 === 0) saveRide();
  }, 1000);
  $('clock').textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  document.body.dataset.ready = '1';
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => toast('Offline mode needs the app to be served over HTTPS.', 6000));
})();
