// Small built-in map: route, track, pins and rider always draw; background tiles when available.
const VeloMap = (() => {
  const box = document.getElementById('map'), tc = document.getElementById('tiles'), oc = document.getElementById('overlay');
  const tx = tc.getContext('2d'), ox = oc.getContext('2d');
  const images = new Map();
  let centre = { lat: 52.1136, lng: -4.0785 }, zoom = 14, w = 0, h = 0, queued = false;
  const data = { route: [], track: [], pins: [], rider: null, heading: 0 };
  const api = { follow: true };

  const size = () => 256 * 2 ** zoom;
  const project = p => {
    const s = Math.sin(p.lat * Math.PI / 180);
    return { x: (p.lng + 180) / 360 * size(), y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * size() };
  };
  const unproject = (x, y) => ({
    lng: x / size() * 360 - 180,
    lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y / size()))) * 180 / Math.PI
  });

  function tile(x, y) {
    const key = `${zoom}/${x}/${y}`;
    let img = images.get(key);
    if (!img) {
      img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = draw;
      img.onerror = () => { img.failed = true; draw(); setTimeout(() => images.delete(key), 15000); };
      img.src = `https://${'abc'[(x + y) % 3]}.tile.opentopomap.org/${key}.png`;
      images.set(key, img);
      if (images.size > 200) images.delete(images.keys().next().value);
    }
    return img;
  }

  function line(points, at, colour, width, dash) {
    if (points.length < 2) return;
    ox.beginPath();
    points.forEach((p, i) => {
      const q = at(p);
      const gap = !i || p.gap || (p.seg !== undefined && p.seg !== points[i - 1].seg);
      gap ? ox.moveTo(q.x, q.y) : ox.lineTo(q.x, q.y);
    });
    ox.strokeStyle = colour; ox.lineWidth = width; ox.lineJoin = 'round'; ox.setLineDash(dash || []); ox.stroke(); ox.setLineDash([]);
  }

  function render() {
    queued = false;
    const dpr = window.devicePixelRatio || 1;
    w = box.clientWidth; h = box.clientHeight;
    for (const c of [tc, oc]) {
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
      c.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
      c.getContext('2d').clearRect(0, 0, w, h);
    }
    const c = project(centre), left = c.x - w / 2, top = c.y - h / 2, n = 2 ** zoom;
    let missing = 0, shown = 0;
    for (let x = Math.floor(left / 256); x * 256 < left + w; x++)
      for (let y = Math.floor(top / 256); y * 256 < top + h; y++) {
        if (y < 0 || y >= n) continue;
        const img = tile((x % n + n) % n, y);
        if (img.complete && img.naturalWidth) { tx.drawImage(img, Math.round(x * 256 - left), Math.round(y * 256 - top), 256, 256); shown++; }
        else if (img.failed) missing++;
      }
    document.getElementById('mapNote').hidden = !(missing && !shown);
    const at = p => { const q = project(p); return { x: q.x - left, y: q.y - top }; };
    line(data.route, at, '#38bdf8', 5, [8, 6]);
    line(data.track, at, '#ea580c', 4);
    ox.font = '800 11px system-ui'; ox.textAlign = 'center';
    for (const p of data.pins) {
      const q = at(p), tw = ox.measureText(p.name).width + 12;
      ox.fillStyle = '#18181b'; ox.fillRect(q.x - tw / 2, q.y - 22, tw, 17);
      ox.beginPath(); ox.arc(q.x, q.y, 4, 0, 7); ox.fill();
      ox.fillStyle = '#fff'; ox.fillText(p.name, q.x, q.y - 10);
    }
    if (data.rider) {
      const q = at(data.rider);
      ox.save(); ox.translate(q.x, q.y); ox.rotate(data.heading * Math.PI / 180);
      ox.beginPath(); ox.moveTo(0, -14); ox.lineTo(10, 11); ox.lineTo(0, 6); ox.lineTo(-10, 11); ox.closePath();
      ox.fillStyle = '#ea580c'; ox.strokeStyle = '#fff'; ox.lineWidth = 2.5; ox.fill(); ox.stroke(); ox.restore();
    }
  }
  function draw() { if (!queued) { queued = true; requestAnimationFrame(render); } }

  const setZoom = z => { zoom = Math.max(3, Math.min(17, z)); draw(); };
  const pointers = new Map();
  let pinch = 0;
  box.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    box.setPointerCapture(e.pointerId); pointers.set(e.pointerId, e); pinch = 0;
  });
  box.addEventListener('pointermove', e => {
    const old = pointers.get(e.pointerId);
    if (!old) return;
    pointers.set(e.pointerId, e);
    if (pointers.size === 1) {
      const c = project(centre);
      centre = unproject(c.x - (e.clientX - old.clientX), c.y - (e.clientY - old.clientY));
      api.follow = false; draw();
    } else {
      const [a, b] = [...pointers.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (!pinch) pinch = d;
      else if (d > pinch * 1.5) { setZoom(zoom + 1); pinch = d; }
      else if (d < pinch / 1.5) { setZoom(zoom - 1); pinch = d; }
    }
  });
  for (const t of ['pointerup', 'pointercancel']) box.addEventListener(t, e => { pointers.delete(e.pointerId); pinch = 0; });
  document.getElementById('zIn').onclick = () => setZoom(zoom + 1);
  document.getElementById('zOut').onclick = () => setZoom(zoom - 1);
  new ResizeObserver(draw).observe(box);

  return Object.assign(api, {
    set(changes) { Object.assign(data, changes); if (api.follow && changes.rider) centre = changes.rider; draw(); },
    recentre() { api.follow = true; if (data.rider) { centre = data.rider; zoom = Math.max(zoom, 15); } draw(); },
    fit(points) {
      if (!points.length) return;
      const lats = points.map(p => p.lat), lngs = points.map(p => p.lng);
      const lo = a => a.reduce((m, v) => Math.min(m, v)), hi = a => a.reduce((m, v) => Math.max(m, v));
      centre = { lat: (lo(lats) + hi(lats)) / 2, lng: (lo(lngs) + hi(lngs)) / 2 };
      for (zoom = 16; zoom > 3; zoom--) {
        const a = project({ lat: hi(lats), lng: lo(lngs) }), b = project({ lat: lo(lats), lng: hi(lngs) });
        if (b.x - a.x < box.clientWidth - 50 && b.y - a.y < box.clientHeight - 50) break;
      }
      api.follow = false; draw();
    }
  });
})();
