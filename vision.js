// Screen capture + board reading.
// 1) getDisplayMedia captures the AirServer window.
// 2) The board is found automatically (autoCalibrate) -> homography maps board coords (u,v) in [0,W]x[0,H] to frame pixels.
// 3) Each tile (plus the area above it, where the character stands) becomes a small feature vector.
// 4) Nearest-neighbour classification against samples the user "taught" from real frames.

class Vision {
  constructor(opts) {
    this.getSize = opts.getSize;          // () => {W,H}
    this.onStatus = opts.onStatus;        // (text, cls)
    this.onFrame = opts.onFrame || (() => {});
    this.feed = document.getElementById('feed');
    this.fctx = this.feed.getContext('2d', { willReadFrequently: true });
    this.rect = document.getElementById('rectified');
    this.rctx = this.rect.getContext('2d');
    this.video = document.createElement('video');
    this.video.muted = true; this.video.playsInline = true;
    this.stream = null;
    this.corners = null;       // normalized [ [x,y] x4 ]
    this.Hm = null;
    this.frame = null;         // ImageData of last frame
    this.samples = this.loadSamples();
    this.lastRead = null;
    this.onAuto = opts.onAuto || (() => {});
    this.loadCorners();
  }


  // ---------- automatic board detection ----------
  // Tile tops are bright, low-saturation (or cyan when highlighted) blocks separated by blue water.
  // Find those blobs, then fit the board grid to them (latticeFit).
  autoCalibrate(opts = {}) {
    this.visibleScore = 0;
    const f = this.frame;
    if (!f) return false;
    const { W, H } = this.getSize();
    const sw = Math.min(360, f.width), sc = f.width / sw, sh = Math.floor(f.height / sc);
    const mask = new Uint8Array(sw * sh);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const i = ((y * sc | 0) * f.width + (x * sc | 0)) * 4;
      const r = f.data[i], g = f.data[i + 1], b = f.data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mn > 165 && (mx - mn) < 0.24 * mx) mask[y * sw + x] = 1;          // white tile top
      else if (b > 225 && g > 195 && r < 150) mask[y * sw + x] = 1;      // cyan highlighted tile (select mode)
    }
    // connected components (4-neighbour)
    const lab = new Int32Array(sw * sh), comps = [], stack = [];
    for (let s = 0; s < mask.length; s++) {
      if (!mask[s] || lab[s]) continue;
      const c = { area: 0, sx: 0, sy: 0, edge: false, x0: 1e9, x1: -1, y0: 1e9, y1: -1, minS: [1e9], maxS: [-1e9], minD: [1e9], maxD: [-1e9] };
      lab[s] = comps.length + 1; stack.push(s);
      while (stack.length) {
        const p = stack.pop(), x = p % sw, y = (p / sw) | 0;
        c.area++; c.sx += x; c.sy += y;
        if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        if (x === 0 || y === 0 || x === sw - 1 || y === sh - 1) c.edge = true;
        const S = x + y, D = x - y;
        if (S < c.minS[0]) c.minS = [S, x, y]; if (S > c.maxS[0]) c.maxS = [S, x, y];
        if (D < c.minD[0]) c.minD = [D, x, y]; if (D > c.maxD[0]) c.maxD = [D, x, y];
        for (const q of [p - 1, p + 1, p - sw, p + sw]) {
          if (q < 0 || q >= mask.length || !mask[q] || lab[q]) continue;
          if ((q === p - 1 && x === 0) || (q === p + 1 && x === sw - 1)) continue;
          lab[q] = lab[s]; stack.push(q);
        }
      }
      comps.push(c);
    }
    // loose shape filter; the lattice fit below rejects anything not on the grid
    const tileLike = c => {
      const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1, fill = c.area / (bw * bh), asp = bw / bh;
      return fill >= 0.3 && asp >= 0.6 && asp <= 6; // occupied tiles are rings (~40% fill); low camera = flat tiles
    };
    let cand = comps.filter(c => !c.edge && c.area >= (sw * sh) * 0.0008 && tileLike(c)).sort((a, b) => b.area - a.area);
    this.calibWhy = 'blobs ' + comps.length + ', tile-like ' + cand.length;
    if (cand.length < 3) return false;
    const n = W * H;
    const ref = cand.slice(0, n).map(c => c.area).sort((a, b) => a - b)[Math.floor(Math.min(n, cand.length) / 2)];
    cand = cand.filter(c => c.area >= ref * 0.3 && c.area <= ref * 3);
    // similar shape to the typical tile (rejects wide buttons / tall panels)
    const refAsp = (() => { const a = cand.map(c => (c.x1 - c.x0 + 1) / (c.y1 - c.y0 + 1)).sort((x, y) => x - y); return a[a.length >> 1]; })();
    cand = cand.filter(c => { const a = (c.x1 - c.x0 + 1) / (c.y1 - c.y0 + 1); return a > refAsp / 1.8 && a < refAsp * 1.8; });
    // drop outliers far from the cluster (UI panels, buttons)
    const med = arr => arr.slice().sort((a, b) => a - b)[arr.length >> 1];
    const mx = med(cand.map(c => c.sx / c.area)), my = med(cand.map(c => c.sy / c.area));
    const dist = c => Math.hypot(c.sx / c.area - mx, c.sy / c.area - my);
    const md = med(cand.map(dist)) || 1;
    cand = cand.filter(c => dist(c) <= md * 3);
    this.calibWhy += ', clustered ' + cand.length;
    if (cand.length < Math.max(3, Math.floor(n * 0.4))) return false;
    this.dbg = { sw, sh, cand: cand.map(c => [c.x0, c.y0, c.x1, c.y1]) };
    let quads = this.latticeFit(cand, W, H, sw, sh) || [];
    const why1 = this.latticeWhy, latticeSure = quads.unique && quads.length ? quads[0] : null;
    // second opinion from the solid (empty) tiles only: their centres aren't pulled by characters
    const solid = cand.filter(c => c.area / ((c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1)) >= 0.6);
    if (solid.length >= 4) quads = quads.concat(this.latticeFit(solid, W, H, sw, sh, 4) || []);
    if (this.corners) quads.push(this.corners.map(p => p.slice()));     // the current view, refined
    { // rough guesses from the extent of all tile blobs (front-ish cameras: a trapezoid)
      const x0 = Math.min(...cand.map(c => c.x0)) / sw, x1 = (Math.max(...cand.map(c => c.x1)) + 1) / sw;
      const y0 = Math.min(...cand.map(c => c.y0)) / sh, y1 = (Math.max(...cand.map(c => c.y1)) + 1) / sh;
      for (const k of [0, 0.06, 0.12]) {
        const tq = [[x0 + k * (x1 - x0), y0], [x1 - k * (x1 - x0), y0], [x1, y1], [x0, y1]];
        quads.push(tq, [tq[3], tq[0], tq[1], tq[2]]);      // board lying either way round
      }
    }
    if (!quads.length) { this.calibWhy += ', lattice: ' + (why1 || this.latticeWhy || 'no fit'); return false; }
    const tm = { mask, sw, sh };
    // rank by template fit plus how many tile blobs land in the middle of a cell (a wrong scale or
    // rotation can still look "white on tiles", but then the blobs sit on cell edges)
    const blobs = cand.map(c => [c.sx / c.area, c.sy / c.area]);
    const agree = q => {
      const hi = homography(q.map(p => [p[0] * sw, p[1] * sh]), [[0, 0], [W, 0], [W, H], [0, H]]);
      let k = 0;
      for (const [x, y] of blobs) {
        const d = hi[6] * x + hi[7] * y + 1, u = (hi[0] * x + hi[1] * y + hi[2]) / d, v = (hi[3] * x + hi[4] * y + hi[5]) / d;
        if (u > 0 && v > 0 && u < W && v < H && Math.abs(u % 1 - 0.5) < 0.3 && Math.abs(v % 1 - 0.5) < 0.3) k++;
      }
      return k / Math.max(1, blobs.length);
    };
    // hidden rows/columns can shift a guess by one tile: try every guess moved by -1/0/+1 tiles too,
    // then refine the most promising ones
    const variants = [];
    for (const q0 of quads) {
      const h = homography([[0, 0], [W, 0], [W, H], [0, H]], q0);
      const mp = (u, v) => { const d = h[6] * u + h[7] * v + 1; return [(h[0] * u + h[1] * v + h[2]) / d, (h[3] * u + h[4] * v + h[5]) / d]; };
      for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) {
        const q = [mp(dx, dy), mp(W + dx, dy), mp(W + dx, H + dy), mp(dx, H + dy)];
        if (q.every(p => isFinite(p[0]) && isFinite(p[1]))) variants.push({ q, s: this.templateScore(q, tm, W, H) + 0.4 * agree(q) });
      }
    }
    variants.sort((a, b) => b.s - a.s);
    let best = null;
    for (const vq of variants.slice(0, 10)) {
      const r = this.refineQuad(vq.q, tm, W, H);
      r.rank = r.score + 0.4 * agree(r.quad);
      if (!best || r.rank > best.rank) best = r;
    }
    if (latticeSure) {   // the tile walk found one clear placement (works well for turned cameras): trust it unless clearly beaten
      const r = this.refineQuad(latticeSure, tm, W, H);
      r.rank = r.score + 0.4 * agree(r.quad);
      if (r.score >= TEMPLATE_MIN_TRACK && r.rank > best.rank - 0.12) best = r;
    }
    this.calibScore = best.score;
    if (this.dbg) this.dbg.best = best.quad;
    this.calibWhy += ', fit ' + best.score.toFixed(2) + ' rank ' + best.rank.toFixed(2);
    const tracking = opts.quiet && this.corners;
    if (tracking ? best.score < TEMPLATE_MIN_TRACK : (best.score < TEMPLATE_MIN || best.rank < RANK_MIN)) { this.calibWhy += ' (too weak)'; return false; }
    let quad = this.orientQuad(best.quad, W, H, this.corners);
    // sanity: convex, reasonably large
    let area = 0;
    for (let i = 0; i < 4; i++) { const [x1, y1] = quad[i], [x2, y2] = quad[(i + 1) % 4]; area += x1 * y2 - x2 * y1; }
    if (area / 2 < 0.03) return false;
    for (let i = 0; i < 4; i++) {
      const a = quad[i], b = quad[(i + 1) % 4], c = quad[(i + 2) % 4];
      if ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) <= 0) return false;
    }
    if (opts.quiet && this.corners) {
      // Keep the current grid while it still explains the frame about as well as anything else.
      // Popups/icons lower every fit at once, so they don't trigger a move; a real camera move
      // (the game zooms when a piece is selected) makes a new fit clearly better.
      const dist = (A, B) => Math.max(...A.map((p, i) => Math.hypot(p[0] - B[i][0], p[1] - B[i][1])));
      // the kept grid must face the right way too (a turned grid reads orange pieces as blue)
      const upright = this.orientQuad(this.corners, W, H, this.corners);
      if (upright.some((p, i) => p !== this.corners[i])) { this.corners = upright; this.saveCorners(); this.updateH(); }
      const cur = this.templateScore(this.corners, tm, W, H);
      this.calibWhy += ', current ' + cur.toFixed(2); this.visibleScore = cur;
      if (best.score < cur + 0.06 || best.rank < RANK_MIN_MOVE || dist(quad, this.corners) < 0.012) { this.trackPending = null; return true; }
      const tp = this.trackPending, now = Date.now();
      // a real move shows up the same on two checks in a row (~0.35 s apart); a one-off odd fit doesn't
      const confirmed = tp && now - tp.t < 3000 && dist(quad, tp.quad) < 0.05;
      if (!confirmed) { this.trackPending = { quad, t: now }; return true; }
      this.trackPending = null;
    }
    this.visibleScore = best.score;
    this.corners = quad; this.saveCorners(); this.updateH();
    return true;
  }

  // Lattice fit: works for any camera rotation.
  // 1) dominant neighbour directions between tile centres, 2) walk the grid tile-to-tile assigning
  // integer coords (adapting the step vectors to perspective), 3) choose the board orientation
  // (W x H, not mirrored) closest to the previous view or to the default view, 4) least-squares homography.
  latticeFit(cand, W, H, sw, sh, minOverride) {
    this.latticeWhy = '';
    const P = cand.map(c => [c.sx / c.area, c.sy / c.area]), n = P.length;
    // empty tiles are solid (reliable centre); occupied tiles are rings partly hidden by characters
    const Wt = cand.map(c => { const f = c.area / ((c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1)); return f * f; });
    if (n < (minOverride || 5)) { this.latticeWhy = 'few points'; return null; };
    const med = arr => arr.slice().sort((a, b) => a - b)[arr.length >> 1];
    const vecs = [];
    for (let i = 0; i < n; i++) {
      const ds = [];
      for (let j = 0; j < n; j++) if (j !== i) ds.push([Math.hypot(P[j][0] - P[i][0], P[j][1] - P[i][1]), j]);
      ds.sort((a, b) => a[0] - b[0]);
      for (const [, j] of ds.slice(0, 2)) vecs.push([P[j][0] - P[i][0], P[j][1] - P[i][1]]);
    }
    const ang = v => { let a = Math.atan2(v[1], v[0]); if (a < 0) a += Math.PI; return a % Math.PI; };
    const B = 36, hist = new Array(B).fill(0);
    for (const v of vecs) hist[Math.floor(ang(v) / Math.PI * B) % B]++;
    const sm = hist.map((_, k) => hist[(k + B - 1) % B] + 2 * hist[k] + hist[(k + 1) % B]);
    const k1 = sm.indexOf(Math.max(...sm));
    let k2 = -1;
    for (let k = 0; k < B; k++) { const d = Math.min(Math.abs(k - k1), B - Math.abs(k - k1)); if (d >= 6 && (k2 < 0 || sm[k] > sm[k2])) k2 = k; }
    const axis = k => {
      const th = (k + 0.5) / B * Math.PI;
      const near = vecs.filter(v => { const d = Math.abs(ang(v) - th); return Math.min(d, Math.PI - d) < Math.PI / 12; });
      if (!near.length) { this.latticeWhy = 'no neighbours'; return null; };
      const L = med(near.map(v => Math.hypot(v[0], v[1])));
      return [Math.cos(th) * L, Math.sin(th) * L];
    };
    const u0 = axis(k1), v0 = axis(k2);
    if (!u0 || !v0) { this.latticeWhy = 'no directions'; return null; };
    // walk the grid
    const cx = med(P.map(p => p[0])), cy = med(P.map(p => p[1]));
    let seed = 0;
    P.forEach((p, i) => { if (Math.hypot(p[0] - cx, p[1] - cy) < Math.hypot(P[seed][0] - cx, P[seed][1] - cy)) seed = i; });
    const coord = new Array(n).fill(null), U = [], V = [], taken = new Set();
    coord[seed] = [0, 0]; U[seed] = u0; V[seed] = v0; taken.add('0,0');
    const queue = [seed];
    while (queue.length) {
      const a = queue.shift();
      const others = [];
      for (let b = 0; b < n; b++) if (coord[b] === null) others.push([Math.hypot(P[b][0] - P[a][0], P[b][1] - P[a][1]), b]);
      others.sort((x, y) => x[0] - y[0]);
      for (const [, b] of others) {
        if (coord[b] !== null) continue;
        const d = [P[b][0] - P[a][0], P[b][1] - P[a][1]], u = U[a], v = V[a];
        const det = u[0] * v[1] - u[1] * v[0];
        if (Math.abs(det) < 1e-6) continue;
        const sx = (d[0] * v[1] - d[1] * v[0]) / det, tx = (u[0] * d[1] - u[1] * d[0]) / det;
        const rs = Math.round(sx), rt = Math.round(tx);
        const tol = Math.abs(rs + rt) === 2 ? 0.2 : 0.3;
        if (Math.abs(sx - rs) > tol || Math.abs(tx - rt) > tol) continue;
        if ((rs !== 0 && rt !== 0) || Math.abs(rs + rt) < 1 || Math.abs(rs + rt) > 2) continue;
        const c = [coord[a][0] + rs, coord[a][1] + rt], key = c[0] + ',' + c[1];
        if (taken.has(key)) continue;
        coord[b] = c; taken.add(key);
        U[b] = rs ? [d[0] / rs, d[1] / rs] : u;
        V[b] = rt ? [d[0] / rt, d[1] / rt] : v;
        queue.push(b);
      }
    }
    if (this.dbg) this.dbg.coord = coord.map((c, i) => c && [c[0], c[1], P[i][0], P[i][1]]);
    let pts = [];
    coord.forEach((c, i) => { if (c) pts.push([c[0], c[1], P[i][0], P[i][1], Wt[i]]); });
    const minPts = minOverride || Math.max(5, Math.ceil(W * H * 0.5));
    if (pts.length < minPts) { this.latticeWhy = 'walk too small'; return null; };
    // robust: refit and drop points that don't sit on the grid (white clothes, UI panels)
    const fit = list => homographyLS(list.map(p => [p[0], p[1]]), list.map(p => [p[2], p[3]]), list.map(p => p[4]));
    const hmap = (h, u, v) => { const d = h[6] * u + h[7] * v + 1; return [(h[0] * u + h[1] * v + h[2]) / d, (h[3] * u + h[4] * v + h[5]) / d]; };
    for (let it = 0; it < 12 && pts.length > minPts; it++) {
      const h = fit(pts);
      let worst = -1, wr = 0;
      pts.forEach((p, k) => {
        const m = hmap(h, p[0], p[1]), m2 = hmap(h, p[0] + 1, p[1]), m3 = hmap(h, p[0], p[1] + 1);
        const cell = Math.min(Math.hypot(m2[0] - m[0], m2[1] - m[1]), Math.hypot(m3[0] - m[0], m3[1] - m[1])) || 1;
        const r = Math.hypot(m[0] - p[2], m[1] - p[3]) / cell;
        if (r > wr) { wr = r; worst = k; }
      });
      if (wr <= 0.28) break;
      pts.splice(worst, 1);
    }
    if (pts.length < minPts) { this.latticeWhy = 'outliers'; return null; };
    // slide a W x H window over the lattice; keep the placements holding the most points
    const is = pts.map(p => p[0]), js = pts.map(p => p[1]);
    const i0 = Math.min(...is), i1 = Math.max(...is), j0 = Math.min(...js), j1 = Math.max(...js);
    const wins = [];
    for (const swap of [false, true]) {
      const wi = swap ? H : W, wj = swap ? W : H;
      for (let a0 = Math.min(i0, i1 - wi + 1); a0 <= Math.max(i0, i1 - wi + 1); a0++)
        for (let b0 = Math.min(j0, j1 - wj + 1); b0 <= Math.max(j0, j1 - wj + 1); b0++) {
          const inside = pts.filter(p => p[0] >= a0 && p[0] < a0 + wi && p[1] >= b0 && p[1] < b0 + wj);
          wins.push({ swap, a0, b0, inside });
        }
    }
    const most = Math.max(...wins.map(w => w.inside.length));
    if (most < minPts) { this.latticeWhy = 'window'; return null; };
    // every placement that holds (nearly) the most points is a candidate; the template fit picks one
    const out = [];
    for (const w of wins.filter(w => w.inside.length >= Math.max(minPts, most - 1)).sort((x, y) => y.inside.length - x.inside.length).slice(0, 8)) {
      for (const fc of [false, true]) {
        const opt = p => {
          const a = w.swap ? p[1] - w.b0 : p[0] - w.a0, b = w.swap ? p[0] - w.a0 : p[1] - w.b0;
          return [fc ? W - 1 - a : a, b];
        };
        const src = [], dst = [], wts = [];
        for (const p of w.inside) { const [c, r] = opt(p); src.push([c + 0.5, r + 0.5]); dst.push([p[2], p[3]]); wts.push(p[4]); }
        // few points (or nearly in a line) make the perspective fit unstable: also try a plain affine fit
        const hs = [affineLS(src, dst)];
        if (w.inside.length >= 6) hs.push(homographyLS(src, dst, wts));
        let okAny = false;
        for (const h of hs) {
          if (!h) continue;
          const map = (u, v) => { const m = hmap(h, u, v); return [m[0] / sw, m[1] / sh]; };
          const quad = [map(0, 0), map(W, 0), map(W, H), map(0, H)];
          if (quad.some(q => !isFinite(q[0]) || !isFinite(q[1]))) continue;
          let area = 0;   // not mirrored: corners go clockwise on screen
          for (let i = 0; i < 4; i++) { const [x1, y1] = quad[i], [x2, y2] = quad[(i + 1) % 4]; area += x1 * y2 - x2 * y1; }
          if (area > 0) { out.push(quad); okAny = true; }
        }
        if (okAny) break;
      }
    }
    if (!out.length) this.latticeWhy = 'no placement';
    out.unique = wins.filter(w => w.inside.length === most).length <= 2 && most >= Math.ceil(W * H * 0.6);   // (2 = same window, both W x H / H x W can't tie)
    return out;
  }

  // Score a board guess against the tile mask: tile tops should be white, the gaps between
  // tiles (and the ring just outside the board) should not. Robust to a few hidden tiles.
  templateScore(q, tm, W, H) {
    const { mask, sw, sh } = tm, IN = [0.22, 0.5, 0.78];
    const h = homography([[0, 0], [W, 0], [W, H], [0, H]], q.map(p => [p[0] * sw, p[1] * sh]));
    const at = (u, v) => {
      const d = h[6] * u + h[7] * v + 1, x = ((h[0] * u + h[1] * v + h[2]) / d) | 0, y = ((h[3] * u + h[4] * v + h[5]) / d) | 0;
      return (x < 0 || y < 0 || x >= sw || y >= sh) ? -1 : mask[y * sw + x];
    };
    let iS = 0, iN = 0, gS = 0, gN = 0, v;
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) for (const a of IN) for (const b of IN) if ((v = at(c + a, r + b)) >= 0) { iS += v; iN++; }
    for (let k = 0; k <= W; k++) { const x = k === 0 ? -0.1 : k === W ? W + 0.1 : k; for (let r = 0; r < H; r++) for (const b of IN) if ((v = at(x, r + b)) >= 0) { gS += v; gN++; } }
    for (let k = 0; k <= H; k++) { const y = k === 0 ? -0.1 : k === H ? H + 0.1 : k; for (let c = 0; c < W; c++) for (const a of IN) if ((v = at(c + a, y)) >= 0) { gS += v; gN++; } }
    if (iN < 0.6 * W * H * 9) return -1;
    return iS / iN - (gN ? gS / gN : 1);
  }
  refineQuad(quad, tm, W, H) {
    let q = quad.map(p => p.slice()), s = this.templateScore(q, tm, W, H);
    const tryQ = nq => { const s2 = this.templateScore(nq, tm, W, H); if (s2 > s + 1e-6) { q = nq; s = s2; return true; } return false; };
    for (const step of [0.02, 0.01, 0.005, 0.0025]) {
      for (let guard = 0, improved = true; improved && guard < 25; guard++) {
        improved = false;
        const cx = q.reduce((t, p) => t + p[0], 0) / 4, cy = q.reduce((t, p) => t + p[1], 0) / 4;
        for (const d of [step, -step]) {
          improved = tryQ(q.map(p => [p[0] + d, p[1]])) || improved;                      // move
          improved = tryQ(q.map(p => [p[0], p[1] + d])) || improved;
          improved = tryQ(q.map(p => [cx + (p[0] - cx) * (1 + d), cy + (p[1] - cy) * (1 + d)])) || improved;  // zoom
          for (let i = 0; i < 4; i++) for (let j = 0; j < 2; j++) {                        // single corners
            const nq = q.map(p => p.slice()); nq[i][j] += d; improved = tryQ(nq) || improved;
          }
        }
      }
    }
    return { quad: q, score: s };
  }
  // Pick which corner is "a1": same as the previous view, or columns pointing right / rows down.
  // Which corner is the board's top-left (your side is on the left of the screen). While the board sits about
  // upright on screen (within ~25 degrees), that decides it, which also undoes a flip left by a bad fit.
  // When the camera swings further (the intro sweep), keep the orientation closest to the previous corners.
  orientQuad(q, W, H, prev) {
    const shifts = W === H ? [0, 1, 2, 3] : [0, 2];
    const cands = shifts.map(k => {
      const r = [0, 1, 2, 3].map(i => q[(i + k) % 4]);
      const cd = [r[1][0] + r[2][0] - r[0][0] - r[3][0], r[1][1] + r[2][1] - r[0][1] - r[3][1]];   // along a row: should point right
      const rd = [r[3][0] + r[2][0] - r[0][0] - r[1][0], r[3][1] + r[2][1] - r[0][1] - r[1][1]];   // down a column: should point down
      const screen = -(cd[0] / Math.hypot(...cd) + rd[1] / Math.hypot(...rd));                   // -2 = upright
      const near = prev ? r.reduce((t, p, i) => t + Math.hypot(p[0] - prev[i][0], p[1] - prev[i][1]), 0) : 0;
      return { r, screen, near };
    }).sort((a, b) => a.screen - b.screen);
    if (!prev || cands[0].screen < -1.8) return cands[0].r;   // -2 = upright; -1.8 is ~25 degrees off
    return cands.reduce((a, b) => b.near < a.near ? b : a).r;
  }

  // ---------- capture ----------
  async start() {
    this.stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.stream.getVideoTracks()[0].addEventListener('ended', () => { this.stream = null; this.onStatus('Capture stopped.', 'warn'); });
    document.getElementById('feedHint').style.display = 'none';
    const loop = () => { if (this.stream) { this.draw(); requestAnimationFrame(loop); } };
    loop();
  }
  get live() { return !!this.stream && this.video.videoWidth > 0; }

  // Find the game area inside the captured window: drops AirServer's title bar,
  // menu bar and borders (rows/columns without the saturated colours of the game).
  detectCrop() {
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    const sw = 320, sh = Math.max(1, Math.round(vh * sw / vw));
    this.off = this.off || document.createElement('canvas');
    this.off.width = sw; this.off.height = sh;
    const c = this.off.getContext('2d', { willReadFrequently: true });
    c.drawImage(this.video, 0, 0, sw, sh);
    const d = c.getImageData(0, 0, sw, sh).data;
    const colourful = (x, y) => {
      const i = (y * sw + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      return mx > 50 && (mx - mn) > 0.25 * mx;
    };
    const rowOk = y => { let n = 0; for (let x = 0; x < sw; x++) n += colourful(x, y); return n / sw > 0.3; };
    let top = 0; while (top < sh - 3 && !(rowOk(top) && rowOk(top + 1) && rowOk(top + 2))) top++;
    let bot = sh - 1; while (bot > top + 3 && !(rowOk(bot) && rowOk(bot - 1) && rowOk(bot - 2))) bot--;
    const colOk = x => { let n = 0; for (let y = top; y <= bot; y++) n += colourful(x, y); return n / (bot - top + 1) > 0.3; };
    let left = 0; while (left < sw - 3 && !(colOk(left) && colOk(left + 1))) left++;
    let right = sw - 1; while (right > left + 3 && !(colOk(right) && colOk(right - 1))) right--;
    if (top > sh * 0.4 || bot - top < sh * 0.4 || right - left < sw * 0.4) { this.crop = { x: 0, y: 0, w: vw, h: vh }; return; }
    const k = vw / sw, pad = 1;
    this.crop = { x: Math.round((left + pad) * k), y: Math.round((top + pad) * k), w: Math.round((right - left - 2 * pad) * k), h: Math.round((bot - top - 2 * pad) * k) };
  }

  draw() {
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    if (!vw) return;
    const now = Date.now();
    if (!this.crop || this.vidDims !== vw + 'x' + vh || now > (this.nextCrop || 0)) {
      this.vidDims = vw + 'x' + vh; this.detectCrop(); this.nextCrop = now + 3000;
    }
    const cr = this.crop;
    const scale = Math.min(1, 1280 / cr.w);
    const cw = Math.round(cr.w * scale), ch = Math.round(cr.h * scale);
    if (this.feed.width !== cw || this.feed.height !== ch) {
      this.feed.width = cw; this.feed.height = ch; this.updateH();
      // window resized / phone rotated -> find the board again once frames settle
      if (this.lastDims || !this.corners) this.pendingAuto = now + 700;
      this.lastDims = [cw, ch];
    }
    this.fctx.drawImage(this.video, cr.x, cr.y, cr.w, cr.h, 0, 0, cw, ch);
    this.frame = this.fctx.getImageData(0, 0, cw, ch);
    {
      if ((this.pendingAuto && now > this.pendingAuto) || (!this.corners && now - (this.lastAutoTry || 0) > 1500)) {
        this.pendingAuto = 0; this.lastAutoTry = now;
        this.onAuto(this.autoCalibrate());
      } else if (this.track && this.corners && now - (this.lastTrack || 0) > (this.trackPending ? 350 : 700)) {
        // camera tracking: only accept confident full-grid fits, ignore tiny jitter
        this.lastTrack = now;
        this.autoCalibrate({ gridOnly: true, quiet: true });
      }
    }
    this.drawOverlay();
    this.onFrame();
  }

  // true while tracking has seen the board move but not confirmed it yet (don't read pieces then)
  unstable() { return !!(this.trackPending && Date.now() - this.trackPending.t < 4000); }

  drawOverlay() {
    const c = this.fctx;
    c.lineWidth = 2;
    if (this.Hm) {
      const { W, H } = this.getSize();
      c.strokeStyle = 'rgba(255,230,80,.9)';
      for (let i = 0; i <= W; i++) this.line(c, [i, 0], [i, H]);
      for (let j = 0; j <= H; j++) this.line(c, [0, j], [W, j]);
    }
  }
  line(c, a, b) {
    const p = this.map(a[0], a[1]), q = this.map(b[0], b[1]);
    c.beginPath(); c.moveTo(p[0], p[1]); c.lineTo(q[0], q[1]); c.stroke();
  }

  // ---------- calibration ----------
  cornerKey() { const { W, H } = this.getSize(); return 'puka.corners.' + W + 'x' + H; }
  saveCorners() { localStorage.setItem(this.cornerKey(), JSON.stringify(this.corners)); }
  loadCorners() {
    try { this.corners = JSON.parse(localStorage.getItem(this.cornerKey()) || 'null'); } catch { this.corners = null; }
    this.updateH();
  }
  updateH() {
    if (!this.corners) { this.Hm = null; return; }
    const { W, H } = this.getSize(), w = this.feed.width, h = this.feed.height;
    const src = [[0, 0], [W, 0], [W, H], [0, H]];
    const dst = this.corners.map(([x, y]) => [x * w, y * h]);
    this.Hm = homography(src, dst);
  }
  map(u, v) {
    const m = this.Hm, d = m[6] * u + m[7] * v + 1;
    return [(m[0] * u + m[1] * v + m[2]) / d, (m[3] * u + m[4] * v + m[5]) / d];
  }
  px(u, v) { const [x, y] = this.map(u, v); return this.pxXY(x, y); }
  pxXY(x, y) {
    const f = this.frame;
    x = Math.max(0, Math.min(f.width - 1, x | 0)); y = Math.max(0, Math.min(f.height - 1, y | 0));
    const i = (y * f.width + x) * 4;
    return [f.data[i], f.data[i + 1], f.data[i + 2]];
  }

  // ---------- reading pieces from the tile markings (no training needed) ----------
  // Every occupied tile carries marks in its owner's colour (blue = you, orange = them) at the
  // directions the piece can move: a bar in the middle of an edge = straight, an L in a corner = diagonal.
  // Returns the 8 observations in order: dirs [dx,dy] of MARK_DIRS, each 'B', 'O', 'W' (white, no mark) or '?' (hidden).
  tileClassMap(c, r, N, pad) {
    const M = Math.round(N * (1 + 2 * pad)), cls = new Uint8Array(M * M);
    for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) {
      const [R, G, B] = this.px(c - pad + (i + 0.5) / N, r - pad + (j + 0.5) / N);
      cls[j * M + i] = markClass(R, G, B);
    }
    return cls;
  }
  // Observations at the 8 marking spots of one tile, given its tile-top box in the class map.
  tileMarks(cls, M, box) {
    const [x0, y0, x1, y1] = box, w = x1 - x0, h = y1 - y0;
    const region = (ax, bx, ay, by) => {        // fractions inside [ax,bx]x[ay,by] given as 0..1 of the tile top
      let n = 0, nb = 0, no = 0, nw = 0;
      for (let j = Math.round(y0 + ay * h); j < Math.round(y0 + by * h); j++) for (let i = Math.round(x0 + ax * w); i < Math.round(x0 + bx * w); i++) {
        if (i < 0 || j < 0 || i >= M || j >= M) continue;
        const k = cls[j * M + i]; n++;
        if (k === 1) nw++; else if (k === 2) nb++; else if (k === 3) no++;
      }
      if (!n) return '?';
      if (no / n > 0.2) return 'O';
      if (nb / n > 0.25) return 'B';
      return nw / n > 0.45 ? 'W' : '?';
    };
    // bands start a little inside the tile edge so a slightly-off box doesn't pick up the water
    const e = 0.04, T = 0.2, C = 0.26, lo = 0.36, hi = 0.64;
    return MARK_DIRS.map(([dx, dy]) => {
      const ax = dx < 0 ? e : dx > 0 ? 1 - (dy ? C : T) : lo, bx = dx < 0 ? (dy ? C : T) : dx > 0 ? 1 - e : hi;
      const ay = dy < 0 ? e : dy > 0 ? 1 - (dx ? C : T) : lo, by = dy < 0 ? (dx ? C : T) : dy > 0 ? 1 - e : hi;
      return region(ax, bx, ay, by);
    });
  }
  // cost of each possible piece on each tile given its marks (lower = fits better)
  markRead() {
    if (!this.frame || !this.Hm) return null;
    const { W, H } = this.getSize(), N = 36, pad = 0.18, M = Math.round(N * (1 + 2 * pad));
    const maps = [];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) maps.push(this.tileClassMap(c, r, N, pad));
    // 1) the tile top's place inside a cell is the same for every tile: average the white over the board
    //    (empty tiles dominate; characters only hide parts) and take its extent
    const colF = new Float32Array(M), rowF = new Float32Array(M);
    for (const cls of maps) for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) if (cls[j * M + i] === 1) { colF[i]++; rowF[j]++; }
    const extent = f => {
      const mx = Math.max(...f), th = 0.45 * mx;
      let best = [0, 0];
      for (let a = 0; a < M; a++) { if (f[a] < th) continue; let b = a; while (b < M && f[b] >= th) b++; if (b - a > best[1] - best[0]) best = [a, b]; a = b; }
      return best;
    };
    let [gx0, gx1] = extent(colF), [gy0, gy1] = extent(rowF);
    if (gx1 - gx0 < 0.5 * N) { gx0 = Math.round(pad * N + 0.08 * N); gx1 = Math.round(pad * N + 0.92 * N); }
    if (gy1 - gy0 < 0.4 * N) { gy0 = Math.round(pad * N + 0.05 * N); gy1 = Math.round(pad * N + 0.8 * N); }
    // 2) per tile, nudge that box (the grid can be a little off locally) to hold the most tile-top pixels
    //    and the least just outside it
    const cells = [], cost = [], marks = [];
    const S = Math.round(0.1 * N);
    maps.forEach((cls, t) => {
      const inBox = (x0, y0, x1, y1) => { let n = 0; for (let j = Math.max(0, y0); j < Math.min(M, y1); j++) for (let i = Math.max(0, x0); i < Math.min(M, x1); i++) if (cls[j * M + i] === 1 || cls[j * M + i] === 3) n++; return n; };
      let bestB = [gx0, gy0, gx1, gy1], bestS = -1e9;
      for (let dy = -S; dy <= S; dy++) for (let dx = -S; dx <= S; dx++) {
        const x0 = gx0 + dx, x1 = gx1 + dx, y0 = gy0 + dy, y1 = gy1 + dy;
        const inside = inBox(x0, y0, x1, y1), ring = inBox(x0 - 3, y0 - 3, x1 + 3, y1 + 3) - inside;
        const sc = inside - 2 * ring - 0.3 * (Math.abs(dx) + Math.abs(dy));
        if (sc > bestS) { bestS = sc; bestB = [x0, y0, x1, y1]; }
      }
      if (this.dbgMarks) this.dbgMarks.push({ M, cls: Array.from(cls), box: bestB });
      const obs = this.tileMarks(cls, M, bestB); marks.push(obs.join(''));
      const m = {};
      for (const label of PIECE_LABELS) m[label] = markCost(obs, label);
      cost.push(m);
      cells.push(+Object.entries(m).sort((a, b) => a[1] - b[1])[0][0]);
    });
    // hats: a crown / pink / green hat whose feet land on a tile makes that piece type much more likely there
    const hats = this.hatEvidence(), HAT = this.hatW || 5;
    for (const h of hats) {
      const i = h.r * W + h.c, m = cost[i];
      for (const k in m) {
        const t = Math.abs(+k);
        if (h.type === 4 ? (t === 4 || t === 5) : t === h.type) m[k] -= HAT; else if (+k === 0) m[k] += HAT;
      }
      cells[i] = +Object.entries(m).sort((a, b) => a[1] - b[1])[0][0];
    }
    const lo = Math.min(...cost.flatMap(m => Object.values(m)));
    if (lo < 0) for (const m of cost) for (const k in m) m[k] -= lo;   // keep costs >= 0
    this.lastHats = hats;
    this.lastRead = { cells, cost, marks, conf: cells.map(() => 1) };
    return this.lastRead;
  }

  // Hats: crown = leader, pink = dolphin, green = turtle. Find hat blobs on screen, drop each one to
  // the character's feet (how far below depends on the camera tilt) and return the board tile it stands on.
  hatEvidence() {
    const f = this.frame; if (!f || !this.Hm) return [];
    const { W, H } = this.getSize();
    const step = 2, sw = Math.floor(f.width / step), sh = Math.floor(f.height / step);
    const cls = new Uint8Array(sw * sh);        // 1 crown red, 2 pink, 3 green
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const i = ((y * step) * f.width + x * step) * 4, r = f.data[i], g = f.data[i + 1], b = f.data[i + 2];
      if (r > 150 && g < 60 && b < 80 && r - g > 110) cls[y * sw + x] = 1;
      else if (r > 200 && g < 140 && b > 150 && r - g > 90) cls[y * sw + x] = 2;
      else if (g > 150 && r < 150 && b < 120 && g - r > 50 && g - b > 60) cls[y * sw + x] = 3;
    }
    // tile size on screen near the board centre, and the camera tilt from the tile's on-screen shape
    const c0 = this.map(W / 2 - 0.5, H / 2 - 0.5), cx1 = this.map(W / 2 + 0.5, H / 2 - 0.5), cy1 = this.map(W / 2 - 0.5, H / 2 + 0.5);
    const tw = Math.hypot(cx1[0] - c0[0], cx1[1] - c0[1]), th = Math.abs(cy1[1] - c0[1]);
    const cosT = Math.sqrt(Math.max(0.05, 1 - Math.min(1, th / tw) ** 2));
    const drop = (this.hatDrop || 0.9) * tw * cosT;               // hat -> feet distance on screen (tuned on labelled frames)
    const minA = (0.1 * tw / step) ** 2;
    const Hinv = homography(this.corners.map(([x, y]) => [x * f.width, y * f.height]), [[0, 0], [W, 0], [W, H], [0, H]]);
    const lab = new Int32Array(sw * sh), out = [], stack = [];
    for (let s0 = 0; s0 < cls.length; s0++) {
      if (!cls[s0] || lab[s0]) continue;
      const k = cls[s0]; let area = 0, sx = 0, sy = 0, bx0 = sw, bx1 = 0, by0 = sh, by1 = 0;
      lab[s0] = 1; stack.push(s0);
      while (stack.length) {
        const q = stack.pop(), x = q % sw, y = (q / sw) | 0; area++; sx += x; sy += y;
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
        for (const nq of [q - 1, q + 1, q - sw, q + sw]) {
          if (nq < 0 || nq >= cls.length || lab[nq] || cls[nq] !== k) continue;
          if ((nq === q - 1 && x === 0) || (nq === q + 1 && x === sw - 1)) continue;
          lab[nq] = 1; stack.push(nq);
        }
      }
      if (area < minA) continue;
      if (k === 1) {      // a crown is red velvet with a gold band; red hair has no gold
        const mx = Math.ceil(0.3 * (bx1 - bx0 + 1)), my = Math.ceil(0.3 * (by1 - by0 + 1));
        let gold = 0;
        for (let y = Math.max(0, by0 - my); y <= Math.min(sh - 1, by1 + my); y++) for (let x = Math.max(0, bx0 - mx); x <= Math.min(sw - 1, bx1 + mx); x++) {
          const i = ((y * step) * f.width + x * step) * 4, r = f.data[i], g = f.data[i + 1], b = f.data[i + 2];
          if (r > 200 && g > 150 && b < 100 && r - b > 120 && r - g < 80) gold++;
        }
        if (gold < (this.goldMin ?? 0.02) * area) continue;
      }
      const hx = sx / area * step, hy = sy / area * step + drop;
      const d = Hinv[6] * hx + Hinv[7] * hy + 1, u = (Hinv[0] * hx + Hinv[1] * hy + Hinv[2]) / d, v = (Hinv[3] * hx + Hinv[4] * hy + Hinv[5]) / d;
      if (u < -0.2 || v < -0.2 || u > W + 0.2 || v > H + 0.2) continue;   // recruit icons, legend panel, ...
      out.push({ type: k === 1 ? 1 : k === 2 ? 3 : 4, u, v, c: Math.max(0, Math.min(W - 1, Math.floor(u))), r: Math.max(0, Math.min(H - 1, Math.floor(v))), area });
    }
    return out;
  }

  // Recruits (captured pieces) are shown as character icons along the bottom: yours from the left,
  // the opponent's from the right. A slot holds an icon if a face is visible; the hat colour says which.
  readHands() {
    const f = this.frame; if (!f) return null;
    const W = f.width, H = f.height, out = [{ 2: 0, 3: 0, 4: 0 }, { 2: 0, 3: 0, 4: 0 }];
    // on bigger boards the bottom tiles reach down into the icon strip: their white tops are not faces
    let onBoard = () => false;     // (x, y, below): inside the board, plus `below` tiles under its front edge (tile sides)
    if (this.Hm && this.corners) {
      const sz = this.getSize(), Hi = homography(this.corners.map(([x, y]) => [x * W, y * H]), [[0, 0], [sz.W, 0], [sz.W, sz.H], [0, sz.H]]);
      onBoard = (x, y, below = 0.3) => { const d = Hi[6] * x + Hi[7] * y + 1, u = (Hi[0] * x + Hi[1] * y + Hi[2]) / d, v = (Hi[3] * x + Hi[4] * y + Hi[5]) / d; return u > -0.05 && u < sz.W + 0.05 && v > -0.05 && v < sz.H + below; };
    }
    for (const [hi, x0, dx] of [[0, 0.197, 0.065], [1, 0.83, -0.065]]) {
      let gaps = 0;
      for (let k = 0; k < 6 && gaps < 2; k++) {
        const x = x0 + dx * k, xa = Math.round((x - 0.025) * W), xb = Math.round((x + 0.025) * W);
        let n = 0, face = 0, pink = 0, green = 0, tri = 0, nt = 0;
        for (let y = Math.round(0.79 * H); y < Math.round(0.995 * H); y++) for (let xx = xa; xx < xb; xx++) {
          const i = (y * W + xx) * 4, r = f.data[i], g = f.data[i + 1], b = f.data[i + 2], mn = Math.min(r, g, b);
          if (y < 0.86 * H) { nt++; if (r > 215 && g > 175 && b < 130 && r - b > 100) tri++; continue; }   // yellow ▲ above your icons
          n++;
          if (y > 0.88 * H && !onBoard(xx, y) && (mn > 185 || (r > 210 && g > 150 && b > 130 && r > b + 20))) face++;
          if (r > 165 && g < 150 && b > 130 && r - g > 60) pink++; else if (g > 160 && r < 170 && b < 130 && g - r > 40) green++;
        }
        const fp = face / n, pp = pink / n, gp = green / n, tp = tri / Math.max(1, nt);
        if (this.dbgHands) this.dbgHands.push([hi, k, +fp.toFixed(3), +pp.toFixed(3), +gp.toFixed(3), +tp.toFixed(3)]);
        if (fp < 0.11 && pp < 0.06 && gp < 0.06 && (tp < 0.01 || tp > 0.04)) { gaps++; continue; }   // a big yellow patch is a hammer, not the ▲
        gaps = 0;
        out[hi][pp > 0.06 ? 3 : gp > 0.06 ? 4 : 2]++;
      }
    }
    return out;
  }
  // Best whole position for a marks read, keeping to the piece set: one leader each, and 2 whales,
  // 2 dolphins, 2 turtles (gold or not) shared between the board and the recruits.
  decodePosition(read, hands) {
    const { W, H } = this.getSize(), n = W * H;
    // the recruits seen on screen say how many of each piece should be on the board; trust that strongly
    // but not blindly (an icon can be missed): each piece off from it costs HAND_COST
    const inHand = t => (hands ? Math.min(2, hands[0][t] + hands[1][t]) : 0), HAND_COST = 3;
    const need = [1, 1, 2, 2, 2];
    // state = [blue leader, orange leader, whales, dolphins, turtles] used so far
    const enc = st => st.join(','), counts = (st, label) => {
      const t = Math.abs(label), q = st.slice();
      if (!label) return q;
      if (t === 1) q[label > 0 ? 0 : 1]++; else if (t === 2) q[2]++; else if (t === 3) q[3]++; else q[4]++;
      return q;
    };
    let layer = new Map([[enc([0, 0, 0, 0, 0]), { cost: 0, st: [0, 0, 0, 0, 0], cells: [] }]]);
    for (let i = 0; i < n; i++) {
      const next = new Map();
      for (const v of layer.values()) for (const label of PIECE_LABELS) {
        const st = counts(v.st, label);
        if (st.some((x, k) => x > need[k])) continue;
        const cost = v.cost + read.cost[i][label], key = enc(st), cur = next.get(key);
        if (!cur || cost < cur.cost) next.set(key, { cost, st, cells: v.cells.concat(label) });
      }
      layer = next;
    }
    let end = null;
    for (const v of layer.values()) {
      if (v.st[0] !== 1 || v.st[1] !== 1) continue;
      const pen = [2, 3, 4].reduce((t, ty, k) => t + HAND_COST * Math.abs((2 - v.st[2 + k]) - inHand(ty)), 0);
      if (!end || v.cost + pen < end.total) end = { ...v, total: v.cost + pen };
    }
    if (!end) return null;
    // recruits = whatever isn't on the board; give them to the side whose icons were seen (yours first)
    const hd = [{ 2: 0, 3: 0, 4: 0 }, { 2: 0, 3: 0, 4: 0 }];
    [2, 3, 4].forEach((ty, k) => {
      const left = 2 - end.st[2 + k], o = hands ? Math.min(left, hands[1][ty]) : 0;
      hd[1][ty] = o; hd[0][ty] = left - o;
    });
    return { cells: end.cells, cost: end.cost, hands: hd };
  }

  // ---------- features ----------
  // Region per tile, in screen space so it works for any camera angle: the tile's on-screen box
  // plus ~0.8 of its height above it (characters stand up out of the tile, towards the top of the screen).
  feature(col, row) {
    const NU = 8, NV = 12;
    const q = [this.map(col, row), this.map(col + 1, row), this.map(col + 1, row + 1), this.map(col, row + 1)];
    const bx0 = Math.min(...q.map(p => p[0])), bx1 = Math.max(...q.map(p => p[0]));
    const by0 = Math.min(...q.map(p => p[1])), by1 = Math.max(...q.map(p => p[1]));
    const tw = bx1 - bx0, th = by1 - by0;
    const x0 = bx0 + 0.12 * tw, x1 = bx1 - 0.12 * tw, y0 = by0 - 0.8 * th, y1 = by1 - 0.08 * th;
    const thumb = new Float32Array(4 * 4 * 3), hue = new Float32Array(14);
    for (let j = 0; j < NV; j++) for (let i = 0; i < NU; i++) {
      const [r, g, b] = this.pxXY(x0 + (x1 - x0) * (i + 0.5) / NU, y0 + (y1 - y0) * (j + 0.5) / NV);
      const ti = ((j / 3 | 0) * 4 + (i / 2 | 0)) * 3;
      thumb[ti] += r; thumb[ti + 1] += g; thumb[ti + 2] += b;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), s = mx ? (mx - mn) / mx : 0;
      if (s > 0.35 && mx > 60) {
        let hh;
        if (mx === r) hh = ((g - b) / (mx - mn) + 6) % 6; else if (mx === g) hh = (b - r) / (mx - mn) + 2; else hh = (r - g) / (mx - mn) + 4;
        hue[Math.min(11, (hh * 2) | 0)] += 1;
      } else if (mx > 200) hue[12] += 1; else if (mx < 60) hue[13] += 1;
    }
    // colour classes (rotation-invariant): hat colours above, side markings on the tile top
    const hatC = new Float32Array(NCLS), tileC = new Float32Array(NCLS);
    for (let j = 0; j < 14; j++) for (let i = 0; i < 10; i++) {
      const [r, g, b] = this.pxXY(x0 + (x1 - x0) * (i + 0.5) / 10, y0 + (by0 + 0.45 * th - y0) * (j + 0.5) / 14);
      hatC[colorClass(r, g, b)]++;
    }
    for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
      const [r, g, b] = this.px(col + 0.12 + 0.76 * (i + 0.5) / 8, row + 0.12 + 0.76 * (j + 0.5) / 8);
      tileC[colorClass(r, g, b)]++;
    }
    const fw = (typeof window !== 'undefined' && window.PUKA_FW) || FEAT_W, f = [];
    for (let k = 0; k < thumb.length; k++) f.push(fw[0] * thumb[k] / (6 * 255));
    for (let k = 0; k < hue.length; k++) f.push(fw[1] * hue[k] / (NU * NV));
    for (let k = 1; k < NCLS; k++) f.push(fw[2] * hatC[k] / 140);
    for (let k = 1; k < NCLS; k++) f.push(fw[3] * tileC[k] / 64);
    return f;
  }

  // ---------- training ----------
  loadSamples() { try { return JSON.parse(localStorage.getItem('puka.samples.v3') || '[]'); } catch { return []; } }
  saveSamples() {
    try { localStorage.setItem('puka.samples.v3', JSON.stringify(this.samples)); }
    catch { this.samples = this.samples.slice(-800); localStorage.setItem('puka.samples.v3', JSON.stringify(this.samples)); }
  }
  clearSamples() { this.samples = []; this.saveSamples(); }
  teach(cells) {
    if (!this.frame || !this.Hm) throw new Error('Need live feed + calibration');
    const { W, H } = this.getSize();
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      this.samples.push({ label: cells[r * W + c], f: this.feature(c, r).map(x => +x.toFixed(4)) });
    }
    // keep at most 40 per label (newest)
    const byLabel = {};
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const l = this.samples[i].label; byLabel[l] = (byLabel[l] || 0) + 1;
      if (byLabel[l] > 40) this.samples.splice(i, 1);
    }
    this.saveSamples();
  }
  trainSummary() {
    const n = {};
    for (const s of this.samples) n[s.label] = (n[s.label] || 0) + 1;
    return n;
  }

  read() {
    if (!this.frame || !this.Hm || this.samples.length < 4) return null;
    const { W, H } = this.getSize();
    const cells = new Array(W * H).fill(0), conf = new Array(W * H).fill(1), dist = [];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const f = this.feature(c, r);
      const best = {};
      for (const s of this.samples) {
        if (s.f.length !== f.length) continue;
        let d = 0;
        for (let k = 0; k < f.length; k++) { const x = f[k] - s.f[k]; d += x * x; }
        if (best[s.label] === undefined || d < best[s.label]) best[s.label] = d;
      }
      const ranked = Object.entries(best).sort((a, b) => a[1] - b[1]);
      if (!ranked.length) return null;
      cells[r * W + c] = +ranked[0][0];
      conf[r * W + c] = ranked.length > 1 ? 1 - ranked[0][1] / (ranked[1][1] + 1e-9) : 1;
      dist.push(best);
    }
    this.lastRead = { cells, conf, dist };
    this.drawRectified(cells);
    return this.lastRead;
  }

  // How well a whole board explains the last read (lower = better). Used to pick which legal
  // move happened, so a couple of misread tiles don't matter.
  scoreBoard(cells, read) {
    read = read || this.lastRead;
    if (!read) return Infinity;
    let total = 0;
    if (read.cost) { for (let i = 0; i < cells.length; i++) total += read.cost[i][cells[i]]; return total; }
    for (let i = 0; i < cells.length; i++) {
      const d = read.dist[i], vals = Object.values(d);
      const worst = Math.max(...vals);
      const want = d[cells[i]];
      total += Math.sqrt(want === undefined ? worst * 1.5 : want);
    }
    return total;
  }

  drawRectified(cells) {
    const { W, H } = this.getSize(), S = 36, top = 0.75;
    const w = W * S, h = Math.round((H + top) * S);
    if (this.rect.width !== w || this.rect.height !== h) { this.rect.width = w; this.rect.height = h; }
    const img = this.rctx.createImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const [r, g, b] = this.px(x / S, y / S - top);
      const i = (y * w + x) * 4; img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = 255;
    }
    this.rctx.putImageData(img, 0, 0);
    this.rctx.strokeStyle = 'rgba(255,230,80,.7)';
    for (let i = 0; i <= W; i++) { this.rctx.beginPath(); this.rctx.moveTo(i * S, top * S); this.rctx.lineTo(i * S, h); this.rctx.stroke(); }
    for (let j = 0; j <= H; j++) { this.rctx.beginPath(); this.rctx.moveTo(0, (j + top) * S); this.rctx.lineTo(w, (j + top) * S); this.rctx.stroke(); }
  }
}

