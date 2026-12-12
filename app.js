'use strict';
const E = PukaEngineSource(false);
const { WIN, MATE_TH } = E;
const NAME = { 1: 'Leader', 2: 'Whale', 3: 'Dolphin', 4: 'Turtle', 5: 'Gold Turtle' };
const DIRS = {
  1: [[1, 0], [1, 1], [1, -1], [0, 1], [0, -1], [-1, 0], [-1, 1], [-1, -1]],
  2: [[1, 1], [1, -1], [-1, 1], [-1, -1]], 3: [[1, 0], [-1, 0], [0, 1], [0, -1]],
  4: [[1, 0]], 5: [[1, 0], [1, 1], [1, -1], [0, 1], [0, -1], [-1, 0]],
};
const GRADE = {
  best: { label: 'Best move', sym: '★' }, excellent: { label: 'Excellent', sym: '!' }, good: { label: 'Good', sym: '✓' },
  inaccuracy: { label: 'Inaccuracy', sym: '?!' }, mistake: { label: 'Mistake', sym: '?' }, blunder: { label: 'Blunder', sym: '??' },
  miss: { label: 'Missed win', sym: '✗' }, forced: { label: 'Forced', sym: '→' }, pending: { label: '…', sym: '…' },
};
const $ = id => document.getElementById(id);

// ---------------- state ----------------
const S = {
  W: 4, H: 3, mode: 'play',
  start: null, moves: [], cursor: 0,   // moves: [{m, str, before, after}]
  sel: null, brush: 1, hoverLine: -1,
  anal: new Map(),                      // posKey -> {depth, lines, done, nodes}
  timeMs: 1500,
};

function standardStart(W, H) {
  const p = E.emptyPos(W, H);
  if (H === 3 && W >= 3) {
    const set = (c, r, v) => p.cells[r * W + c] = v;
    set(0, 0, 2); set(0, 1, 1); set(0, 2, 3); set(1, 1, 4);
    set(W - 1, 0, -3); set(W - 1, 1, -1); set(W - 1, 2, -2); set(W - 2, 1, -4);
  } else if (W === 4 && H === 4) {
    // 4x4 (seen on screen): blue column a top to bottom Whale, Leader, Dolphin, Turtle; orange is the same turned around
    [2, 1, 3, 4].forEach((v, r) => { p.cells[r * W] = v; p.cells[(H - 1 - r) * W + W - 1] = -v; });
  } else {
    // unknown layout: leaders only
    const mid = Math.floor(H / 2);
    p.cells[mid * W] = 1; p.cells[(H - 1 - mid) * W + W - 1] = -1;
  }
  return p;
}
// The board on the right is set and moved only by the screen reader, so there are no user-saved start
// positions any more (an old saved one could be blank): always the standard opening.
function loadStart(W, H) { return standardStart(W, H); }
try { for (const k of Object.keys(localStorage)) if (k.startsWith('puka.start.')) localStorage.removeItem(k); } catch { }
const positions = () => [S.start, ...S.moves.map(m => m.after)];
const currentPos = () => S.cursor === 0 ? S.start : S.moves[S.cursor - 1].after;
const historyFor = i => positions().slice(0, i);

function saveGame() {
  localStorage.setItem('puka.game', JSON.stringify({ W: S.W, H: S.H, start: S.start, moves: S.moves.map(x => x.m), cursor: S.cursor }));
}
function restoreGame() {
  try {
    const g = JSON.parse(localStorage.getItem('puka.game'));
    if (!g || !g.start) return false;
    if (g.start.cells.includes(1) !== g.start.cells.includes(-1)) return false;   // one leader only: broken
    S.W = g.W; S.H = g.H; S.start = g.start; S.moves = []; S.cursor = 0;
    let p = S.start;
    for (const m of g.moves) {
      if (!E.legalMoves(p).includes(m)) break;
      const a = E.applyMove(p, m);
      S.moves.push({ m, str: a.str, before: p, after: a.pos }); p = a.pos;
    }
    S.cursor = S.moves.length;   // always the latest position (no stepping back)
    return true;
  } catch { return false; }
}

// ---------------- game status ----------------
// an empty board (after Restart, before the screen has been read) is "waiting", not a finished game
const isBlank = p => !p.cells.some(v => Math.abs(v) === 1);
const emptyStart = () => E.emptyPos(S.W, S.H);
function gameStatus(i) { // status at positions()[i]
  const ps = positions(), p = ps[i];
  if (isBlank(p)) return null;
  const st = E.status(p);
  if (st) return st;
  const k = E.posKey(p);
  let n = 0;
  for (let j = 0; j <= i; j++) if (E.posKey(ps[j]) === k) n++;
  if (n >= 3) return { winner: 0, reason: 'Same position three times' };
  return null;
}

// ---------------- engine (worker) ----------------
let worker = null, busy = null;
function makeWorker() {
  const src = '(' + PukaEngineSource.toString() + ')(true)';
  worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  worker.onmessage = onWorker;
}
function onWorker(e) {
  const d = e.data;
  if (!busy || d.id !== busy.id) return;
  const prev = S.anal.get(busy.key);
  if (d.lines && d.lines.length) S.anal.set(busy.key, { depth: d.depth, lines: d.lines, nodes: d.nodes, done: d.type === 'done' });
  else if (d.type === 'done') S.anal.set(busy.key, { depth: d.depth || 0, lines: prev ? prev.lines : [], nodes: d.nodes, done: true, terminal: d.terminal });
  if (d.type === 'done') busy = null;
  renderAnalysis(); renderBoard(); renderMoveList(); renderFeedback();
  if (d.type === 'done') pump();
}
function needs(key) { const a = S.anal.get(key); return !a || !a.done; }
function pump() {
  if (isBlank(currentPos())) return;
  const ps = positions();
  let target = null;
  if (!gameStatus(S.cursor) && needs(E.posKey(ps[S.cursor]))) target = { i: S.cursor, current: true };
  else for (let i = 0; i < ps.length; i++) if (!gameStatus(i) && needs(E.posKey(ps[i]))) { target = { i, current: false }; break; }
  if (!target) return;
  const key = E.posKey(ps[target.i]);
  if (busy) {
    if (busy.key === key) return;
    if (!target.current) return;
    worker.terminate(); makeWorker(); busy = null;
  }
  busy = { id: Math.random(), key, t0: Date.now(), time: S.timeMs };
  worker.postMessage({ id: busy.id, pos: ps[target.i], history: historyFor(target.i), timeMs: S.timeMs, avoidDraw: S.avoidDraw });
}
setInterval(() => {
  const bar = $('thinkBar').firstElementChild;
  const cur = E.posKey(currentPos());
  if (busy && busy.key === cur) bar.style.width = Math.min(100, (Date.now() - busy.t0) / busy.time * 100) + '%';
  else bar.style.width = S.anal.get(cur)?.done ? '100%' : '0%';
}, 120);

