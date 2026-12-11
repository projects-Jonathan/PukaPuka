// Puka Puka Fight engine: rules + alpha-beta search.
// Wrapped in one function so it can run both on the page and as a Blob Web Worker
// (Blob workers work even when the page is opened from file://).
//
// Coordinates: sq = row * W + col, col 0 = left, row 0 = top.
// Side A (+1) = You (blue), starts on the left, moves RIGHT, tries on the rightmost column.
// Side B (-1) = Opponent (orange), starts on the right, moves LEFT, tries on column 0.
// Piece codes: 1 Leader, 2 Whale (diagonal), 3 Dolphin (orthogonal), 4 Turtle, 5 Gold turtle.
// Cell value = code * side.  Move = (from << 8) | to ; a drop has from = 100 + type.

function PukaEngineSource(isWorker) {
  'use strict';
  const L = 1, WH = 2, DO = 3, TU = 4, GO = 5;
  const LETTER = ['', 'L', 'W', 'D', 'T', 'G'];
  const WIN = 30000, INF = 32000, MATE_TH = WIN - 1000;
  const VAL = [0, 0, 300, 330, 100, 420];
  const HANDVAL = [0, 0, 340, 370, 130, 0];
  const DIRS = {
    1: [[1, 0], [1, 1], [1, -1], [0, 1], [0, -1], [-1, 0], [-1, 1], [-1, -1]],
    2: [[1, 1], [1, -1], [-1, 1], [-1, -1]],
    3: [[1, 0], [-1, 0], [0, 1], [0, -1]],
    4: [[1, 0]],
    5: [[1, 0], [1, 1], [1, -1], [0, 1], [0, -1], [-1, 0]],
  };
  const ABORT = { abort: true };
  const TT_BITS = 20, TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1;
  const EXACT = 1, LOWER = 2, UPPER = 3;

  let seed = 0x2545F491;
  function rnd() { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed | 0; }

  class Board {
    constructor(W, H) {
      this.W = W; this.H = H; this.N = W * H;
      this.cells = new Int8Array(this.N);
      this.hand = [new Int8Array(6), new Int8Array(6)];
      this.stm = 1;
      this.leaderSq = [-1, -1];
      this.tbl = [[], []];
      this.rev = [[], []];
      for (let s = 0; s < 2; s++) {
        const sign = s === 0 ? 1 : -1;
        for (let t = 1; t <= 5; t++) {
          const fwd = [], back = [];
          for (let sq = 0; sq < this.N; sq++) back.push([]);
          for (let sq = 0; sq < this.N; sq++) {
            const x = sq % W, y = (sq / W) | 0, list = [];
            for (const [dx, dy] of DIRS[t]) {
              const nx = x + dx * sign, ny = y + dy;
              if (nx >= 0 && nx < W && ny >= 0 && ny < H) list.push(ny * W + nx);
            }
            fwd.push(list);
            for (const to of list) back[to].push(sq);
          }
          this.tbl[s][t] = fwd; this.rev[s][t] = back;
        }
      }
      this.zp = new Int32Array(this.N * 11 * 2);
      for (let i = 0; i < this.zp.length; i++) this.zp[i] = rnd();
      this.zh = new Int32Array(2 * 6 * 16 * 2);
      for (let i = 0; i < this.zh.length; i++) this.zh[i] = rnd();
      this.zs = [rnd(), rnd()];
      this.hlo = 0; this.hhi = 0;
      this.hist = []; // hashes of earlier positions (pairs pushed flat: lo, hi)
      this.undo = [];
      this.ttLo = new Int32Array(TT_SIZE); this.ttHi = new Int32Array(TT_SIZE);
      this.ttMove = new Int32Array(TT_SIZE); this.ttScore = new Int16Array(TT_SIZE);
      this.ttDepth = new Int8Array(TT_SIZE); this.ttFlag = new Int8Array(TT_SIZE);
      this.histTbl = new Int32Array(256 * 32);
      this.nodes = 0; this.deadline = Infinity;
    }

    tryCol(si) { return si === 0 ? this.W - 1 : 0; }

    load(pos) {
      this.cells.set(pos.cells);
      this.hand[0].fill(0); this.hand[1].fill(0);
      for (const t of [2, 3, 4]) { this.hand[0][t] = pos.hands[0][t] || 0; this.hand[1][t] = pos.hands[1][t] || 0; }
      this.stm = pos.stm;
      this.leaderSq = [-1, -1];
      for (let sq = 0; sq < this.N; sq++) {
        const p = this.cells[sq];
        if (p === L) this.leaderSq[0] = sq; else if (p === -L) this.leaderSq[1] = sq;
      }
      this.computeHash();
      this.undo.length = 0;
    }

    toPos() {
      const hands = [{}, {}];
      for (const t of [2, 3, 4]) { hands[0][t] = this.hand[0][t]; hands[1][t] = this.hand[1][t]; }
      return { W: this.W, H: this.H, cells: Array.from(this.cells), hands, stm: this.stm };
    }

    computeHash() {
      let lo = 0, hi = 0;
      for (let sq = 0; sq < this.N; sq++) {
        const p = this.cells[sq];
        if (p) { const i = (sq * 11 + p + 5) * 2; lo ^= this.zp[i]; hi ^= this.zp[i + 1]; }
      }
      for (let s = 0; s < 2; s++) for (let t = 2; t <= 4; t++) {
        const i = ((s * 6 + t) * 16 + this.hand[s][t]) * 2; lo ^= this.zh[i]; hi ^= this.zh[i + 1];
      }
      if (this.stm === -1) { lo ^= this.zs[0]; hi ^= this.zs[1]; }
      this.hlo = lo; this.hhi = hi;
    }
    xp(sq, p) { const i = (sq * 11 + p + 5) * 2; this.hlo ^= this.zp[i]; this.hhi ^= this.zp[i + 1]; }
    xh(s, t) { const i = ((s * 6 + t) * 16 + this.hand[s][t]) * 2; this.hlo ^= this.zh[i]; this.hhi ^= this.zh[i + 1]; }

    // Is square sq attacked by side index si?
    attacked(sq, si) {
      if (sq < 0) return false;
      const sign = si === 0 ? 1 : -1, cells = this.cells, rev = this.rev[si];
      for (let t = 1; t <= 5; t++) {
        const froms = rev[t][sq], want = t * sign;
        for (let k = 0; k < froms.length; k++) if (cells[froms[k]] === want) return true;
      }
      return false;
    }

    genMoves(capturesOnly) {
      const out = [], si = this.stm === 1 ? 0 : 1, sign = this.stm, cells = this.cells, tbl = this.tbl[si];
      for (let sq = 0; sq < this.N; sq++) {
        const p = cells[sq] * sign;
        if (p <= 0) continue;
        const tos = tbl[p][sq];
        for (let k = 0; k < tos.length; k++) {
          const to = tos[k], q = cells[to] * sign;
          if (q > 0) continue;
          if (capturesOnly && q === 0) continue;
          out.push((sq << 8) | to);
        }
      }
      if (!capturesOnly) {
        const h = this.hand[si];
        for (let t = 2; t <= 4; t++) {
          if (!h[t]) continue;
          for (let sq = 0; sq < this.N; sq++) if (cells[sq] === 0) out.push(((100 + t) << 8) | sq);
        }
      }
      return out;
    }

    make(m) {
      const from = m >> 8, to = m & 255, si = this.stm === 1 ? 0 : 1, sign = this.stm;
      this.hist.push(this.hlo, this.hhi);
      const rec = { m, captured: this.cells[to], moved: 0, lo: this.hlo, hi: this.hhi, oldL: this.leaderSq.slice() };
      if (from >= 100) {
        const t = from - 100;
        this.xh(si, t); this.hand[si][t]--; this.xh(si, t);
        this.cells[to] = t * sign; this.xp(to, t * sign);
        rec.moved = t * sign;
      } else {
        const p = this.cells[from]; rec.moved = p;
        const cap = this.cells[to];
        if (cap) {
          this.xp(to, cap);
          let ct = Math.abs(cap);
          if (ct === L) this.leaderSq[1 - si] = -1;
          else {
            if (ct === GO) ct = TU;
            this.xh(si, ct); this.hand[si][ct]++; this.xh(si, ct);
          }
        }
        this.xp(from, p); this.cells[from] = 0;
        let np = p;
        if (p * sign === TU && (to % this.W) === this.tryCol(si)) np = GO * sign;
        this.cells[to] = np; this.xp(to, np);
        if (p * sign === L) this.leaderSq[si] = to;
      }
      this.stm = -this.stm; this.hlo ^= this.zs[0]; this.hhi ^= this.zs[1];
      this.undo.push(rec);
    }

    unmake() {
      const rec = this.undo.pop();
      this.hist.length -= 2;
      this.stm = -this.stm;
      const m = rec.m, from = m >> 8, to = m & 255, si = this.stm === 1 ? 0 : 1;
      if (from >= 100) {
        this.hand[si][from - 100]++;
        this.cells[to] = 0;
      } else {
        this.cells[from] = rec.moved;
        this.cells[to] = rec.captured;
        if (rec.captured) {
          let ct = Math.abs(rec.captured);
          if (ct !== L) { if (ct === GO) ct = TU; this.hand[si][ct]--; }
        }
      }
      this.leaderSq = rec.oldL;
      this.hlo = rec.lo; this.hhi = rec.hi;
    }

    isRep() {
      const h = this.hist, lo = this.hlo, hi = this.hhi;
      for (let i = h.length - 2; i >= 0; i -= 2) if (h[i] === lo && h[i + 1] === hi) return true;
      return false;
    }

    evaluate() {
      let s = 0;
      const cells = this.cells, W = this.W;
      for (let sq = 0; sq < this.N; sq++) {
        const p = cells[sq];
        if (!p) continue;
        const t = p > 0 ? p : -p, sign = p > 0 ? 1 : -1;
        let v = VAL[t];
        const x = sq % W, adv = sign > 0 ? x : W - 1 - x;
        if (t === TU) v += adv * 15;
        if (t === L) v += adv * 12;
        s += v * sign;
      }
      for (let t = 2; t <= 4; t++) s += (this.hand[0][t] - this.hand[1][t]) * HANDVAL[t];
      // leader safety: enemy pressure around each leader
      for (let si = 0; si < 2; si++) {
        const lsq = this.leaderSq[si];
        if (lsq < 0) continue;
        const around = this.tbl[0][L][lsq];
        let danger = 0;
        for (const n of around) if (this.attacked(n, 1 - si)) danger++;
        s += (si === 0 ? -1 : 1) * danger * 12;
      }
      return this.stm === 1 ? s : -s;
    }

    // Terminal check for side to move. Returns score or null.
    terminal(ply) {
      const si = this.stm === 1 ? 0 : 1, myL = this.leaderSq[si], enL = this.leaderSq[1 - si];
      if (enL < 0) return WIN - ply;
      if (myL < 0) return -(WIN - ply);
      if (this.attacked(enL, si)) return WIN - ply;                 // can knock their Leader in
      if (myL % this.W === this.tryCol(si)) return WIN - ply;      // my Try survived their turn
      if (enL % this.W === this.tryCol(1 - si)) return -(WIN - ply - 1); // their Try will succeed
      return null;
    }

    orderMoves(moves, ttMove) {
      const cells = this.cells, ht = this.histTbl;
      const sc = new Array(moves.length);
      for (let i = 0; i < moves.length; i++) {
        const m = moves[i];
        let s;
        if (m === ttMove) s = 1e9;
        else {
          const cap = cells[m & 255];
          s = cap ? 1e6 + VAL[Math.abs(cap)] * 10 : ht[((m >> 8) << 5) | (m & 31)];
        }
        sc[i] = s;
      }
      const idx = moves.map((_, i) => i).sort((a, b) => sc[b] - sc[a]);
      return idx.map(i => moves[i]);
    }

    ttProbe() {
      const i = (this.hlo >>> 0) & TT_MASK;
      if (this.ttLo[i] === this.hlo && this.ttHi[i] === this.hhi && this.ttFlag[i]) return i;
      return -1;
    }
    ttStore(depth, flag, score, move, ply) {
      const i = (this.hlo >>> 0) & TT_MASK;
      if (this.ttFlag[i] && this.ttDepth[i] > depth && (this.ttLo[i] !== this.hlo || this.ttHi[i] !== this.hhi)) return;
      if (score > MATE_TH) score += ply; else if (score < -MATE_TH) score -= ply;
      this.ttLo[i] = this.hlo; this.ttHi[i] = this.hhi; this.ttDepth[i] = depth;
      this.ttFlag[i] = flag; this.ttScore[i] = score; this.ttMove[i] = move;
    }

    search(depth, alpha, beta, ply) {
      if ((++this.nodes & 2047) === 0 && Date.now() > this.deadline) throw ABORT;
      const term = this.terminal(ply);
      if (term !== null) return term;
      // a repeated position is a draw; with drawScore < 0 ("avoid draws") it counts as slightly bad for blue (you)
      if (ply > 0 && this.isRep()) return this.stm === 1 ? (this.drawScore || 0) : -(this.drawScore || 0);
      if (depth <= 0) return this.qsearch(alpha, beta, ply, 0);

      let ttMove = 0;
      const ti = this.ttProbe();
      if (ti >= 0) {
        ttMove = this.ttMove[ti];
        if (this.ttDepth[ti] >= depth && ply > 0) {
          let s = this.ttScore[ti];
          if (s > MATE_TH) s -= ply; else if (s < -MATE_TH) s += ply;
          const f = this.ttFlag[ti];
          if (f === EXACT || (f === LOWER && s >= beta) || (f === UPPER && s <= alpha)) return s;
        }
      }
      const moves = this.orderMoves(this.genMoves(false), ttMove);
      if (!moves.length) return -(WIN - ply);
      const a0 = alpha;
      let best = -INF, bestMove = 0;
      for (const m of moves) {
        this.make(m);
        const s = -this.search(depth - 1, -beta, -alpha, ply + 1);
        this.unmake();
        if (s > best) { best = s; bestMove = m; }
        if (s > alpha) alpha = s;
        if (alpha >= beta) {
          if (!this.cells[m & 255]) this.histTbl[((m >> 8) << 5) | (m & 31)] += depth * depth;
          break;
        }
      }
      this.ttStore(depth, best <= a0 ? UPPER : best >= beta ? LOWER : EXACT, best, bestMove, ply);
      return best;
    }

    qsearch(alpha, beta, ply, qd) {
      if ((++this.nodes & 2047) === 0 && Date.now() > this.deadline) throw ABORT;
      const term = this.terminal(ply);
      if (term !== null) return term;
      const si = this.stm === 1 ? 0 : 1;
      const danger = qd < 6 && this.attacked(this.leaderSq[si], 1 - si);
      let best = -INF;
      if (!danger) {
        best = this.evaluate();
        if (best >= beta) return best;
        if (best > alpha) alpha = best;
      }
      const moves = this.orderMoves(this.genMoves(!danger), 0);
      for (const m of moves) {
        this.make(m);
        const s = -this.qsearch(-beta, -alpha, ply + 1, qd + 1);
        this.unmake();
        if (s > best) best = s;
        if (s > alpha) alpha = s;
        if (alpha >= beta) break;
      }
      if (best === -INF) best = -(WIN - ply - 1);
      return best;
    }

    moveStr(m) {
      const from = m >> 8, to = m & 255;
      const name = sq => 'abcdefgh'[sq % this.W] + (((sq / this.W) | 0) + 1);
      if (from >= 100) return LETTER[from - 100] + '*' + name(to);
      const p = Math.abs(this.cells[from]), cap = this.cells[to];
      const si = this.stm === 1 ? 0 : 1;
      const promo = p === TU && (to % this.W) === this.tryCol(si);
      return LETTER[p] + name(from) + (cap ? 'x' : '-') + name(to) + (promo ? '+' : '');
    }

    pvFrom(m, maxLen) {
      const moves = [m], strs = [this.moveStr(m)];
      this.make(m);
      let made = 1;
      const seen = new Set();
      while (moves.length < maxLen) {
        if (this.terminal(0) !== null) break;
        const key = this.hlo + ':' + this.hhi;
        if (seen.has(key)) break; seen.add(key);
        const ti = this.ttProbe();
        if (ti < 0) break;
        const mv = this.ttMove[ti];
        if (!mv || !this.genMoves(false).includes(mv)) break;
        strs.push(this.moveStr(mv)); moves.push(mv);
        this.make(mv); made++;
      }
      while (made--) this.unmake();
      return { moves, strs };
    }

    // Root analysis. onDepth(depth, lines, nodes) is called after every finished depth.
    analyze(timeMs, onDepth, maxDepth) {
      maxDepth = maxDepth || 80;
      this.nodes = 0;
      this.deadline = Date.now() + timeMs;
      const term = this.terminal(0);
      if (term !== null) {
        const si = this.stm === 1 ? 0 : 1, enL = this.leaderSq[1 - si];
        const lines = [];
        if (term > 0 && enL >= 0) {
          for (const m of this.genMoves(true)) if ((m & 255) === enL) {
            const str = this.moveStr(m);
            lines.push({ move: m, str, score: WIN - 1, bound: 'exact', pv: [str], pvMoves: [m] });
          }
        }
        if (onDepth && lines.length) onDepth(1, lines, 0);
        return { terminal: term, lines, depth: 1 };
      }
      let roots = this.genMoves(false);
      if (!roots.length) return { terminal: -WIN, lines: [] };
      const MARGIN = 300;
      let prev = new Map(), lastLines = [], lastDepth = 0;
      for (let depth = 1; depth <= maxDepth; depth++) {
        try {
          roots = roots.slice().sort((a, b) => (prev.get(b) ?? -INF) - (prev.get(a) ?? -INF));
          const res = [];
          let best = -INF;
          for (let i = 0; i < roots.length; i++) {
            const m = roots[i];
            const a = i === 0 ? -INF : Math.max(-INF, best - MARGIN);
            this.make(m);
            let s;
            try { s = -this.search(depth - 1, -INF, -a, 1); }
            finally { this.unmake(); }
            res.push({ m, s, bound: (i > 0 && s <= a) ? 'upper' : 'exact' });
            if (s > best) best = s;
          }
          res.sort((x, y) => y.s - x.s);
          prev = new Map(res.map(r => [r.m, r.s]));
          // store root best in TT so PV walks work
          this.ttStore(depth, EXACT, res[0].s, res[0].m, 0);
          lastLines = res.map(r => {
            const pv = this.pvFrom(r.m, 16);
            return { move: r.m, str: pv.strs[0], score: r.s, bound: r.bound, pv: pv.strs, pvMoves: pv.moves };
          });
          lastDepth = depth;
          if (onDepth) onDepth(depth, lastLines, this.nodes);
          if (Math.abs(best) > MATE_TH && WIN - Math.abs(best) < depth) break; // proven
          if (roots.length === 1 && depth >= 4) break;
        } catch (e) {
          if (e === ABORT) break;
          throw e;
        }
      }
      return { depth: lastDepth, lines: lastLines, nodes: this.nodes };
    }

    setHistory(positions) {
      this.hist = [];
      for (const p of positions) { this.load(p); this.hist.push(this.hlo, this.hhi); }
    }
  }

  // ---------- helpers for the UI (plain position objects) ----------
  const boards = new Map();
  function boardFor(W, H) {
    const k = W + 'x' + H;
    if (!boards.has(k)) boards.set(k, new Board(W, H));
    return boards.get(k);
  }
  function emptyPos(W, H) {
    return { W, H, cells: new Array(W * H).fill(0), hands: [{ 2: 0, 3: 0, 4: 0 }, { 2: 0, 3: 0, 4: 0 }], stm: 1 };
  }
  function clonePos(p) {
    return { W: p.W, H: p.H, cells: p.cells.slice(), hands: [{ ...p.hands[0] }, { ...p.hands[1] }], stm: p.stm };
  }
  function posKey(p) {
    return p.W + 'x' + p.H + '|' + p.cells.join(',') + '|' + [2, 3, 4].map(t => p.hands[0][t]).join('') + [2, 3, 4].map(t => p.hands[1][t]).join('') + '|' + p.stm;
  }
  function legalMoves(p) {
    const b = boardFor(p.W, p.H); b.load(p); return b.genMoves(false);
  }
  function applyMove(p, m) {
    const b = boardFor(p.W, p.H); b.load(p);
    const str = b.moveStr(m);
    const captured = b.cells[m & 255];
    b.make(m);
    return { pos: b.toPos(), str, captured };
  }
  function moveStr(p, m) { const b = boardFor(p.W, p.H); b.load(p); return b.moveStr(m); }
  // Result of a position (side to move = p.stm). null if game continues.
  function status(p) {
    const b = boardFor(p.W, p.H); b.load(p);
    const si = p.stm === 1 ? 0 : 1, mover = -p.stm;
    if (b.leaderSq[si] < 0) return { winner: mover, reason: 'Leader knocked into the water' };
    if (b.leaderSq[1 - si] < 0) return { winner: p.stm, reason: 'Leader knocked into the water' };
    const enL = b.leaderSq[1 - si];
    if (enL % b.W === b.tryCol(1 - si) && !b.attacked(enL, si)) return { winner: mover, reason: 'Try scored' };
    if (b.leaderSq[si] % b.W === b.tryCol(si)) return { winner: p.stm, reason: 'Try scored' };
    if (!b.genMoves(false).length) return { winner: mover, reason: 'No legal moves' };
    return null;
  }

  const api = { Board, boardFor, emptyPos, clonePos, posKey, legalMoves, applyMove, moveStr, status, WIN, MATE_TH, LETTER };

  if (isWorker) {
    self.onmessage = (e) => {
      const { id, pos, history, timeMs, avoidDraw } = e.data;
      const b = boardFor(pos.W, pos.H);
      b.drawScore = avoidDraw ? -80 : 0;   // a bit less than a turtle: play a slightly worse move rather than repeat
      b.setHistory(history || []);
      b.load(pos);
      const res = b.analyze(timeMs, (depth, lines, nodes) => {
        self.postMessage({ id, type: 'progress', depth, lines, nodes });
      });
      self.postMessage({ id, type: 'done', depth: res.depth, lines: res.lines, terminal: res.terminal, nodes: res.nodes });
    };
  }
  return api;
}

if (typeof module !== 'undefined') module.exports = PukaEngineSource;