// Colour classes used by the reader: 0 other, 1 white tile, 2 cyan highlight, 3 orange (opponent marks),
// 4 marking blue, 5 crown red, 6 gold, 7 navy (whale), 8 magenta (dolphin), 9 green (turtle)
// tile-top whiteness minus gap whiteness needed to accept a board fit: strict when finding the board
// from nothing, looser when following a board we already know (characters hide more tiles than you'd think)
const TEMPLATE_MIN = 0.45, TEMPLATE_MIN_TRACK = 0.42, RANK_MIN = 0.83, RANK_MIN_MOVE = 0.8;   // rank = fit + 0.4 x share of tile blobs centred in a cell
// marking spots on a tile, as board directions [dx (towards higher column), dy (towards higher row)]
const MARK_DIRS = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
const PIECE_DIRS = { 1: [[1, 0], [1, 1], [1, -1], [0, 1], [0, -1], [-1, 0], [-1, 1], [-1, -1]], 2: [[1, 1], [1, -1], [-1, 1], [-1, -1]],
  3: [[1, 0], [-1, 0], [0, 1], [0, -1]], 4: [[1, 0]], 5: [[1, 0], [1, 1], [1, -1], [0, 1], [0, -1], [-1, 0]] };
const PIECE_LABELS = [0, 1, 2, 3, 4, 5, -1, -2, -3, -4, -5];
function markClass(r, g, b) {      // 0 other, 1 white tile top, 2 blue mark, 3 orange mark
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mn > 165 && mx - mn < 0.24 * mx) return 1;
  if (r > 190 && g > 60 && g < 145 && b < 75 && r - b > 130) return 3;   // mark orange (hammers are yellower: g > 145 or b > 75)
  if (b > 212 && g > 115 && g < 195 && r < 45 && b - r > 170) return 2;   // bright mark blue; the sea is close but redder (r ~ 60)
  return 0;
}
function markCost(obs, label) {
  const side = label > 0 ? 1 : -1, want = side > 0 ? 'B' : 'O', other = side > 0 ? 'O' : 'B';
  const on = new Set(label ? PIECE_DIRS[Math.abs(label)].map(([dx, dy]) => (dx * side) + ',' + dy) : []);
  let cost = 0;
  MARK_DIRS.forEach(([dx, dy], k) => {
    const o = obs[k], expect = on.has(dx + ',' + dy);
    if (!label) { if (o === 'B' || o === 'O') cost += 2; return; }
    if (expect) cost += o === want ? 0 : o === 'W' ? 1.5 : o === other ? 2.5 : 0.35;
    else cost += o === want ? 1.8 : o === other ? 2.5 : 0;
  });
  return cost;
}
const FEAT_W = [1, 2.5, 0, 0];   // weights: thumbnail, hue histogram, hat colours, tile colours
const NCLS = 10;
function colorClass(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mn > 165 && mx - mn < 0.24 * mx) return 1;
  if (b > 225 && g > 195 && r < 150) return 2;
  if (r > 190 && g > 70 && g < 175 && b < 90 && r - b > 120) return 3;
  if (b > 170 && r < 90 && g > 70 && g < 160 && b - g > 50) return 4;
  if (r > 150 && g < 70 && b < 80) return 5;
  if (r > 200 && g > 160 && b < 90) return 6;
  if (b > 120 && g < 100 && r < 70 && b - g > 50) return 7;
  if (r > 180 && g < 140 && b > 120 && r - g > 80) return 8;
  if (g > 140 && r < 140 && b < 120 && g - r > 40 && g - b > 50) return 9;
  return 0;
}