// ---------------- scores & grades ----------------
function scoreOf(i) { // from side-to-move view at positions()[i]; undefined if unknown
  const ps = positions(), st = gameStatus(i);
  if (st) return st.winner === 0 ? 0 : st.winner === ps[i].stm ? WIN : -WIN;
  const a = S.anal.get(E.posKey(ps[i]));
  if (a && a.lines.length) return a.lines[0].score;
  if (a && a.terminal !== undefined) return a.terminal;
  return undefined;
}
function blueScore(i) { const s = scoreOf(i); return s === undefined ? undefined : positions()[i].stm === 1 ? s : -s; }
function movesToWin(s) { return Math.max(1, Math.ceil((WIN - Math.abs(s) + 1) / 2)); }
function fmtBlue(sA, long) {
  if (sA === undefined) return '…';
  if (sA > MATE_TH) return long ? `You win in ${movesToWin(sA)}` : 'M' + movesToWin(sA);
  if (sA < -MATE_TH) return long ? `Opponent wins in ${movesToWin(sA)}` : '-M' + movesToWin(sA);
  const v = sA / 100;
  return (v > 0 ? '+' : '') + v.toFixed(1);
}
function grade(i) {
  const mv = S.moves[i];
  if (E.legalMoves(mv.before).length === 1) return 'forced';
  const best = scoreOf(i), after = scoreOf(i + 1);
  if (best === undefined || after === undefined) return 'pending';
  const played = -after;
  const a = S.anal.get(E.posKey(mv.before));
  const isTop = a && a.lines.length && a.lines[0].move === mv.m;
  const bw = best > MATE_TH, pw = played > MATE_TH, bl = best < -MATE_TH, pl = played < -MATE_TH;
  if (bw && !pw) return pl ? 'blunder' : 'miss';
  if (bw && pw) return isTop || movesToWin(played) <= movesToWin(best) ? 'best' : movesToWin(played) - movesToWin(best) <= 1 ? 'excellent' : 'good';
  if (pl && !bl) return 'blunder';
  if (bl) return isTop || movesToWin(played) >= movesToWin(best) ? 'best' : 'good';
  if (isTop) return 'best';
  const loss = best - played;
  if (loss <= 8) return 'best';
  if (loss <= 30) return 'excellent';
  if (loss <= 80) return 'good';
  if (loss <= 170) return 'inaccuracy';
  if (loss <= 350) return 'mistake';
  return 'blunder';
}

// ---------------- moves ----------------
function playMove(m) {
  const p = currentPos();
  if (gameStatus(S.cursor)) return;
  if (!E.legalMoves(p).includes(m)) return;
  const a = E.applyMove(p, m);
  S.moves = S.moves.slice(0, S.cursor);
  S.moves.push({ m, str: a.str, before: p, after: a.pos });
  S.cursor++;
  S.sel = null; S.hoverLine = -1;
  saveGame(); renderAll(); pump();
}
function goto(c) { S.cursor = Math.max(0, Math.min(S.moves.length, c)); S.sel = null; S.hoverLine = -1; saveGame(); renderAll(); pump(); }
function newGame(start) { S.start = start || loadStart(S.W, S.H); S.moves = []; S.cursor = 0; S.sel = null; saveGame(); renderAll(); pump(); }

// ---------------- board rendering ----------------
const CS = 96, ML = 26, MT = 30, MR = 12, MB = 30;
const cx = sq => ML + (sq % S.W) * CS + CS / 2;
const cy = sq => MT + Math.floor(sq / S.W) * CS + CS / 2 - 2;
const sqName = sq => 'abcdefgh'[sq % S.W] + (Math.floor(sq / S.W) + 1);

