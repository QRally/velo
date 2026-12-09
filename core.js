// Pure calculations: no DOM, so they can be tested on their own.
const Core = (() => {
  const M_PER_MILE = 1609.344, rad = d => d * Math.PI / 180;

  function distance(a, b) {
    const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
    return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // Nearest point on the route LINE. Returns metres off and metres along.
  function nearest(route, p) {
    const kx = 111320 * Math.cos(rad(p.lat)), ky = 110540;
    let best = { off: Infinity, along: 0 };
    for (let i = 1; i < route.length; i++) {
      const a = route[i - 1], b = route[i];
      if (b.gap) continue;
      const ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky;
      const dx = (b.lng - p.lng) * kx - ax, dy = (b.lat - p.lat) * ky - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const off = Math.hypot(ax + t * dx, ay + t * dy);
      if (off < best.off) best = { off, along: a.d + (b.d - a.d) * t };
    }
    return best;
  }

  const newRide = () => ({ dist: 0, moving: 0, elapsed: 0, max: 0, ascent: 0, grad: 0, seg: 0, mile: 0 });

  // Turns raw GPS fixes into distance, speed, ascent and gradient.
  function tracker() {
    let anchor = null, last = null, smooth = null, base = null, window_ = [];
    return {
      break() { anchor = last = smooth = base = null; window_ = []; },
      // fix: {lat,lng,t(ms),acc,alt|null,altAcc|null,speed(m/s)|null}
      add(ride, fix, recording) {
        if (!(fix.acc <= 30)) return { good: false };
        let newSegment = false;
        if (last && fix.t - last.t > 30000) { this.break(); ride.seg++; newSegment = true; }
        let mps = fix.speed;
        if (mps == null || !(mps >= 0)) {
          mps = 0;
          if (last) {
            const d = distance(last, fix), dt = (fix.t - last.t) / 1000;
            if (dt > 0 && d > Math.max(2, fix.acc * 0.2)) mps = d / dt;
          }
        }
        if (mps > 40) return { good: false };
        last = fix;
        const mph = mps * 2.23694;
        const out = { good: true, mph, point: null, newSegment };
        if (!recording) return out;
        if (mph > ride.max) ride.max = mph;

        let step = 0;
        if (!anchor) { anchor = fix; out.point = fix; }
        else {
          const d = distance(anchor, fix), dt = (fix.t - anchor.t) / 1000;
          if (d >= Math.max(4, fix.acc * 0.5) && mph >= 1 && d / dt <= 40) {
            step = d; ride.dist += d / M_PER_MILE; anchor = fix; out.point = fix;
          }
        }
        // Ascent: smooth the altitude, then only count changes of 4 m or more.
        if (fix.alt != null && fix.altAcc != null && fix.altAcc <= 15) {
          smooth = smooth == null ? fix.alt : smooth + (fix.alt - smooth) * 0.08;
          if (base == null) base = smooth;
          else if (smooth - base >= 10) { ride.ascent += (smooth - base) * 3.28084; base = smooth; }
          else if (base - smooth >= 10) base = smooth;
          if (step) {
            window_.push({ at: ride.dist * M_PER_MILE, alt: smooth });
            while (window_.length > 2 && ride.dist * M_PER_MILE - window_[1].at >= 150) window_.shift();
            const run = ride.dist * M_PER_MILE - window_[0].at;
            if (run >= 100) ride.grad = Math.max(-20, Math.min(20, (smooth - window_[0].alt) / run * 100));
          }
        }
        return out;
      }
    };
  }

  function tyre({ rider, bike, unit, width, setup, surface }) {
    const k = unit === 'lbs' ? 0.45359237 : 1;
    const kg = (rider + bike) * k;
    if (!(rider > 0 && bike >= 0 && kg >= 40 && kg <= 220))
      return { error: 'Check the weights: rider plus bike must be 40–220 kg (88–485 lb).' };
    if (setup === 'hookless' && width < 28)
      return { error: 'No pressure shown. This app does not support tyres under 28 mm on hookless rims. Check what your rim and tyre makers approve.' };
    let rear = kg * 0.92 * Math.pow(28 / width, 1.48), front = rear * 0.91;
    const m = ({ tubeless: 0.93, hookless: 0.91, tube: 1 })[setup] * ({ dry: 1, wet: 0.92, gravel: 0.8 })[surface];
    front = Math.max(18, Math.min(115, front * m));
    rear = Math.max(20, Math.min(120, rear * m));
    let warning = '';
    if (setup === 'hookless' && rear > 72.5) {
      front = Math.min(72.5, front); rear = Math.min(72.5, rear);
      warning = 'Capped at the 72.5 psi hookless limit. Consider a wider tyre. Your rim may have a lower limit.';
    }
    return { front, rear, warning };
  }

  function parseGPX(text, fallback) {
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    const all = n => Array.from(doc.getElementsByTagNameNS('*', n));
    let groups = all('trkseg').map(s => Array.from(s.getElementsByTagNameNS('*', 'trkpt')));
    if (!groups.some(g => g.length > 1)) groups = all('rte').map(r => Array.from(r.getElementsByTagNameNS('*', 'rtept')));
    const points = [];
    let d = 0;
    for (const g of groups) {
      let first = true;
      for (const el of g) {
        const lat = parseFloat(el.getAttribute('lat')), lng = parseFloat(el.getAttribute('lon'));
        if (!(Math.abs(lat) <= 85 && Math.abs(lng) <= 180)) continue;
        const e = el.getElementsByTagNameNS('*', 'ele')[0];
        const ele = e ? parseFloat(e.textContent) : NaN;
        const p = { lat, lng, alt: Number.isFinite(ele) ? ele : null };
        if (first) p.gap = points.length > 0; else d += distance(points[points.length - 1], p);
        p.d = d; first = false; points.push(p);
      }
    }
    if (points.length < 2) return null;
    const named = all('name').find(n => ['trk', 'rte', 'metadata'].includes(n.parentNode.localName));
    return { name: (named && named.textContent.trim()) || fallback, points };
  }

  const esc = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

  function toGPX(track, pins) {
    const body = p => (p.alt != null ? `<ele>${p.alt.toFixed(1)}</ele>` : '') + `<time>${new Date(p.t).toISOString()}</time>`;
    const pos = p => `lat="${p.lat.toFixed(6)}" lon="${p.lng.toFixed(6)}"`;
    const segs = [];
    track.forEach((p, i) => {
      if (!i || p.seg !== track[i - 1].seg) segs.push([]);
      segs[segs.length - 1].push(`<trkpt ${pos(p)}>${body(p)}</trkpt>`);
    });
    return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Velo-Instrument" xmlns="http://www.topografix.com/GPX/1/1">\n' +
      pins.map(w => `<wpt ${pos(w)}>${body(w)}<name>${esc(w.name)}</name></wpt>\n`).join('') +
      '<trk><name>Velo-Instrument ride</name>\n' + segs.map(s => `<trkseg>\n${s.join('\n')}\n</trkseg>\n`).join('') + '</trk>\n</gpx>\n';
  }

  return { M_PER_MILE, distance, nearest, newRide, tracker, tyre, parseGPX, toGPX };
})();