// Least-squares homography for n >= 4 correspondences (normal equations).
function homographyLS(src, dst, wts) {
  const M = Array.from({ length: 8 }, () => new Array(8).fill(0)), v = new Array(8).fill(0);
  for (let i = 0; i < src.length; i++) {
    const [x, y] = src[i], [u, w] = dst[i];
    for (const [row, rhs] of [[[x, y, 1, 0, 0, 0, -u * x, -u * y], u], [[0, 0, 0, x, y, 1, -w * x, -w * y], w]]) {
      const wt = wts ? wts[i] : 1;
      for (let a = 0; a < 8; a++) { v[a] += wt * row[a] * rhs; for (let b = 0; b < 8; b++) M[a][b] += wt * row[a] * row[b]; }
    }
  }
  return solve8(M, v);
}
function affineLS(src, dst) {
  // least-squares affine map src->dst, returned as a homography array (h6 = h7 = 0)
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bx = [0, 0, 0], by = [0, 0, 0];
  for (let i = 0; i < src.length; i++) {
    const r = [src[i][0], src[i][1], 1];
    for (let a = 0; a < 3; a++) { for (let b = 0; b < 3; b++) M[a][b] += r[a] * r[b]; bx[a] += r[a] * dst[i][0]; by[a] += r[a] * dst[i][1]; }
  }
  const det3 = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det3(M); if (Math.abs(D) < 1e-9) return null;
  const solve = b => [0, 1, 2].map(k => det3(M.map((row, i) => row.map((x, j) => j === k ? b[i] : x))) / D);
  const [a, b, c] = solve(bx), [d, e, f] = solve(by);
  return [a, b, c, d, e, f, 0, 0];
}
function solve8(A, bv) {
  const n = 8;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [bv[i], bv[p]] = [bv[p], bv[i]];
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = A[r][i] / A[i][i];
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      bv[r] -= f * bv[i];
    }
  }
  return bv.map((x, i) => x / A[i][i]);
}

// Solve the 3x3 homography (h33 = 1) mapping 4 src points to 4 dst points.
function homography(src, dst) {
  const A = [], bv = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); bv.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); bv.push(v);
  }
  // Gaussian elimination
  const n = 8;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [bv[i], bv[p]] = [bv[p], bv[i]];
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = A[r][i] / A[i][i];
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      bv[r] -= f * bv[i];
    }
  }
  return bv.map((v, i) => v / A[i][i]);
}