// Pieces are drawn like the game's tiles: owner-coloured markings on the tile edge for every
// direction the piece moves (bar = straight, corner L = diagonal), plus a 3x3 move grid in the middle.
const SIDE_COL = side => side > 0 ? 'var(--blue)' : 'var(--orange)';
function moveGridSVG(t, side, x, y, cell, opts = {}) {
  const col = SIDE_COL(side), gap = cell * 0.2, step = cell + gap, on = new Set(DIRS[t].map(([dx, dy]) => (dx * side) + ',' + dy));
  let s = '';
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const centre = !i && !j;
    const fill = centre ? (t === 5 ? 'var(--gold)' : col) : on.has(i + ',' + j) ? col : (opts.faint || '#e3ebf5');
    s += `<rect x="${x + i * step - cell / 2}" y="${y + j * step - cell / 2}" width="${cell}" height="${cell}" rx="${cell * 0.22}" fill="${fill}"${centre ? ' stroke="white" stroke-width="' + cell * 0.12 + '"' : ''}/>`;
  }
  if (t === 1) s += `<circle cx="${x}" cy="${y}" r="${cell * 0.2}" fill="white"/>`;   // leader: dot in the middle
  return s;
}
function pieceSVG(v, x, y, opts = {}) {
  const t = Math.abs(v), side = v > 0 ? 1 : -1, col = SIDE_COL(side);
  let s = `<g class="piece" opacity="${opts.ghost ? 0.5 : 1}" pointer-events="none">`;
  const h = CS / 2 - 9, bar = 7, edge = CS * 0.3, arm = CS * 0.17;
  for (const [dx0, dy] of DIRS[t]) {
    const dx = dx0 * side;
    if (dx && dy) {             // corner L
      const cxp = x + dx * h, cyp = y + dy * h;
      s += `<rect x="${dx > 0 ? cxp - arm : cxp - bar / 2}" y="${cyp - bar / 2}" width="${arm + bar / 2}" height="${bar}" fill="${col}"/>`;
      s += `<rect x="${cxp - bar / 2}" y="${dy > 0 ? cyp - arm : cyp - bar / 2}" width="${bar}" height="${arm + bar / 2}" fill="${col}"/>`;
    } else if (dx) s += `<rect x="${x + dx * h - bar / 2}" y="${y - edge / 2}" width="${bar}" height="${edge}" fill="${col}"/>`;
    else s += `<rect x="${x - edge / 2}" y="${y + dy * h - bar / 2}" width="${edge}" height="${bar}" fill="${col}"/>`;
  }
  s += moveGridSVG(t, side, x, y, 15);
  return s + '</g>';
}
// small standalone icon (recruits, palette)
function pieceIcon(t, side, size = 40) {
  return `<svg viewBox="0 0 60 60" width="${size}" height="${size}">${moveGridSVG(t, side, 30, 30, 15)}</svg>`;
}
function arrowSVG(m, color, width, marker) {
  const from = m >> 8, to = m & 255, p = currentPos();
  const x2 = cx(to), y2 = cy(to);
  let x1, y1;
  if (from >= 100) { x1 = x2; y1 = p.stm === 1 ? MT + S.H * CS + 26 : MT - 24; }
  else { x1 = cx(from); y1 = cy(from); }
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
  const sx = x1 + dx / len * (from >= 100 ? 0 : 18), sy = y1 + dy / len * (from >= 100 ? 0 : 18);
  const ex = x2 - dx / len * 26, ey = y2 - dy / len * 26;
  let s = `<line x1="${sx}" y1="${sy}" x2="${ex}" y2="${ey}" stroke="${color}" stroke-width="${width}" stroke-linecap="round" marker-end="url(#${marker})" opacity=".85" pointer-events="none"/>`;
  if (from >= 100) s += pieceSVG((from - 100) * p.stm, x2, y2, { ghost: true });
  return s;
}

function renderBoard() {
  const p = currentPos(), W = S.W, H = S.H, svg = $('board');
  const vw = ML + W * CS + MR, vh = MT + H * CS + MB;
  svg.setAttribute('viewBox', `0 0 ${vw} ${vh}`);
  svg.setAttribute('width', vw); svg.setAttribute('height', vh);
  const last = S.cursor > 0 ? S.moves[S.cursor - 1].m : null;
  let targets = new Set();
  if (S.sel) {
    for (const m of E.legalMoves(p)) {
      const from = m >> 8;
      if (S.sel.sq !== undefined && from === S.sel.sq) targets.add(m & 255);
      if (S.sel.drop && from === 100 + S.sel.drop) targets.add(m & 255);
    }
  }
  let s = `<defs>
    <marker id="mG" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3.2" markerHeight="3.2" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#58cc02"/></marker>
    <marker id="mC" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3.2" markerHeight="3.2" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#1cb0f6"/></marker>
    <marker id="mR" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3.2" markerHeight="3.2" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#ff4b4b"/></marker>
  </defs>`;
  s += `<rect x="${ML - 6}" y="${MT - 4}" width="${W * CS + 12}" height="${H * CS + 14}" rx="22" fill="#8fd3f7"/>`;
  for (let sq = 0; sq < W * H; sq++) {
    const c = sq % W, r = Math.floor(sq / W), x = ML + c * CS, y = MT + r * CS;
    let fill = 'white';
    if (last !== null && ((last >> 8) === sq || (last & 255) === sq)) fill = '#fff3b0';
    if (S.sel && S.sel.sq === sq) fill = '#bdf0ff';
    s += `<rect x="${x + 5}" y="${y + 9}" width="${CS - 10}" height="${CS - 10}" rx="9" fill="#2f74e0"/>`;
    s += `<rect class="tile" data-sq="${sq}" x="${x + 5}" y="${y + 3}" width="${CS - 10}" height="${CS - 10}" rx="9" fill="${fill}"/>`;
    s += `<rect x="${x + 15}" y="${y + 13}" width="${CS - 30}" height="${CS - 30}" rx="4" fill="none" stroke="#dfe7f0" stroke-width="2" pointer-events="none"/>`;
  }
  for (let c = 0; c < W; c++) s += `<text x="${ML + c * CS + CS / 2}" y="${MT + H * CS + 20}" font-size="13" fill="var(--muted)" text-anchor="middle">${'abcdefgh'[c]}</text>`;
  for (let r = 0; r < H; r++) s += `<text x="${ML - 12}" y="${MT + r * CS + CS / 2 + 5}" font-size="13" fill="var(--muted)" text-anchor="middle">${r + 1}</text>`;
  s += `<text x="${ML + W * CS - 6}" y="${MT - 10}" font-size="11" fill="var(--blueD)" text-anchor="end">your Try column ▸</text>`;
  s += `<text x="${ML + 6}" y="${MT - 10}" font-size="11" fill="var(--orangeD)">◂ their Try column</text>`;
  for (let sq = 0; sq < W * H; sq++) if (p.cells[sq]) s += pieceSVG(p.cells[sq], cx(sq), cy(sq));
  for (const t of targets) {
    s += p.cells[t]
      ? `<circle cx="${cx(t)}" cy="${cy(t)}" r="40" fill="none" stroke="rgba(28,176,246,.7)" stroke-width="5" pointer-events="none"/>`
      : `<circle cx="${cx(t)}" cy="${cy(t)}" r="12" fill="rgba(28,176,246,.55)" pointer-events="none"/>`;
  }
  if (!isBlank(p) && !gameStatus(S.cursor)) {
    const a = S.anal.get(E.posKey(p));
    if (a && a.lines.length) {
      if (S.hoverLine > 0 && a.lines[S.hoverLine]) s += arrowSVG(a.lines[S.hoverLine].move, '#1cb0f6', 11, 'mC');
      s += arrowSVG(a.lines[0].move, '#58cc02', 13, 'mG');
    }
  }
  svg.innerHTML = s;
  renderHands();
  const st = gameStatus(S.cursor);
  const banner = $('banner');
  if (st) {
    banner.hidden = false;
    banner.textContent = st.winner === 0 ? `🤝 Draw: ${st.reason}` : st.winner === 1 ? `🏆 You win! ${st.reason}` : `🌊 Opponent wins: ${st.reason}`;
  } else banner.hidden = true;
  const tp = $('turnPill');
  tp.className = 'pill ' + (isBlank(p) ? '' : p.stm === 1 ? 'blue' : 'orange');
  tp.textContent = isBlank(p) ? (S.mode === 'edit' ? 'Custom layout: place both leaders' : 'Waiting for the board on screen…') : S.mode === 'edit' ? (p.stm === 1 ? 'Custom layout · blue to move' : 'Custom layout · orange to move') : p.stm === 1 ? 'Your turn (blue)' : "Opponent's turn (orange)";
}

function renderHands() {
  const p = currentPos();
  for (const [side, id] of [[1, 'handA'], [-1, 'handB']]) {
    const el = $(id), hi = side === 1 ? 0 : 1;
    let h = `<span class="lbl">${side === 1 ? 'Your' : 'Their'} recruits</span>`;
    for (const t of [2, 3, 4]) {
      const n = p.hands[hi][t] || 0;
      if (!n && S.mode !== 'edit') continue;
      const sel = S.sel && S.sel.drop === t && p.stm === side ? ' sel' : '';
      h += `<div class="hp ${side === 1 ? 'A' : 'B'}${n ? '' : ' zero'}${sel}" data-side="${side}" data-t="${t}" title="${NAME[t]}">${pieceIcon(t, side, 38)}<span class="cnt">${n}</span>
        <span class="pm"><span data-pm="-1">−</span><span data-pm="1">+</span></span></div>`;
    }
    if (!/hp/.test(h)) h += '<span class="small">none</span>';
    el.innerHTML = h;
  }
}

// ---------------- analysis panel ----------------
function renderAnalysis() {
  const p = currentPos(), i = S.cursor, a = S.anal.get(E.posKey(p));
  if (isBlank(p)) {
    $('evalBig').textContent = '–'; $('engineInfo').textContent = ''; $('evalFill').style.height = '50%'; $('evalBarText').textContent = '';
    $('lines').innerHTML = `<div class="small">${S.mode === 'edit' ? 'Place both leaders to see the best moves.' : 'Waiting for the board on screen…'}</div>`; return;
  }
  const sA = blueScore(i), st = gameStatus(i);
  $('evalBig').textContent = st ? (st.winner === 0 ? 'Draw' : st.winner === 1 ? 'You won' : 'Opponent won') : fmtBlue(sA, true);
  $('engineInfo').textContent = a ? `depth ${a.depth}${a.done ? '' : '…'} · ${((a.nodes || 0) / 1000).toFixed(0)}k positions` : (st ? '' : 'thinking…');
  // eval bar
  let frac = 0.5;
  if (sA !== undefined) frac = sA > MATE_TH ? 1 : sA < -MATE_TH ? 0 : 1 / (1 + Math.exp(-sA / 250));
  if (st) frac = st.winner === 1 ? 1 : st.winner === -1 ? 0 : 0.5;
  $('evalFill').style.height = (frac * 100) + '%';
  $('evalBarText').textContent = sA === undefined ? '' : fmtBlue(sA);
  // lines
  const L = $('lines');
  if (!a || !a.lines.length || st) { L.innerHTML = `<div class="small">${st ? 'Game over.' : 'Analyzing…'}</div>`; return; }
  L.innerHTML = a.lines.slice(0, 5).map((ln, k) => {
    const sb = p.stm === 1 ? ln.score : -ln.score;
    const cls = sb > 20 ? 'pos' : sb < -20 ? 'neg' : 'eq';
    const txt = (ln.bound === 'upper' ? '≤' : '') + fmtBlue(sb);
    const pv = ln.pv.map((m, j) => j === 0 ? `<b>${m}</b>` : m).join(' ');
    return `<div class="line${k === 0 ? ' top' : ''}" data-k="${k}"><span class="sc ${cls}">${txt}</span><span class="pv">${pv}</span></div>`;
  }).join('');
}

function renderMoveList() {
  const el = $('moveList');
  if (!S.moves.length) { el.innerHTML = '<div class="small">No moves yet. Moves seen on screen appear here.</div>'; $('comment').innerHTML = ''; return; }
  el.innerHTML = S.moves.map((mv, i) => {
    const g = grade(i), side = mv.before.stm === 1 ? 'A' : 'B';
    return `<div class="mv${i === S.cursor - 1 ? ' cur' : ''}" data-i="${i}"><span class="num">${i + 1}.</span><span class="dot ${side}"></span><span>${mv.str}</span><span class="badge g-${g}">${GRADE[g].sym} ${GRADE[g].label}</span></div>`;
  }).join('');
  const cur = el.querySelector('.cur'); if (cur) cur.scrollIntoView({ block: 'nearest' });
  // comment for the move just played
  const i = S.cursor - 1;
  if (i < 0) { $('comment').innerHTML = ''; return; }
  const mv = S.moves[i], g = grade(i), a = S.anal.get(E.posKey(mv.before));
  const who = mv.before.stm === 1 ? 'You' : 'Opponent';
  let c = `<b>${who}</b> played <b>${mv.str}</b>: <span class="badge g-${g}">${GRADE[g].label}</span>`;
  if (a && a.lines.length && a.lines[0].move !== mv.m) {
    const bs = mv.before.stm === 1 ? a.lines[0].score : -a.lines[0].score;
    c += `<br>Best was <b>${a.lines[0].str}</b> (${fmtBlue(bs, true)}). Line: ${a.lines[0].pv.slice(0, 6).join(' ')}`;
  }
  const after = blueScore(i + 1);
  if (after !== undefined) c += `<br>Position now: ${fmtBlue(after, true)}`;
  $('comment').innerHTML = c;
}

// Duolingo-style banner after a move
function renderFeedback() {
  const fb = $('feedback');
  const i = S.cursor - 1;
  if (i < 0) { fb.hidden = true; return; }
  const mv = S.moves[i], g = grade(i);
  const icon = fb.querySelector('.fbIcon'), title = fb.querySelector('.fbTitle'), body = fb.querySelector('.fbBody');
  fb.hidden = false;
  const aBefore = S.anal.get(E.posKey(mv.before));
  const bestStr = aBefore && aBefore.lines.length ? aBefore.lines[0].str : null;
  if (mv.before.stm === 1) {
    const cls = { best: 'good', excellent: 'good', good: 'ok', forced: 'ok', pending: 'ok', inaccuracy: 'meh', mistake: 'bad', blunder: 'bad', miss: 'bad' }[g];
    fb.className = 'feedback ' + cls;
    icon.textContent = { good: '✔', ok: g === 'pending' ? '…' : '👍', meh: '?!', bad: '✖' }[cls];
    title.textContent = g === 'pending' ? 'Checking your move…' : g === 'best' ? 'Nicely done! Best move' : g === 'excellent' ? 'Excellent!' : GRADE[g].label;
    body.innerHTML = (g !== 'best' && g !== 'pending' && bestStr && bestStr !== mv.str) ? `Best was <code>${bestStr}</code>` : `<code>${mv.str}</code>`;
  } else {
    const aNow = S.anal.get(E.posKey(mv.after));
    fb.className = 'feedback ok';
    icon.textContent = '🐬';
    const slip = ['mistake', 'blunder', 'miss'].includes(g);
    title.textContent = `Opponent played ${mv.str}` + (slip ? ` (${GRADE[g].label.toLowerCase()}!)` : '');
    body.innerHTML = gameStatus(S.cursor) ? 'Game over.' : aNow && aNow.lines.length ? `Your best reply: <code>${aNow.lines[0].str}</code> · ${fmtBlue(blueScore(S.cursor), true)}` : 'Finding your best reply…';
  }
}

function renderAll() { renderBoard(); renderAnalysis(); renderMoveList(); renderFeedback(); }

// ---------------- interaction ----------------
// The board is read-only: only the screen reader (follow mode) plays moves. Viewing past moves is allowed.
$('lines').addEventListener('mouseover', e => { const l = e.target.closest('.line'); const k = l ? +l.dataset.k : -1; if (k !== S.hoverLine) { S.hoverLine = k; renderBoard(); } });
$('lines').addEventListener('mouseleave', () => { S.hoverLine = -1; renderBoard(); });
document.addEventListener('keydown', e => {
  if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if (e.key === 'r' || e.key === 'R') $('restartBtn').click();
  else if (e.key === 'b' || e.key === 'B') $('readNowBtn').click();
  else return;
});

$('avoidDrawChk').onchange = () => {
  S.avoidDraw = $('avoidDrawChk').checked; localStorage.setItem('puka.avoidDraw', S.avoidDraw ? '1' : '0');
  S.anal.clear(); if (busy) { worker.terminate(); makeWorker(); busy = null; } renderAll(); pump();
};
$('timeSel').onchange = () => { S.timeMs = +$('timeSel').value; localStorage.setItem('puka.time', S.timeMs); S.anal.clear(); if (busy) { worker.terminate(); makeWorker(); busy = null; } renderAll(); pump(); };
$('sizeSel').onchange = () => {
  const v = $('sizeSel').value;
  $('customSize').hidden = v !== 'custom';
  if (v !== 'custom') { const [w, h] = v.split('x').map(Number); setSize(w, h); }
};
$('applySize').onclick = () => setSize(Math.max(3, Math.min(6, +$('colsIn').value)), Math.max(3, Math.min(5, +$('rowsIn').value)));
function setSize(w, h) {
  S.W = w; S.H = h; vision.loadCorners();
  newGame(emptyStart());
  follow.synced = false; follow.syncCount = 0;   // read the position from the screen
}

function toast(msg) { setVStatus(msg, 'ok'); }

// ---------------- vision wiring ----------------
function setVStatus(t, cls) { const el = $('visionStatus'); el.textContent = t; el.className = 'status ' + (cls || ''); }
const vision = new Vision({ getSize: () => ({ W: S.W, H: S.H }), onStatus: setVStatus, onFrame: () => followTick(), onAuto: ok => onAutoCal(ok, false) });
$('capBtn').onclick = async () => {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    setVStatus(window.isSecureContext
      ? 'This browser cannot capture windows. Use desktop Chrome or Edge.'
      : `Window capture is blocked on ${location.origin} because it is not https or localhost. Open the app via localhost on this PC or the GitHub Pages link, or allow this address in chrome://flags/#unsafely-treat-insecure-origin-as-secure`, 'warn');
    return;
  }
  try {
    await vision.start();
    $('calBtn').disabled = false; $('readNowBtn').disabled = false;
    enableVisionButtons();
    $('feedPill').className = 'pill on'; $('feedPill').textContent = 'live';
    vision.corners = null; vision.updateH();            // always look for the board fresh
    follow.synced = false; follow.syncCount = 0;         // don't follow moves until the screen and the board agree
    setVStatus('Live. Looking for the board…', 'ok');
  } catch (err) { setVStatus('Capture failed: ' + err.message, 'warn'); }
};
function enableVisionButtons() {}
$('trackChk').onchange = () => { vision.track = $('trackChk').checked; localStorage.setItem('puka.track', vision.track ? '1' : '0'); };
$('followChk').onchange = () => { localStorage.setItem('puka.follow', $('followChk').checked ? '1' : '0'); follow.key = null; follow.count = 0; };
function onAutoCal(ok, manual) {
  if (ok) { enableVisionButtons(); setVStatus('Board found ✔ Following the game. (Grid off? Click 🔄 Find board again.)', 'ok'); }
  else if (manual || !vision.corners) setVStatus("Couldn't find the board yet. Make sure the game board is visible (no popup over it), then click 🔄 Find board. [" + (vision.calibWhy || '') + ']', 'warn');
}
$('calBtn').onclick = () => onAutoCal(vision.autoCalibrate(), true);
let pendingRead = null, pendingHands = null;
// starting position of the current game/stage (re-syncs in the middle of a game don't change it)
let stageStart = (() => { try { return JSON.parse(localStorage.getItem('puka.stageStart') || 'null'); } catch { return null; } })();
function setStageStart(pos) { stageStart = E.clonePos(pos); localStorage.setItem('puka.stageStart', JSON.stringify(stageStart)); }
function readBoardNow() {
  if (S.mode === 'edit') stopCustom(false);
  if (!vision.Hm) { setVStatus('Share the screen first, and wait for the board to be found.', 'warn'); return false; }
  const r = vision.markRead(), hands = vision.readHands(), dec = r && hands && vision.decodePosition(r, hands);
  if (!dec) { setVStatus("Couldn't read a sensible position (check the yellow grid sits on the board).", 'warn'); return false; }
  newGame({ W: S.W, H: S.H, cells: dec.cells, hands: [{ ...dec.hands[0] }, { ...dec.hands[1] }], stm: 1 });
  follow.synced = true; follow.key = null; follow.count = 0;
  setVStatus('Position read from the screen ✔', 'ok');
  return true;
}
$('readNowBtn').onclick = readBoardNow;
$('restartBtn').onclick = () => {
  // clear the board; following then fills it in from the screen (standard opening or a custom stage)
  if (S.mode === 'edit') stopCustom(false);
  newGame(emptyStart()); follow.synced = false; follow.syncCount = 0; follow.startCount = 0; follow.decCount = 0; follow.key = null; follow.count = 0; follow.avg = null;
  setVStatus(vision.Hm ? 'Board cleared. Reading the position from the screen…' : 'Board cleared. Share the screen to read the position.', 'ok');
};
$('acceptReadBtn').onclick = () => {
  if (!pendingRead) return;
  const q = E.clonePos(currentPos()); q.cells = pendingRead.slice(); if (pendingHands) q.hands = [{ ...pendingHands[0] }, { ...pendingHands[1] }]; q.stm = 1;
  newGame(q); $('acceptReadBtn').hidden = true; pendingRead = null;
  setVStatus('Board replaced with what the screen shows ✔', 'ok');
};
const follow = { last: 0, key: null, count: 0, resetCount: 0, unsure: 0, decKey: null, decCount: 0, synced: false, syncCount: 0, startCount: 0 };
// Which position is on screen? Instead of trusting each tile read, score every position the game
// rules allow (no change, any one legal move, any two) against the read and keep the best fit.
// A few misread tiles (characters hiding each other, popups) then don't matter.
function followCandidates(p) {
  const seen = new Map();
  const add = (pos, moves) => { const k = pos.cells.join(','); if (!seen.has(k)) seen.set(k, { cells: pos.cells, hands: pos.hands, moves, k }); };
  add(p, []);
  for (const m1 of E.legalMoves(p)) {
    const a1 = E.applyMove(p, m1); add(a1.pos, [m1]);
  }
  for (const m1 of E.legalMoves(p)) {
    const a1 = E.applyMove(p, m1);
    if (E.status(a1.pos)) continue;
    for (const m2 of E.legalMoves(a1.pos)) add(E.applyMove(a1.pos, m2).pos, [m1, m2]);
  }
  return [...seen.values()];
}
function followTick() {
  if (!$('followChk').checked || S.mode !== 'play' || !vision.Hm) return;
  const now = Date.now(); if (now - follow.last < 350) return; follow.last = now;
  if (vision.unstable && vision.unstable()) return;     // camera move being confirmed
  if (vision.visibleScore !== undefined && vision.visibleScore < 0.42) { follow.key = null; follow.count = 0; follow.decCount = 0; follow.avg = null; return; }   // board hidden (result screen, menu, popup)
  // a fit that puts part of the board well outside the frame is usually off by a row or column (camera mid-turn)
  if (vision.corners && vision.corners.some(([x, y]) => x < -0.06 || x > 1.06 || y < -0.06 || y > 1.08)) { follow.key = null; follow.count = 0; return; }
  const r = vision.markRead(); if (!r) return;
  if (S.cursor !== S.moves.length) goto(S.moves.length);
  const p = currentPos(), blank = isBlank(p), over = blank || !!gameStatus(S.moves.length);   // empty board: take what the screen shows
  const cands = over ? [{ cells: p.cells, hands: p.hands, moves: [], k: p.cells.join(',') }] : followCandidates(p);
  // recruits on screen: if a side's icon count hasn't changed, a drop or capture that would
  // change it is unlikely (the count is read more reliably than the icon types)
  const hands = vision.readHands();
  const nHand = h => h ? [2, 3, 4].reduce((t, ty) => t + ((h[ty]) || 0), 0) : 0;
  // (and the other way round: the count on screen changed, so "nothing happened" is less likely)
  const handVeto = c => !hands ? 0 : [0, 1].reduce((t, s) => {
    const seen = nHand(hands[s]), was = nHand(p.hands[s]), now = nHand(c.hands && c.hands[s]);
    return t + (seen === was && now !== was ? 2 : seen !== was && now === was ? 1 : 0);
  }, 0);
  // two moves between reads is rare (reads are ~3 per second), so it needs a clearly better fit
  for (const c of cands) c.score = vision.scoreBoard(c.cells, r) + (c.moves.length === 2 ? 1.5 : 0) + handVeto(c);
  cands.sort((x, y) => x.score - y.score);
  const best = cands[0], second = cands[1], stay = cands.find(c => !c.moves.length);
  const unit = Math.max(0.3, best.score / p.cells.length);
  // a new game? (the start position explains the screen better than anything reachable from here)
  const start = loadStart(S.W, S.H);
  if (S.moves.length) {
    // the same stage again (this game's own start) or the standard opening
    const starts = [stageStart && stageStart.W === S.W && stageStart.H === S.H ? stageStart : S.start, S.start, start].filter((q, i, a) => q.cells.join(',') !== p.cells.join(',') && a.findIndex(o => o.cells.join(',') === q.cells.join(',')) === i);
    for (const q of starts) {
      const ss = vision.scoreBoard(q.cells, r);
      if (ss + (over ? 1 : 2) * unit < best.score) {
        if (++follow.resetCount >= 4) { follow.resetCount = 0; newGame(E.clonePos(q)); setStageStart(q); setVStatus('New game spotted, following from the start ✔', 'ok'); }
        return;
      }
    }
  }
  follow.resetCount = 0;
  // Self-correction: decode the whole position (recruits too) straight from the screen. If that keeps
  // fitting much better than anything reachable from our position, we lost track (or a new game /
  // stage started): switch to what the screen shows.
  // (decode from a running average of the last few reads: characters idle-animate and hide different marks)
  if (!follow.avg || follow.avg.length !== r.cost.length) follow.avg = r.cost.map(m => ({ ...m }));
  else follow.avg = follow.avg.map((m, i) => { const o = {}; for (const k in m) o[k] = 0.6 * m[k] + 0.4 * r.cost[i][k]; return o; });
  const dec = hands && vision.decodePosition({ cost: follow.avg }, hands);
  if (dec) dec.cost = vision.scoreBoard(dec.cells, r);
  // empty board (after Restart): the usual case is a game about to start, so if the screen fits the
  // standard opening about as well as the best free read and no one has recruits, take it after 3 reads
  if (blank && dec) {
    const nH = h => [2, 3, 4].reduce((t, ty) => t + ((h && h[ty]) || 0), 0);
    if (nH(hands[0]) + nH(hands[1]) === 0 && vision.scoreBoard(start.cells, r) <= dec.cost + 4) {
      if (++follow.startCount >= 3) {
        follow.startCount = 0; follow.decCount = 0; follow.key = null; follow.count = 0; follow.synced = true;
        newGame(E.clonePos(start)); setStageStart(S.start); setVStatus('Standard opening on screen, following ✔', 'ok'); return;
      }
    } else follow.startCount = 0;
  }
  if (dec && (vision.visibleScore === undefined || vision.visibleScore >= 0.42)) {
    const hk = h => [2, 3, 4].map(t => (h && h[t]) || 0).join('');
    const decKey = dec.cells.join(',') + '|' + hk(dec.hands[0]) + hk(dec.hands[1]);
    const curKey = p.cells.join(',') + '|' + hk(p.hands[0]) + hk(p.hands[1]);
    const gap = best.score - dec.cost;
    const handsOff = hk(dec.hands[0]) + hk(dec.hands[1]) !== hk(p.hands[0]) + hk(p.hands[1]) && best.cells.join(',') === dec.cells.join(',');
    if (decKey !== curKey && (gap > (over ? 2 : Math.max(6, 0.3 * dec.cost)) || handsOff)) {
      if (decKey === follow.decKey) follow.decCount++; else { follow.decKey = decKey; follow.decCount = 1; }
      if (follow.decCount >= (handsOff ? 6 : follow.synced ? 4 : 3)) {
        const wasNewGame = over || !follow.synced;
        follow.decCount = 0; follow.key = null; follow.count = 0; follow.synced = true;
        // the normal opening fits about as well? then it's that (reading is never perfect)
        const noHands = hk(dec.hands[0]) + hk(dec.hands[1]) === '000000';
        if (noHands && vision.scoreBoard(start.cells, r) <= dec.cost + 4) newGame();
        else newGame({ W: S.W, H: S.H, cells: dec.cells, hands: [{ ...dec.hands[0] }, { ...dec.hands[1] }], stm: 1 });
        if (wasNewGame) setStageStart(S.start);
        setVStatus(over ? 'New game read from the screen ✔' : 'Re-synced with the screen ✔ (position read from the board and recruits)', 'ok');
        return;
      }
    } else follow.decCount = 0;
    if (!follow.synced) {   // just started: wait until our position is confirmed by the screen
      if (best === stay && gap <= Math.max(6, 0.3 * dec.cost)) { if (++follow.syncCount >= 3) { follow.synced = true; setVStatus('In sync with the screen ✔', 'ok'); } }
      else follow.syncCount = 0;
      if (!follow.synced) { setVStatus('Reading the position on screen…', ''); return; }
    }
  }
  const clear = !best.moves.length || ((stay.score - best.score) > unit && (!second || second.score - best.score > 0.25 * unit));
  const k = clear ? best.k : null;
  if (k && k === follow.key) follow.count++; else { follow.key = k; follow.count = k ? 1 : 0; }
  if (!k) {
    // unsure for a long time: offer to take the camera's reading as the position
    if (++follow.unsure >= 12) { pendingRead = dec ? dec.cells : r.cells; pendingHands = dec ? dec.hands : null; $('acceptReadBtn').hidden = false; setVStatus('Not sure what happened on screen. Click "Use read board" to take what the camera reads.', 'warn'); }
    else if (follow.unsure > 3) setVStatus('Reading… (not sure yet)', '');
    return;
  }
  follow.unsure = 0;
  if (!best.moves.length) {
    if (follow.count >= 2) { setVStatus(blank ? 'Reading the position from the screen…' : over ? 'Game over. Waiting for the next game…' : 'In sync with the screen ✔', 'ok'); $('acceptReadBtn').hidden = true; }
    return;
  }
  if (follow.count < 3) return;                          // same answer on 3 reads in a row (~1 s)
  follow.key = null; follow.count = 0; $('acceptReadBtn').hidden = true;
  const strs = best.moves.map(m => { const s = E.moveStr(currentPos(), m); playMove(m); return s; });
  setVStatus('Seen on screen: ' + strs.join(', then '), 'ok');
}

// ---------------- custom layout ----------------
// Pauses screen reading (followTick only runs in 'play' mode) so the board can be set up by hand.
// Cancel goes back to the screen and replaces the board with what's detected there.
const PALETTE = ['move', 'erase', 1, 2, 3, 4, 5, -1, -2, -3, -4, -5];
function renderEditUI() {
  const on = S.mode === 'edit';
  $('editBar').hidden = !on; $('customBtn').hidden = on;
  $('boardPanel').classList.toggle('editing', on);
  if (!on) return;
  $('palette').innerHTML = PALETTE.map(b => {
    const cls = b === S.brush ? ' on' : '';
    if (b === 'move') return `<div class="hp tool${cls}" data-brush="move" title="Move a piece (legal moves are played)">✋</div>`;
    if (b === 'erase') return `<div class="hp erase${cls}" data-brush="erase" title="Clear a tile">🧽</div><span class="sep"></span>`;
    const t = Math.abs(b), side = b > 0 ? 1 : -1;
    return `<div class="hp ${side > 0 ? 'A' : 'B'}${t === 5 ? ' gold' : ''}${cls}" data-brush="${b}" title="${side > 0 ? 'Blue' : 'Orange'} ${NAME[t]}">${pieceIcon(t, side, 38)}</div>` + (b === 5 ? '<span class="sep"></span>' : '');
  }).join('');
  const stm = currentPos().stm;
  $('stmSeg').querySelectorAll('button').forEach(b => b.classList.toggle('on', +b.dataset.stm === stm));
}
function setEditPos(q) { S.start = q; S.moves = []; S.cursor = 0; S.sel = null; S.hoverLine = -1; saveGame(); renderAll(); renderEditUI(); pump(); }
function startCustom() {
  S.mode = 'edit'; S.brush = 'move'; S.sel = null;
  follow.key = null; follow.count = 0; follow.unsure = 0; follow.decCount = 0; $('acceptReadBtn').hidden = true;
  if (isBlank(currentPos())) setEditPos(standardStart(S.W, S.H));
  renderEditUI(); renderAll(); pump();
  setVStatus('⏸ Screen reading paused (custom layout). Press Cancel under the board to go back to the screen.', 'warn');
}
function stopCustom(readScreen) {
  S.mode = 'play'; S.sel = null;
  follow.key = null; follow.count = 0; follow.unsure = 0; follow.decCount = 0; follow.startCount = 0; follow.avg = null;
  renderEditUI();
  if (readScreen) {
    if (vision.Hm && readBoardNow()) { follow.synced = false; follow.syncCount = 0; }   // following double-checks the read
    else {
      newGame(emptyStart()); follow.synced = false; follow.syncCount = 0;
      setVStatus(vision.Hm ? 'Back to the screen. Reading the position…' : 'Back to the screen. Share the screen to read the position.', 'ok');
    }
  }
  renderAll(); pump();
}
$('customBtn').onclick = startCustom;
$('editCancel').onclick = () => stopCustom(true);
$('editStd').onclick = () => setEditPos(standardStart(S.W, S.H));
$('editClear').onclick = () => setEditPos(E.emptyPos(S.W, S.H));
$('stmSeg').onclick = e => { const b = e.target.closest('[data-stm]'); if (!b) return; const q = E.clonePos(currentPos()); q.stm = +b.dataset.stm; setEditPos(q); };
$('palette').onclick = e => { const b = e.target.closest('[data-brush]'); if (!b) return; const v = b.dataset.brush; S.brush = /^-?\d+$/.test(v) ? +v : v; S.sel = null; renderEditUI(); renderBoard(); };
function boardSq(e) {
  const svg = $('board'), r = svg.getBoundingClientRect(), vb = svg.viewBox.baseVal;
  const x = (e.clientX - r.left) / r.width * vb.width, y = (e.clientY - r.top) / r.height * vb.height;
  const c = Math.floor((x - ML) / CS), row = Math.floor((y - MT) / CS);
  return c >= 0 && c < S.W && row >= 0 && row < S.H ? row * S.W + c : -1;
}
$('board').addEventListener('click', e => {
  if (S.mode !== 'edit') return;
  const sq = boardSq(e); if (sq < 0) { if (S.sel) { S.sel = null; renderAll(); } return; }
  const p = currentPos(), q = E.clonePos(p);
  if (S.brush === 'erase') { if (q.cells[sq]) { q.cells[sq] = 0; setEditPos(q); } return; }
  if (typeof S.brush === 'number') {
    const v = S.brush;
    if (Math.abs(v) === 1) q.cells = q.cells.map(x => x === v ? 0 : x);   // one leader per side: move it
    q.cells[sq] = v; setEditPos(q); return;
  }
  // move tool
  if (S.sel) {
    const legal = E.legalMoves(p);
    if (S.sel.drop) {
      const m = ((100 + S.sel.drop) << 8) | sq;
      if (legal.includes(m) && !gameStatus(S.cursor)) { playMove(m); renderEditUI(); }
      else { S.sel = null; renderAll(); }
      return;
    }
    const from = S.sel.sq;
    if (from === sq) { S.sel = null; renderAll(); return; }
    const m = (from << 8) | sq;
    if (legal.includes(m) && !gameStatus(S.cursor)) { playMove(m); renderEditUI(); return; }
    [q.cells[sq], q.cells[from]] = [q.cells[from], q.cells[sq]]; setEditPos(q); return;   // not a legal move: just relocate it (swap if taken)
  }
  if (p.cells[sq]) { S.sel = { sq }; renderAll(); }
});
$('board').addEventListener('contextmenu', e => {
  if (S.mode !== 'edit') return;
  e.preventDefault();
  const sq = boardSq(e); if (sq < 0) return;
  const q = E.clonePos(currentPos()); if (q.cells[sq]) { q.cells[sq] = 0; setEditPos(q); }
});
for (const id of ['handA', 'handB']) $(id).addEventListener('click', e => {
  if (S.mode !== 'edit') return;
  const hp = e.target.closest('.hp'); if (!hp) return;
  const side = +hp.dataset.side, t = +hp.dataset.t, hi = side === 1 ? 0 : 1, pm = e.target.closest('[data-pm]');
  if (pm) { const q = E.clonePos(currentPos()); q.hands[hi][t] = Math.max(0, Math.min(2, (q.hands[hi][t] || 0) + +pm.dataset.pm)); setEditPos(q); return; }
  const p = currentPos();
  if (p.stm === side && p.hands[hi][t] > 0) { S.brush = 'move'; S.sel = S.sel && S.sel.drop === t ? null : { drop: t }; renderEditUI(); renderAll(); }
});

// ---------------- boot ----------------
S.timeMs = +(localStorage.getItem('puka.time') || 1500); $('timeSel').value = String(S.timeMs);
S.avoidDraw = $('avoidDrawChk').checked = localStorage.getItem('puka.avoidDraw') === '1';
if (!restoreGame()) { S.start = emptyStart(); }
S.mode = 'play'; S.sel = null; renderEditUI();
$('sizeSel').value = S.W === 4 && S.H === 3 ? '4x3' : S.W === 4 && S.H === 4 ? '4x4' : 'custom';
$('customSize').hidden = $('sizeSel').value !== 'custom';
$('colsIn').value = S.W; $('rowsIn').value = S.H;
vision.loadCorners();
vision.track = $('trackChk').checked = localStorage.getItem('puka.track') !== '0';
$('followChk').checked = localStorage.getItem('puka.follow') !== '0';
makeWorker();
renderAll();
pump();

