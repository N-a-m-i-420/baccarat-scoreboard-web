/* ============================================================
   Baccarat Scoreboard — core logic
   Standalone PWA. No network calls, no analytics, no accounts.
   ============================================================ */

'use strict';

const STORE_KEY = 'baccarat-scoreboard/v1';
const ROWS = 6;              // every road is 6 rows tall
const MAX_SHOES = 40;        // keep localStorage small
const HAND_NAMES = { B: 'Banker', P: 'Player', T: 'Tie' };

// CI stamps this with the build number so you can tell which APK is installed.
// Shown in the menu; never used for logic.
const APP_BUILD = 'dev';

const DEFAULT_SETTINGS = { sound: true, haptics: true };

let state = loadState();
const ui = {
  mods: { bp: false, pp: false, nat: false },
  toastTimer: null,
  audio: null,
  clips: {}
};

/* ---------------- persistence ---------------- */

function defaultState() {
  return { shoes: [], activeId: null, settings: Object.assign({}, DEFAULT_SETTINGS) };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.shoes)) return defaultState();
    parsed.settings = Object.assign({}, DEFAULT_SETTINGS, parsed.settings || {});
    return parsed;
  } catch (err) {
    return defaultState();
  }
}

function saveState() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch (err) { /* private mode / quota — app keeps working in memory */ }
}

function makeShoe() {
  const id = 'shoe-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  return { id, startedAt: Date.now(), hands: [] };
}

function activeShoe() {
  let shoe = state.shoes.find((s) => s.id === state.activeId);
  if (!shoe) {
    shoe = makeShoe();
    state.shoes.unshift(shoe);
    state.activeId = shoe.id;
    saveState();
  }
  return shoe;
}

/* ---------------- roads ---------------- */

/**
 * The road engine (Big Road, Big Eye Boy, Small Road, Cockroach Pig and the
 * predictor) lives in roads.js so it can be unit-tested outside the browser:
 *   node tools/test-roads.js
 */
const cellAt = (road, r, c) => road.cells.get(r + ':' + c);

function computeStats(hands) {
  const s = { B: 0, P: 0, T: 0, bp: 0, pp: 0, nat: 0, total: hands.length };
  for (const h of hands) {
    s[h.o] += 1;
    if (h.bp) s.bp += 1;
    if (h.pp) s.pp += 1;
    if (h.nat) s.nat += 1;
  }
  return s;
}

/* ---------------- rendering ---------------- */

const $ = (id) => document.getElementById(id);

function cellEl(r, c, inner, attrs) {
  const d = document.createElement('div');
  d.className = 'gc';
  d.style.gridRow = String(r + 1);
  d.style.gridColumn = String(c + 1);
  if (inner) d.innerHTML = inner;
  if (attrs) {
    Object.keys(attrs).forEach((k) => d.setAttribute(k, attrs[k]));
  }
  return d;
}

function tieSlashes(n) {
  const count = Math.min(n, 3);
  let out = '';
  for (let i = 1; i <= count; i += 1) out += `<i class="slash${i > 1 ? ' s' + i : ''}"></i>`;
  return out;
}

/* Cell contents live in one place so the board and the enlarged card draw the
   identical marks. */
function beadInner(hand) {
  if (!hand) return '';
  let inner = `<span class="mk ${hand.o.toLowerCase()}"></span>`;
  if (hand.bp) inner += '<i class="corner bp"></i>';
  if (hand.pp) inner += '<i class="corner pp"></i>';
  if (hand.nat) inner += '<i class="corner nat"></i>';
  return inner;
}

function bigInner(entry) {
  if (!entry) return '';
  let inner = `<span class="mk ${entry.side.toLowerCase()}"></span>`;
  if (entry.hand && typeof entry.hand.v === 'number') inner += '<b class="cval">' + entry.hand.v + '</b>';
  if (entry.ties) inner += tieSlashes(entry.ties);
  if (entry.hand && entry.hand.bp) inner += '<i class="corner bp"></i>';
  if (entry.hand && entry.hand.pp) inner += '<i class="corner pp"></i>';
  if (entry.hand && entry.hand.nat) inner += '<i class="corner nat"></i>';
  return inner;
}

function derivedInner(entry) {
  if (!entry) return '';
  return `<span class="mk ${entry.m === 'R' ? 'mark-red' : 'mark-blue'}"></span>`;
}

/**
 * Board sizing. The rail (bead plate + predictor) and the big road share the top
 * row; the derived roads get the bottom row. Everything is measured from the
 * live DOM so no panel ends up with dead beige space and the big road always
 * shows ~20 columns instead of scrolling straight away.
 */
const MIN_BIG_CELL = 22;
const MAX_BIG_CELL = 72;
const TARGET_BIG_COLS = 20;
const MIN_PRED_H = 66;   // the predictor needs room for 3 mark rows + headers

function headHeight(sel) {
  const el = document.querySelector(sel + ' .panel-head');
  return el ? Math.round(el.getBoundingClientRect().height) : 17;
}

function layoutBoard(hands, road, lays) {
  const board = $('page-board');
  const GAP = 6;
  const H = Math.max(120, board.clientHeight - 6);       // padding-top only
  const bigW = Math.max(80, $('big-scroll').clientWidth);
  const beadW = Math.max(40, $('bead-scroll').clientWidth);
  const derW = Math.max(60, $('beb-scroll').clientWidth);
  const hBig = headHeight('#p-big');
  const hDer = headHeight('#p-beb');
  const hBead = headHeight('#p-bead');

  // big road: ~TARGET_BIG_COLS columns across, but never so tall that the
  // derived row is squeezed out
  const byWidth = Math.round(bigW / TARGET_BIG_COLS);
  const byHeight = Math.floor((H - GAP - hDer - 14 * 6) / 6);
  const bigCell = Math.max(MIN_BIG_CELL, Math.min(MAX_BIG_CELL, byWidth, byHeight));
  const bigH = hBig + bigCell * 6;

  // derived roads get whatever is left, capped so the marks stay sane
  const derH = Math.max(60, H - GAP - bigH);
  const miniCell = Math.max(8, Math.min(56, Math.floor((derH - hDer - 1) / 6)));
  const derContent = Math.max(lays.beb.colCount, lays.small.colCount, lays.cock.colCount);
  const derCols = Math.max(derContent + 1, Math.ceil(derW / miniCell));

  // bead plate: 6 rows, as many columns as the shoe needs, never taller than the
  // rail minus a usable predictor
  const beadNeeded = Math.max(1, Math.ceil(hands.length / ROWS));
  const beadCell = Math.max(6, Math.min(
    Math.floor((bigH - GAP - hBead - MIN_PRED_H) / 6),
    Math.floor(beadW / beadNeeded),
    44
  ));
  const beadCols = Math.max(beadNeeded, Math.floor(beadW / beadCell));

  const beadH = hBead + beadCell * 6 + 2;
  board.style.gridTemplateRows = bigH + 'px minmax(0, 1fr)';
  $('p-bead').style.height = beadH + 'px';

  // predictor marks scale to the row height that is actually left over, so they
  // never spill out of their chips on a short screen
  const predH = Math.max(46, bigH - GAP - beadH);
  const predInner = Math.max(28, predH - headHeight('#p-pred') - 5);
  const rowH = (predInner - 20) / 3;
  const sym = Math.max(7, Math.min(28, Math.floor(rowH * 0.92)));
  document.documentElement.style.setProperty('--pred-sym', sym + 'px');

  return {
    bigH,
    big: { cell: bigCell, cols: Math.max(road.colCount + 1, Math.ceil(bigW / bigCell)) },
    bead: { cell: beadCell, cols: beadCols, rows: ROWS },
    mini: { cell: miniCell, cols: derCols }
  };
}

function applyCellVars(cells) {
  const root = document.documentElement.style;
  root.setProperty('--cell', cells.big + 'px');
  root.setProperty('--bead', cells.bead + 'px');
  root.setProperty('--mini', cells.mini + 'px');
}

function renderBead(hands, fit) {
  const grid = $('bead');
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let c = 0; c < fit.cols; c += 1) {
    for (let r = 0; r < fit.rows; r += 1) {
      frag.appendChild(cellEl(r, c, beadInner(hands[c * ROWS + r])));
    }
  }
  grid.appendChild(frag);
  $('bead-meta').textContent = hands.length ? String(hands.length) : '';
}

function renderBigRoad(road, cols) {
  const grid = $('bigroad');
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < ROWS; r += 1) {
      frag.appendChild(cellEl(r, c, bigInner(cellAt(road, r, c))));
    }
  }
  grid.appendChild(frag);
  $('big-meta').textContent = road.colCount ? road.columns.length + ' col' : '';
}

function renderDerived(id, laid, cols) {
  const grid = $(id);
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < ROWS; r += 1) {
      frag.appendChild(cellEl(r, c, derivedInner(laid.cells.get(r + ':' + c))));
    }
  }
  grid.appendChild(frag);
}

/**
 * Predictor board: what each derived road would print if the very next hand
 * were a Banker win (left) or a Player win (right). Red = that road would show
 * a repeat, blue = it would show a break. Same engine, one hand ahead.
 */
const PRED_ROWS = ['beb', 'small', 'cock'];

function predSym(kind, mark) {
  if (!mark) return '<i class="psym none"></i>';
  return '<i class="psym ' + kind + ' ' + (mark === 'R' ? 'r' : 'b') + '"></i>';
}

function renderPredictor(pred) {
  let bReds = 0;
  let pReds = 0;
  let known = 0;

  PRED_ROWS.forEach((row) => {
    const b = pred.B[row];
    const p = pred.P[row];
    $('pred-' + row + '-b').innerHTML = predSym(row, b);
    $('pred-' + row + '-p').innerHTML = predSym(row, p);
    if (b || p) known += 1;
    if (b === 'R') bReds += 1;
    if (p === 'R') pReds += 1;
  });

  const foot = $('pred-foot');
  if (!known) {
    foot.className = 'pred-foot dim';
    foot.textContent = 'Needs more columns';
    $('pred-meta').textContent = '';
    return;
  }
  foot.className = 'pred-foot';
  foot.innerHTML =
    '<span class="' + (bReds >= pReds ? 'lead' : '') + '">B&nbsp;' + bReds + '</span>' +
    '<span class="sep">&middot;</span>' +
    '<span class="' + (pReds > bReds ? 'lead' : '') + '">P&nbsp;' + pReds + '</span>';
  foot.title = 'Derived roads that would show a repeat: ' + bReds + ' if Banker, ' + pReds + ' if Player';
  $('pred-meta').textContent = known + '/3';
}

function renderStats(stats) {
  $('st-b').textContent = stats.B;
  $('st-p').textContent = stats.P;
  $('st-t').textContent = stats.T;
  $('st-bp').textContent = stats.bp;
  $('st-pp').textContent = stats.pp;
  $('st-nat').textContent = stats.nat;
  $('st-game').textContent = stats.total;
}

function scrollToEnd(id, cell, contentCols) {
  const box = $(id);
  if (!box) return;
  const max = box.scrollWidth - box.clientWidth;
  if (max <= 0) { box.scrollLeft = 0; return; }
  // land on the newest mark, not on the empty filler columns that pad the panel
  const want = contentCols && cell ? contentCols * cell - box.clientWidth + cell : max;
  const target = Math.max(0, Math.min(max, want));
  // snap to a column boundary so the newest cell sits flush instead of half-cut
  box.scrollLeft = cell ? Math.min(max, Math.ceil(target / cell) * cell) : target;
}

function render(opts = {}) {
  const shoe = activeShoe();
  const hands = shoe.hands;
  const road = Roads.buildRoad(hands);
  const stats = computeStats(hands);

  const lays = {
    beb: Roads.layoutMarks(Roads.derivedMarks(road, 1)),
    small: Roads.layoutMarks(Roads.derivedMarks(road, 2)),
    cock: Roads.layoutMarks(Roads.derivedMarks(road, 3))
  };
  const lay = layoutBoard(hands, road, lays);

  applyCellVars({ big: lay.big.cell, bead: lay.bead.cell, mini: lay.mini.cell });

  renderBead(hands, lay.bead);
  renderBigRoad(road, lay.big.cols);
  renderPredictor(Roads.predictor(road));
  renderDerived('beb', lays.beb, lay.mini.cols);
  renderDerived('smallroad', lays.small, lay.mini.cols);
  renderDerived('cockroad', lays.cock, lay.mini.cols);
  renderStats(stats);
  renderEntryState(stats);
  const trendLay = renderTrend(hands, road);

  $('btn-undo').disabled = hands.length === 0;
  $('e-undo').disabled = hands.length === 0;

  requestAnimationFrame(() => {
    scrollToEnd('big-scroll', lay.big.cell, road.columns.length);
    scrollToEnd('big2-scroll', trendLay.cell, trendLay.content);
    scrollToEnd('beb-scroll', lay.mini.cell, lays.beb.colCount);
    scrollToEnd('small-scroll', lay.mini.cell, lays.small.colCount);
    scrollToEnd('cock-scroll', lay.mini.cell, lays.cock.colCount);
  });

  if (opts.flash) {
    const el = document.querySelector('.pad.pad-' + opts.flash.toLowerCase());
    if (el) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
  }
}

function previewLabel() {
  const parts = [];
  if (ui.mods.bp) parts.push('Banker Pair');
  if (ui.mods.pp) parts.push('Player Pair');
  if (ui.mods.nat) parts.push('Natural');
  return parts.length ? parts.join(' + ') : 'Banker / Player / Tie';
}

function renderEntryState(stats) {
  $('e-game').textContent = stats.total + 1;
  $('o-b').textContent = stats.B;
  $('o-p').textContent = stats.P;
  $('o-t').textContent = stats.T;
  $('e-preview').textContent = 'Next hand: ' + previewLabel();
  document.querySelectorAll('.mod').forEach((btn) => {
    btn.setAttribute('aria-pressed', ui.mods[btn.dataset.mod] ? 'true' : 'false');
  });

  const shoe = activeShoe();
  const last = shoe.hands[shoe.hands.length - 1];
  if (!last) {
    $('e-last').textContent = 'Last hand: —';
  } else {
    const tags = [];
    if (typeof last.v === 'number') tags.push('value ' + last.v);
    if (last.bp) tags.push('B pair');
    if (last.pp) tags.push('P pair');
    if (last.nat) tags.push('natural');
    $('e-last').textContent = 'Last hand: ' + HAND_NAMES[last.o] + (tags.length ? ' · ' + tags.join(' · ') : '');
  }
}

/* ---------------- running total chart ----------------
   One point per hand. A Banker win steps the line up one, a Player win steps it
   down one, and a Tie steps right without moving — the way a trend (derby) board
   at the table reads. The y scale is whole numbers symmetric around zero, so the
   zero line always sits in the middle no matter how lopsided the shoe is. */

const NET_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
const NET_COLOR = {
  b: '#cf3127',
  p: '#1d5fa8',
  t: '#1f8a4c',
  ink: '#2b2117',
  soft: '#6d5b44',
  grid: 'rgba(43, 33, 23, .13)',
  zero: 'rgba(43, 33, 23, .42)'
};

function netSeries(hands) {
  const pts = [{ i: 0, net: 0, o: null }];
  let net = 0;
  hands.forEach((h, i) => {
    if (h.o === 'B') net += 1;
    else if (h.o === 'P') net -= 1;
    pts.push({ i: i + 1, net: net, o: h.o });
  });
  return pts;
}

function netLabel(v) {
  return v > 0 ? '+' + v : String(v);
}

function netStep(range) {
  if (range <= 12) return 1;
  if (range <= 24) return 2;
  if (range <= 60) return 5;
  if (range <= 120) return 10;
  return 20;
}

/**
 * Draws the running-total line into `canvas` and returns { net, top, bot, n }.
 * Everything is measured from the canvas box, so the same function serves the
 * half-height board panel and the full-screen enlarged card.
 */
function drawNetChart(canvas, hands) {
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const W = Math.max(48, Math.round(rect.width));
  const H = Math.max(40, Math.round(rect.height));
  const dpr = Math.min(2.5, window.devicePixelRatio || 1);
  const pxW = Math.round(W * dpr);
  const pxH = Math.round(H * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  const pts = netSeries(hands);
  const n = hands.length;

  let lo = 0;
  let hi = 0;
  pts.forEach((p) => {
    if (p.net < lo) lo = p.net;
    if (p.net > hi) hi = p.net;
  });
  // at least +-2 so an empty or one-sided shoe still shows a readable scale
  const span = Math.max(2, hi, -lo);
  const top = span;
  const bot = -span;

  const F = Math.max(8, Math.min(14, Math.round(H * 0.085)));
  const padL = Math.round(F * 2.3) + 8;
  const padR = 10;
  const padT = Math.round(F * 0.75);
  const padB = Math.round(F * 1.6);
  const x0 = padL;
  const x1 = Math.max(padL + 12, W - padR);
  const y0 = padT;
  const y1 = Math.max(padT + 12, H - padB);
  const xAt = (i) => (n === 0 ? x0 : x0 + (i / n) * (x1 - x0));
  const yAt = (v) => y0 + ((top - v) / (top - bot)) * (y1 - y0);

  g.font = F + 'px ' + NET_FONT;

  // horizontal guide per whole unit, with the zero line heavier
  const step = netStep(top - bot);
  g.textAlign = 'right';
  g.textBaseline = 'middle';
  for (let v = bot; v <= top; v += step) {
    const y = Math.round(yAt(v)) + 0.5;
    g.strokeStyle = v === 0 ? NET_COLOR.zero : NET_COLOR.grid;
    g.lineWidth = v === 0 ? 1.4 : 1;
    g.beginPath();
    g.moveTo(x0, y);
    g.lineTo(x1, y);
    g.stroke();
    g.fillStyle = v === 0 ? NET_COLOR.ink : NET_COLOR.soft;
    g.fillText(netLabel(v), x0 - 5, y);
  }

  // the line, one coloured step per hand: red up, blue down, green flat
  g.lineWidth = Math.max(1.5, Math.min(3.4, H * 0.022));
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (let i = 1; i <= n; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    g.strokeStyle = b.o === 'B' ? NET_COLOR.b : b.o === 'P' ? NET_COLOR.p : NET_COLOR.t;
    g.beginPath();
    g.moveTo(xAt(a.i), yAt(a.net));
    g.lineTo(xAt(b.i), yAt(b.net));
    g.stroke();
  }

  // a dot per hand, dropped once they would smear together
  const gap = n ? (x1 - x0) / n : 0;
  if (gap >= 5.5) {
    const r = Math.max(1.6, Math.min(3.4, gap * 0.3));
    g.fillStyle = NET_COLOR.ink;
    g.beginPath();
    g.arc(xAt(0), yAt(0), r * 0.85, 0, Math.PI * 2);
    g.fill();
    for (let i = 1; i <= n; i += 1) {
      g.fillStyle = pts[i].o === 'B' ? NET_COLOR.b : pts[i].o === 'P' ? NET_COLOR.p : NET_COLOR.t;
      g.beginPath();
      g.arc(xAt(i), yAt(pts[i].net), r, 0, Math.PI * 2);
      g.fill();
    }
  }

  // hand numbers along the bottom
  g.textAlign = 'center';
  g.textBaseline = 'top';
  g.fillStyle = NET_COLOR.soft;
  const every = n <= 10 ? 1 : n <= 30 ? 5 : n <= 60 ? 10 : Math.ceil(n / 18);
  for (let i = every; i <= n; i += every) {
    g.fillText(String(i), xAt(i), y1 + 3);
  }

  if (!n) {
    g.fillStyle = NET_COLOR.soft;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('Record hands to draw the line', (x0 + x1) / 2, (y0 + y1) / 2);
  }

  return { net: pts[n].net, top, bot, n };
}

/** Big road + chart on page two. Sized from the live boxes like layoutBoard. */
function layoutTrend(road) {
  const sc = $('big2-scroll');
  const W = Math.max(60, sc.clientWidth);
  const H = Math.max(36, sc.clientHeight);
  const TARGET = 16;
  const cell = Math.max(8, Math.min(64, Math.floor(Math.min((H - 2) / ROWS, W / TARGET))));
  const cols = Math.max(road.columns.length + 1, Math.ceil(W / cell));
  const grid = $('bigroad2');
  grid.innerHTML = '';
  grid.style.gridAutoRows = cell + 'px';
  grid.style.gridAutoColumns = cell + 'px';
  grid.style.fontSize = cell + 'px';
  const frag = document.createDocumentFragment();
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < ROWS; r += 1) frag.appendChild(cellEl(r, c, bigInner(cellAt(road, r, c))));
  }
  grid.appendChild(frag);
  $('big2-meta').textContent = road.columns.length ? road.columns.length + ' col' : '';
  return { cell, content: road.columns.length };
}

function renderTrend(hands, road) {
  const lay = layoutTrend(road);
  const sum = drawNetChart($('net-canvas'), hands);
  const meta = $('net-meta');
  if (sum) {
    meta.textContent = netLabel(sum.net);
    meta.classList.toggle('neg', sum.net < 0);
    meta.classList.toggle('pos', sum.net > 0);
  }
  return lay;
}

/* ---------------- page switching ----------------
   Page 0 is the scoreboard, page 1 is big road + running total. Page 1 sits to
   the left of page 0, so dragging the scoreboard right reveals it. */

const pages = { idx: 0 };

function setPage(i, animate) {
  pages.idx = i === 1 ? 1 : 0;
  const track = $('pages');
  if (animate === false) track.classList.add('no-anim');
  track.classList.toggle('at-trend', pages.idx === 1);
  if (animate === false) {
    void track.offsetWidth;
    track.classList.remove('no-anim');
  }
  const btn = $('btn-pages');
  if (btn) {
    // the label always names the page the button takes you to
    btn.textContent = pages.idx === 1 ? 'Board' : 'Chart';
    btn.setAttribute('aria-label',
      pages.idx === 1 ? 'Back to the scoreboard' : 'Show the running total chart');
  }
  if (pages.idx === 1) {
    requestAnimationFrame(() => {
      const road = Roads.buildRoad(activeShoe().hands);
      const lay = layoutTrend(road);
      drawNetChart($('net-canvas'), activeShoe().hands);
      scrollToEnd('big2-scroll', lay.cell, lay.content);
    });
  }
}

function bindPages() {
  const btn = $('btn-pages');
  if (btn) btn.addEventListener('click', () => setPage(pages.idx === 1 ? 0 : 1, true));

  const board = $('board');
  let down = null;

  board.addEventListener('pointerdown', (ev) => {
    down = null;
    if (zoom.open || ev.button > 0) return;
    down = { x: ev.clientX, y: ev.clientY, target: ev.target };
  }, true);

  board.addEventListener('pointerup', (ev) => {
    if (!down) return;
    const d = down;
    down = null;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (adx < 56 || adx < ady * 1.2) return;

    // A horizontal drag a road can still absorb belongs to that road; the page
    // only moves once the grid has nothing left to scroll that way.
    const scroller = d.target.closest && d.target.closest('.scrollx');
    if (scroller) {
      const max = scroller.scrollWidth - scroller.clientWidth;
      if (max > 1) {
        const atStart = scroller.scrollLeft <= 1;
        const atEnd = scroller.scrollLeft >= max - 1;
        if (dx > 0 && !atStart) return;
        if (dx < 0 && !atEnd) return;
      }
    }

    setPage(dx > 0 ? 1 : 0, true);
  }, true);

  board.addEventListener('pointercancel', () => { down = null; });
}

/* ---------------- enlarged card (zoom) ----------------
   Tapping any board card opens it full-screen, sized so the whole chart is
   visible at once: the cell size is solved from the content's own column and
   row count rather than a fixed grid. Swipe left/right for the next card,
   swipe up/down (or the X) to close. Every bead in the enlarged bead plate is
   a button that edits that hand in place, so a wrong result in the middle of
   the shoe can be corrected without touching the hands around it. */

const ZOOM_CARDS = [
  { key: 'bead', title: 'Bead Plate' },
  { key: 'pred', title: 'Predictor' },
  { key: 'big', title: 'Big Road' },
  { key: 'net', title: 'Running Total' },
  { key: 'beb', title: 'Big Eye Boy' },
  { key: 'small', title: 'Small Road' },
  { key: 'cock', title: 'Cockroach Pig' }
];

const PANEL_KEYS = {
  'p-bead': 'bead',
  'p-pred': 'pred',
  'p-big': 'big',
  'p-big2': 'big',
  'p-net': 'net',
  'p-beb': 'beb',
  'p-small': 'small',
  'p-cock': 'cock'
};

const zoom = { open: false, idx: 0, edit: -1 };

function zoomCard() {
  return ZOOM_CARDS[zoom.idx] || ZOOM_CARDS[0];
}

function openZoom(key) {
  const i = ZOOM_CARDS.findIndex((c) => c.key === key);
  zoom.idx = i < 0 ? 0 : i;
  zoom.open = true;
  hideBeadEditor();
  $('zoom').hidden = false;
  renderZoom();
  // the header and dots settle a hair after the first paint; re-fit once so the
  // chart never ends up a pixel taller than its panel
  requestAnimationFrame(() => { if (zoom.open) renderZoom(); });
  haptic();
}

function closeZoom() {
  if (!zoom.open) return;
  zoom.open = false;
  hideBeadEditor();
  $('zoom').hidden = true;
}

function pageZoom(dir) {
  if (!zoom.open) return;
  const n = ZOOM_CARDS.length;
  zoom.idx = (zoom.idx + dir + n) % n;
  hideBeadEditor();
  renderZoom();
  haptic();
}

function fillZoomHead(meta) {
  $('z-meta').textContent = meta;
}

function zoomGrid(kind, cols, rows, cell, innerAt) {
  const grid = document.createElement('div');
  grid.className = 'grid zgrid';
  grid.dataset.kind = kind;
  grid.style.gridAutoRows = cell + 'px';
  grid.style.gridAutoColumns = cell + 'px';
  grid.style.fontSize = cell + 'px';     // .cval scales from the cell
  const frag = document.createDocumentFragment();
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < rows; r += 1) frag.appendChild(innerAt(r, c, cell));
  }
  grid.appendChild(frag);
  return grid;
}

/** Enlarged predictor: same three rows, two outcome columns, drawn at size. */
function buildZoomPredictor(pred) {
  const wrap = document.createElement('div');
  wrap.className = 'zpred';
  let known = 0;
  let bReds = 0;
  let pReds = 0;

  const head = (txt, cls) => {
    const el = document.createElement('div');
    el.className = 'zpred-head ' + cls;
    el.textContent = txt;
    return el;
  };
  const cell = (kind, mark) => {
    const el = document.createElement('div');
    el.className = 'zpred-cell';
    el.innerHTML = predSym(kind, mark);
    return el;
  };

  wrap.appendChild(head('Banker', 'b'));
  wrap.appendChild(head('Player', 'p'));

  PRED_ROWS.forEach((row) => {
    const b = pred.B[row];
    const p = pred.P[row];
    if (b || p) known += 1;
    if (b === 'R') bReds += 1;
    if (p === 'R') pReds += 1;
    wrap.appendChild(cell(row, b));
    wrap.appendChild(cell(row, p));
  });

  fillZoomHead(known ? bReds + ' banker · ' + pReds + ' player' : 'needs more columns');
  return wrap;
}

function renderZoom() {
  if (!zoom.open) return;
  const card = zoomCard();
  const body = $('z-body');
  const hands = activeShoe().hands;
  const road = Roads.buildRoad(hands);
  const W = Math.max(80, body.clientWidth || (window.innerWidth - 20));
  const H = Math.max(60, body.clientHeight || (window.innerHeight - 70));

  $('z-title').textContent = card.title;
  body.innerHTML = '';

  // one cell size that fits the complete chart inside the panel; the grid's
  // own 1px border sits outside the cell box, so it is subtracted too
  const fit = (cols, rows) => {
    let cell = Math.min(
      84,
      Math.floor((W - 14) / Math.max(1, cols)),
      Math.floor((H - 14) / Math.max(1, rows))
    );
    while (cell > 3 && (rows * cell + 2 > H || cols * cell + 2 > W)) cell -= 1;
    return Math.max(3, cell);
  };

  if (card.key === 'pred') {
    const el = buildZoomPredictor(Roads.predictor(road));
    el.style.setProperty('--zpred', Math.max(16, Math.min(W / 7, H / 6)) + 'px');
    body.appendChild(el);
  } else if (card.key === 'bead') {
    const cols = Math.max(1, Math.ceil(hands.length / ROWS));
    const cell = fit(cols, ROWS);
    body.appendChild(zoomGrid('bead', cols, ROWS, cell, (r, c) => {
      const index = c * ROWS + r;
      const hand = hands[index];
      const el = cellEl(r, c, beadInner(hand));
      if (hand) {
        el.classList.add('has-hand');
        el.dataset.hand = String(index);
        el.setAttribute('role', 'button');
        el.setAttribute('aria-label',
          'Hand ' + (index + 1) + ', ' + HAND_NAMES[hand.o] + ', tap to edit');
      }
      return el;
    }));
    fillZoomHead(hands.length
      ? hands.length + ' hands · tap a bead to edit'
      : 'no hands yet');
  } else if (card.key === 'big') {
    const cols = Math.max(1, road.columns.length);
    const cell = fit(cols, ROWS);
    body.appendChild(zoomGrid('big', cols, ROWS, cell, (r, c) =>
      cellEl(r, c, bigInner(cellAt(road, r, c)))));
    fillZoomHead(road.columns.length + ' columns · ' + hands.length + ' hands');
  } else if (card.key === 'net') {
    const wrap = document.createElement('div');
    wrap.className = 'znet';
    const cv = document.createElement('canvas');
    cv.setAttribute('aria-label', 'Running total by hand');
    wrap.appendChild(cv);
    body.appendChild(wrap);
    const sum = drawNetChart(cv, hands);
    fillZoomHead(hands.length
      ? hands.length + ' hands · now ' + netLabel(sum.net)
      : 'no hands yet');
  } else {
    const depth = card.key === 'beb' ? 1 : card.key === 'small' ? 2 : 3;
    const laid = Roads.layoutMarks(Roads.derivedMarks(road, depth));
    const cols = Math.max(1, laid.colCount);
    const cell = fit(cols, ROWS);
    body.appendChild(zoomGrid(card.key, cols, ROWS, cell, (r, c) =>
      cellEl(r, c, derivedInner(laid.cells.get(r + ':' + c)))));
    fillZoomHead(laid.colCount + ' marks');
  }

  renderZoomDots();
}

function renderZoomDots() {
  const nav = $('z-dots');
  nav.innerHTML = '';
  ZOOM_CARDS.forEach((card, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'zoom-dot' + (i === zoom.idx ? ' on' : '');
    b.setAttribute('aria-label', card.title);
    b.addEventListener('click', () => {
      zoom.idx = i;
      hideBeadEditor();
      renderZoom();
    });
    nav.appendChild(b);
  });
}

/* ---------------- bead editor ---------------- */

function hideBeadEditor() {
  zoom.edit = -1;
  $('z-edit').hidden = true;
}

function openBeadEditor(index) {
  if (!activeShoe().hands[index]) return;
  zoom.edit = index;
  $('z-edit').hidden = false;
  refreshBeadEditor();
  haptic();
}

function beadTags(hand) {
  const tags = [];
  if (typeof hand.v === 'number') tags.push('value ' + hand.v);
  if (hand.bp) tags.push('B pair');
  if (hand.pp) tags.push('P pair');
  if (hand.nat) tags.push('natural');
  return tags;
}

function refreshBeadEditor() {
  const hand = activeShoe().hands[zoom.edit];
  if (!hand) { hideBeadEditor(); return; }

  const tags = beadTags(hand);
  $('z-edit-title').textContent = 'Hand ' + (zoom.edit + 1) + ' · ' + HAND_NAMES[hand.o] +
    (tags.length ? ' · ' + tags.join(' · ') : '');

  Array.prototype.forEach.call(document.querySelectorAll('#z-edit-out .eo'), (b) => {
    const on = b.dataset.o === hand.o;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });

  const vals = $('z-edit-vals');
  vals.innerHTML = '';
  [null].concat(PAD_VALUES).forEach((v) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'eo val';
    const on = v === null ? typeof hand.v !== 'number' : hand.v === v;
    if (on) b.classList.add('on');
    b.textContent = v === null ? '—' : String(v);
    b.setAttribute('aria-label', v === null ? 'No value' : 'Value ' + v);
    b.addEventListener('click', () => setBeadValue(v));
    vals.appendChild(b);
  });

  Array.prototype.forEach.call(document.querySelectorAll('#z-edit .eo.flag'), (b) => {
    const on = !!hand[b.dataset.f];
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function afterBeadEdit() {
  saveState();
  refreshBeadEditor();
  renderZoom();
  render();
  haptic();
}

function setBeadOutcome(o) {
  const hand = activeShoe().hands[zoom.edit];
  if (!hand || hand.o === o) return;
  playClip(o);
  hand.o = o;
  afterBeadEdit();
}

function setBeadValue(v) {
  const hand = activeShoe().hands[zoom.edit];
  if (!hand) return;
  if (v === null) delete hand.v;
  else hand.v = v;
  afterBeadEdit();
}

function toggleBeadFlag(key) {
  const hand = activeShoe().hands[zoom.edit];
  if (!hand) return;
  hand[key] = hand[key] ? 0 : 1;
  afterBeadEdit();
}

function deleteBead() {
  const shoe = activeShoe();
  const i = zoom.edit;
  if (!shoe.hands[i]) return;
  shoe.hands.splice(i, 1);
  hideBeadEditor();
  saveState();
  renderZoom();
  render();
  flash('Hand ' + (i + 1) + ' deleted');
  haptic();
}

/* ---------------- zoom wiring ---------------- */

function bindZoom() {
  $('z-close').addEventListener('click', closeZoom);

  // Tap a card to enlarge it. A drag (horizontal scroll of a road) or a long
  // press is not a tap, so those still behave normally.
  let tapDown = null;
  window.addEventListener('pointerdown', (ev) => {
    tapDown = null;
    if (zoom.open || ev.button > 0) return;
    const panel = ev.target.closest && ev.target.closest('#board .panel');
    if (!panel) return;
    if (ev.target.closest('button, input, select, textarea, .btn')) return;
    tapDown = { panel: panel, x: ev.clientX, y: ev.clientY, t: Date.now() };
  }, true);

  window.addEventListener('pointerup', (ev) => {
    if (!tapDown) return;
    const d = tapDown;
    tapDown = null;
    const moved = Math.sqrt(Math.pow(ev.clientX - d.x, 2) + Math.pow(ev.clientY - d.y, 2));
    if (moved > 12 || Date.now() - d.t > 800) return;   // scrolled or held
    const key = PANEL_KEYS[d.panel.id];
    if (key) openZoom(key);
  }, true);

  // Swipe paging / dismiss, and tap-to-edit on a bead.
  let zDown = null;
  const stage = $('zoom');

  stage.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('.bead-edit, .zoom-close, .zoom-dot, .zoom-head')) { zDown = null; return; }
    zDown = { x: ev.clientX, y: ev.clientY, t: Date.now(), target: ev.target };
  });

  stage.addEventListener('pointerup', (ev) => {
    if (!zDown) return;
    const d = zDown;
    zDown = null;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);

    if (adx < 10 && ady < 10) {
      const cell = d.target.closest && d.target.closest('[data-hand]');
      if (cell && zoomCard().key === 'bead') openBeadEditor(Number(cell.dataset.hand));
      return;
    }
    if (adx > 46 && adx > ady * 1.15) { pageZoom(dx < 0 ? 1 : -1); return; }
    if (ady > 60 && ady > adx * 1.15) closeZoom();
  });

  stage.addEventListener('pointercancel', () => { zDown = null; });

  $('z-edit-out').addEventListener('click', (ev) => {
    const b = ev.target.closest('.eo');
    if (b) setBeadOutcome(b.dataset.o);
  });
  $('z-edit').addEventListener('click', (ev) => {
    const f = ev.target.closest('.eo.flag');
    if (f) toggleBeadFlag(f.dataset.f);
  });
  $('z-edit-done').addEventListener('click', hideBeadEditor);
  $('z-edit-del').addEventListener('click', deleteBead);
}

/* ---------------- actions ---------------- */

function flash(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => { el.hidden = true; }, 1400);
}

/* ---------------- audio ----------------
   One short recorded clip per outcome (audio/banker.mp3, player.mp3, tie.mp3).
   Two players per outcome so a quick Banker-then-Player still sounds both. */
const CLIPS = { B: 'audio/banker.mp3', P: 'audio/player.mp3', T: 'audio/tie.mp3' };
const CLIP_POOL = 2;

function clipFor(outcome) {
  const key = CLIPS[outcome] ? outcome : null;
  if (!key) return null;
  if (!ui.clips[key]) {
    ui.clips[key] = [];
    for (let i = 0; i < CLIP_POOL; i += 1) {
      const el = new Audio(CLIPS[key]);
      el.preload = 'auto';
      el.setAttribute('data-clip', key);
      ui.clips[key].push(el);
    }
  }
  return ui.clips[key];
}

function playClip(outcome) {
  if (!state.settings.sound) return;
  const pool = clipFor(outcome);
  if (!pool) return;
  const el = pool.find((a) => a.paused || a.ended) || pool[0];
  try {
    el.pause();
    el.currentTime = 0;
    const p = el.play();
    if (p && typeof p.catch === 'function') p.catch(() => beep());
  } catch (err) {
    beep();
  }
}

/** Emergency fallback only: the old 880 Hz blip, used if a clip cannot play. */
function beep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    ui.audio = ui.audio || new Ctx();
    if (ui.audio.state === 'suspended') ui.audio.resume();
    const osc = ui.audio.createOscillator();
    const gain = ui.audio.createGain();
    osc.type = 'triangle';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.05, ui.audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ui.audio.currentTime + 0.08);
    osc.connect(gain).connect(ui.audio.destination);
    osc.start();
    osc.stop(ui.audio.currentTime + 0.09);
  } catch (err) { /* audio is optional */ }
}

function haptic() {
  if (!state.settings.haptics) return;
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch (err) { /* ignore */ } }
}

/**
 * Record a hand. `value` is the hand total (0-10) when the player tapped a
 * number button, or null when they tapped the plain strip at the bottom of the
 * pad ("record the hand, no value"). Values are stored on the hand but never
 * touch the road engine — the roads only care about the winner.
 */
function addHand(outcome, value) {
  const shoe = activeShoe();
  const hand = {
    o: outcome,
    bp: ui.mods.bp ? 1 : 0,
    pp: ui.mods.pp ? 1 : 0,
    nat: ui.mods.nat ? 1 : 0
  };
  const v = Number(value);
  if (value !== null && value !== undefined && v >= 0 && v <= 10) hand.v = v;
  shoe.hands.push(hand);
  ui.mods = { bp: false, pp: false, nat: false };
  saveState();
  playClip(outcome);
  haptic();
  render({ flash: outcome });
}

function undo() {
  const shoe = activeShoe();
  if (!shoe.hands.length) { flash('Nothing to undo'); return; }
  shoe.hands.pop();
  saveState();
  haptic();
  render();
}

function newShoe() {
  const current = state.shoes.find((s) => s.id === state.activeId);
  if (current && current.hands.length === 0) { flash('Shoe already empty'); return; }
  const shoe = makeShoe();
  state.shoes.unshift(shoe);
  state.activeId = shoe.id;
  if (state.shoes.length > MAX_SHOES) state.shoes.length = MAX_SHOES;
  saveState();
  closeSheets();
  render();
  flash('New shoe started');
}

/* ---------------- entry pad ---------------- */

const PADS = [
  { o: 'B', cls: 'b', name: 'Banker' },
  { o: 'P', cls: 'p', name: 'Player' },
  { o: 'T', cls: 't', name: 'Tie' }
];
const PAD_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/**
 * Three large outcome pads. Each pad is: name + running count, a 0-10 value
 * grid, and a plain colour strip along the bottom that records the hand
 * without a value.
 */
function buildPads() {
  const wrap = $('pads');
  wrap.innerHTML = '';
  PADS.forEach((p) => {
    const pad = document.createElement('section');
    pad.className = 'pad pad-' + p.cls;
    pad.dataset.o = p.o;
    let html =
      '<header class="pad-head">' +
        '<span class="pad-name">' + p.name + '</span>' +
        '<b class="pad-count" id="o-' + p.cls + '">0</b>' +
      '</header>' +
      '<div class="pad-nums" role="group" aria-label="' + p.name + ' hand value">';
    PAD_VALUES.forEach((v) => {
      html += '<button class="num" type="button" data-o="' + p.o + '" data-v="' + v +
        '" aria-label="' + p.name + ' ' + v + '">' + v + '</button>';
    });
    html += '</div>' +
      '<button class="pad-blank" type="button" data-o="' + p.o +
        '" aria-label="' + p.name + ' with no value"><span>&ndash;</span></button>';
    pad.innerHTML = html;
    wrap.appendChild(pad);
  });
}

/* ---------------- entry overlay ---------------- */

function openEntry() {
  ui.mods = { bp: false, pp: false, nat: false };
  $('entry').hidden = false;
  renderEntryState(computeStats(activeShoe().hands));
}

function closeEntry() {
  $('entry').hidden = true;
  render();
}


/* ---------------- photo import ----------------
   A bead plate carries no text that matters: each cell is a saturated disc and
   the colour alone is the result. So this is a colour-classification and
   geometry problem (see reader.js), not OCR. The flow is deliberately
   review-first: the reader proposes a grid, every cell stays editable, and
   nothing reaches the shoe until Import is tapped. */

const SCAN_MAX = 1800;                    // working width for the photo
const SCAN_CLASS = ['b', 'p', 't'];       // reader class -> css
const SCAN_OUT = ['B', 'P', 'T'];

const scan = {
  img: null,
  view: null,          // canvas
  ctx: null,
  rot: 0,
  swap: false,
  crop: null,          // {x,y,w,h} in canvas pixels
  result: null,        // last reader result
  cells: [],           // editable copy: {r,c,cls,conf}
  hint: 0,             // pitch hint from the blob detector
  drag: null
};

function scanEl(id) { return $(id); }

function openScan() {
  scanEl('scan').hidden = false;
  if (!scan.img) scanEl('s-file').click();
  else layoutScan();
}

function closeScan() {
  scanEl('scan').hidden = true;
  scan.img = null;          // the picture is never kept
  scan.result = null;
  scan.cells = [];
  scan.crop = null;
  scanEl('s-stage').classList.remove('has-image');
  scanEl('s-crop').hidden = true;
  scanEl('s-canvas').getContext('2d').clearRect(0, 0, 1e4, 1e4);
  scan.off = null;
  scan.offRot = null;
  scan.offImg = null;
  scanEl('s-strip').innerHTML = '';
  scanEl('s-status').textContent = 'No picture loaded.';
  scanEl('s-import').disabled = true;
  scanEl('s-import').textContent = 'Import 0';
  scanEl('s-auto').disabled = true;
  scanEl('s-read').disabled = true;
}

/**
 * Paint the visible canvas. Cheap enough to run on every pointer move: the
 * display buffer stays on the GPU (no willReadFrequently) and drops to the fast
 * resampler while the finger is down, then re-renders sharp when it lifts.
 */
function paintStage(rough) {
  const stage = scanEl('s-stage');
  const view = scanEl('s-canvas');
  if (!scan.img) return;
  const W = Math.max(80, stage.clientWidth);
  const H = Math.max(60, stage.clientHeight);
  if (view.width !== W || view.height !== H) {
    view.width = W;
    view.height = H;
  }
  const ctx = scan.ctx || view.getContext('2d');
  scan.ctx = ctx;
  ctx.clearRect(0, 0, W, H);

  const s = fitScale(W, H);
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.rotate(scan.rot * Math.PI / 180);
  ctx.scale(s, s);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = rough ? 'low' : 'high';
  ctx.drawImage(scan.img, -scan.img.width / 2, -scan.img.height / 2);
  ctx.restore();

  // remember where the canvas sits inside the stage so moving the crop box and
  // drawing the review grid never has to measure the DOM again
  scan.rect = { ox: view.offsetLeft, oy: view.offsetTop };
  scan.stageW = W;
  scan.stageH = H;
}

/** Scale that fits the levelled picture inside the stage. */
function fitScale(W, H) {
  const rad = scan.rot * Math.PI / 180;
  const iw = scan.img.width;
  const ih = scan.img.height;
  const bw = Math.abs(iw * Math.cos(rad)) + Math.abs(ih * Math.sin(rad));
  const bh = Math.abs(iw * Math.sin(rad)) + Math.abs(ih * Math.cos(rad));
  return Math.min(W / bw, H / bh) * 0.98;
}

/**
 * Rebuild the full-resolution buffer the reader samples. Its scale is chosen
 * from the image, not from the panel: on a short landscape stage the fitted
 * image is a fifth of its native size and beads arrive too small to survive.
 * q is offscreen pixels per CSS pixel. This is the expensive step, so it runs
 * only when a read is actually about to happen or the level has settled.
 */
function buildOffscreen() {
  if (!scan.img) return;
  const view = scanEl('s-canvas');
  const W = view.width;
  const H = view.height;
  const iw = scan.img.width;
  const ih = scan.img.height;
  const sCss = fitScale(W, H);
  const targetLong = Math.min(Math.max(iw, ih), 1800);
  let q = sCss > 0 ? (targetLong / Math.max(iw, ih)) / sCss : 1;
  q = Math.min(4, Math.max(1, q));
  while (W * q * H * q > 6e6 && q > 1) q = Math.max(1, q * 0.85);

  const off = scan.off || document.createElement('canvas');
  const ow = Math.max(40, Math.round(W * q));
  const oh = Math.max(40, Math.round(H * q));
  if (off.width !== ow || off.height !== oh) { off.width = ow; off.height = oh; }
  const octx = off.getContext('2d', { willReadFrequently: true });
  octx.clearRect(0, 0, ow, oh);
  octx.save();
  octx.translate(ow / 2, oh / 2);
  octx.rotate(scan.rot * Math.PI / 180);
  octx.scale(sCss * q, sCss * q);
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(scan.img, -iw / 2, -ih / 2);
  octx.restore();
  scan.off = off;
  scan.ss = q;
  scan.offRot = scan.rot;
  scan.offImg = scan.img;
}

/** Build the read buffer only if the picture or the level moved since last time. */
function ensureOffscreen() {
  if (!scan.off || scan.offRot !== scan.rot || scan.offImg !== scan.img) buildOffscreen();
}

/**
 * Repaint on the next frame, at most once per frame. Rotation used to call the
 * whole layout (both canvases, high-quality resample, DOM measurement) on every
 * single input event, which is what made the slider feel sticky.
 */
function queuePaint(rough) {
  if (rough) scan.rough = true;
  if (scan.raf) return;
  scan.raf = requestAnimationFrame(() => {
    scan.raf = 0;
    const r = scan.rough;
    scan.rough = false;
    paintStage(r);
    placeCrop();
  });
}

/** Layout after a picture loads, the panel resizes, or the level changes. */
function layoutScan() {
  if (!scan.img) return;
  if (scan.raf) { cancelAnimationFrame(scan.raf); scan.raf = 0; }
  paintStage(true);
  placeCrop();
  clearTimeout(scan.settle);
  scan.settle = setTimeout(() => {
    paintStage(false);
    if (scan.result && scan.space === 'full') drawScanGrid();
  }, 130);
}

function stageRect() { return scanEl('s-stage').getBoundingClientRect(); }

function setCrop(x, y, w, h) {
  const view = scanEl('s-canvas');
  const W = scan.stageW || view.width || stageRect().width;
  const H = scan.stageH || view.height || stageRect().height;
  w = Math.max(40, Math.min(W - 4, w));
  h = Math.max(40, Math.min(H - 4, h));
  x = Math.max(0, Math.min(W - w, x));
  y = Math.max(0, Math.min(H - h, y));
  scan.crop = { x, y, w, h };
  placeCrop();
}

function placeCrop() {
  const el = scanEl('s-crop');
  if (!scan.crop) { el.hidden = true; return; }
  const ox = scan.rect ? scan.rect.ox : 0;
  const oy = scan.rect ? scan.rect.oy : 0;
  el.hidden = false;
  el.style.transform = 'translate3d(' + (ox + scan.crop.x) + 'px,' + (oy + scan.crop.y) + 'px,0)';
  el.style.width = scan.crop.w + 'px';
  el.style.height = scan.crop.h + 'px';
}

/** Default crop: the middle of the picture, roughly 6 rows of a bead plate. */
function defaultCrop() {
  const v = scanEl('s-canvas');
  setCrop(v.width * 0.06, v.height * 0.06, v.width * 0.42, Math.min(v.height * 0.86, v.width * 0.42));
}

/**
 * Read the whole picture. The bead detector is built to scan a full frame and
 * pick the plate out of it; feeding it a hand-made crop throws away the context
 * that separates a plate from a patch of felt. The crop exists for the cases
 * where the automatic pass misses.
 */
function readWhole() {
  if (!scan.img) return false;
  ensureOffscreen();
  const src = scan.off || scanEl('s-canvas');
  const data = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, src.width, src.height);
  const res = Reader.read(data, { swap: scan.swap });
  if (!res) {
    scan.result = null;
    scan.cells = [];
    drawScanGrid();
    updateStrip();
    return false;
  }
  applyResult(res, 'full');
  const ss = scan.ss || 1;
  const b = res.latticeBox;
  if (b && b.w > 8 && b.h > 8) setCrop(b.x / ss, b.y / ss, b.w / ss, b.h / ss);
  return true;
}

/** Store a read result as editable cells and show it. */
function applyResult(res, space) {
  scan.result = res;
  scan.space = space;
  scan.cells = [];
  // Cell confidence travels with the bead, so the review overlay can ring the
  // reads it is unsure about instead of presenting them as certain.
  const confGrid = res.confGrid || [];
  const centreOf = {};
  (res.centres || []).forEach((pt) => {
    centreOf[(pt.c - (res.colStart || 0)) + ',' + pt.r] = pt;
  });
  res.grid.forEach((col, ci) => {
    col.forEach((cls, ri) => {
      if (cls < 0) return;
      const pt = centreOf[ci + ',' + ri];
      scan.cells.push({
        r: ri,
        c: ci,
        cls: cls,
        conf: confGrid[ci] ? (confGrid[ci][ri] || 0) : 1,
        x: pt ? pt.x : res.origin.x + ci * res.px,
        y: pt ? pt.y : res.origin.y + ri * res.py
      });
    });
  });
  drawScanGrid();
  updateStrip();
}

/**
 * Park the crop on the plate for manual work. Tries the whole-frame read first;
 * if that finds nothing there is no crop to place, and we say so rather than
 * inventing one.
 */
function autoPlace() {
  if (!scan.img) return;
  if (readWhole()) {
    scanEl('s-status').textContent = 'Plate found — check the beads, then import.';
    return;
  }
  defaultCrop();
  drawScanGrid();
  updateStrip();
  scanEl('s-status').innerHTML =
    '<span class="warn">No bead plate found</span> — drag the box over the dots and press Read crop, ' +
    'or close this and enter hands manually.';
}

/** Read the cropped region into an editable cell grid. */
function readCrop() {
  if (!scan.img || !scan.crop) return;
  ensureOffscreen();
  const ss = scan.ss || 1;
  const off = scan.off;
  const src = off || scanEl('s-canvas');
  const c = scan.crop;
  const x = Math.max(0, Math.round(c.x * ss));
  const y = Math.max(0, Math.round(c.y * ss));
  const w = Math.max(8, Math.min(src.width - x, Math.round(c.w * ss)));
  const h = Math.max(8, Math.min(src.height - y, Math.round(c.h * ss)));
  const data = src.getContext('2d', { willReadFrequently: true }).getImageData(x, y, w, h);
  const opts = { swap: scan.swap, noSkew: true };
  if (scan.hint) opts.pitch = scan.hint;
  let res = Reader.read(data, opts);
  if (!res) res = Reader.read(data, { swap: scan.swap });
  if (!res) {
    scan.result = null;
    scan.cells = [];
    drawScanGrid();
    updateStrip();
    scanEl('s-status').innerHTML = '<span class="warn">No bead grid in that box</span> — ' +
      'make the box tighter around the dots, adjust Level, or close this and enter hands manually.';
    return;
  }
  applyResult(res, 'crop');
}

function scanCellAt(ci, ri) {
  return scan.cells.find((c) => c.c === ci && c.r === ri);
}

/** Draw the grid over the crop: each read bead gets a tinted, tappable cell. */
function drawScanGrid() {
  const stage = scanEl('s-stage');
  Array.prototype.slice.call(stage.querySelectorAll('.scan-cell')).forEach((n) => n.remove());
  if (!scan.result) return;
  if (!scan.crop && scan.space !== 'full') return;
  // A whole-frame read reports coordinates in the frame; a crop read reports
  // them inside the crop. Offset by the crop only in the second case. The
  // canvas position comes from the cached paint pass, not a fresh measurement.
  const cropOff = scan.space === 'crop' ? scan.crop : { x: 0, y: 0 };
  const ox = (scan.rect ? scan.rect.ox : 0) + cropOff.x;
  const oy = (scan.rect ? scan.rect.oy : 0) + cropOff.y;
  const res = scan.result;
  const originX = res.origin.x;
  const originY = res.origin.y;

  scan.cells.forEach((cell) => {
    const ss = scan.ss || 1;
    const cx = ((cell.x !== undefined) ? cell.x : originX + cell.c * res.px) / ss;
    const cy = ((cell.y !== undefined) ? cell.y : originY + cell.r * res.py) / ss;
    const cw = res.px / ss;
    const chh = res.py / ss;
    const div = document.createElement('div');
    div.className = 'scan-cell ' + SCAN_CLASS[cell.cls] + ((cell.conf !== undefined && cell.conf < 0.55) ? ' low' : '');
    div.style.left = (ox + cx - cw * 0.46) + 'px';
    div.style.top = (oy + cy - chh * 0.46) + 'px';
    div.style.width = (cw * 0.92) + 'px';
    div.style.height = (chh * 0.92) + 'px';
    div.textContent = SCAN_OUT[cell.cls];
    div.dataset.c = String(cell.c);
    div.dataset.r = String(cell.r);
    div.addEventListener('click', () => cycleCell(cell.c, cell.r));
    stage.appendChild(div);
  });
}

/** Banker -> Player -> Tie -> empty -> back, on one tap. */
function cycleCell(ci, ri) {
  const cell = scanCellAt(ci, ri);
  if (!cell) {
    scan.cells.push({ r: ri, c: ci, cls: 0, conf: 1 });
  } else if (cell.cls === 2) {
    scan.cells = scan.cells.filter((c) => c !== cell);
  } else {
    cell.cls += 1;
    cell.conf = 1;
  }
  haptic();
  drawScanGrid();
  updateStrip();
}

/** Bead order: down the column, then the next column. */
function scanSequence() {
  const out = [];
  const cols = Math.max.apply(null, scan.cells.map((c) => c.c).concat([0])) + 1;
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < ROWS; r += 1) {
      const cell = scanCellAt(c, r);
      if (cell) out.push({ o: SCAN_OUT[cell.cls], c: c, r: r });
    }
  }
  return out;
}

function updateStrip() {
  const seq = scanSequence();
  const strip = scanEl('s-strip');
  strip.innerHTML = '';

  // Draw it as a bead plate, not a ribbon: six rows, filling down the first
  // column from the top left, then the next column to the right. Empty slots
  // are kept as placeholders so a short column does not pull the next column's
  // beads up into its gaps.
  const cols = scan.cells.length
    ? Math.max.apply(null, scan.cells.map((c) => c.c).concat([0])) + 1
    : 0;
  let n = 0;
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < ROWS; r += 1) {
      const cell = scanCellAt(c, r);
      if (!cell) {
        const gap = document.createElement('span');
        gap.className = 'scan-chip empty';
        strip.appendChild(gap);
        continue;
      }
      n += 1;
      const hand = { o: SCAN_OUT[cell.cls], c: c, r: r };
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'scan-chip ' + hand.o.toLowerCase();
      b.textContent = hand.o;
      b.title = 'Hand ' + n;
      b.setAttribute('aria-label', 'Hand ' + n + ': ' + (hand.o === 'B' ? 'Banker' : hand.o === 'P' ? 'Player' : 'Tie'));
      b.addEventListener('click', () => cycleCell(hand.c, hand.r));
      strip.appendChild(b);
    }
  }

  const btn = scanEl('s-import');
  btn.disabled = seq.length === 0;
  btn.textContent = 'Import ' + seq.length;

  if (scan.result) {
    const counts = { B: 0, P: 0, T: 0 };
    seq.forEach((h) => { counts[h.o] += 1; });
    const weak = scan.cells.filter((c) => c.conf < 0.55).length;
    scanEl('s-status').innerHTML =
      '<b>' + seq.length + '</b> hands · B ' + counts.B + ' / P ' + counts.P + ' / T ' + counts.T +
      (weak ? ' · <span class="warn">' + weak + ' uncertain</span>' : '') +
      '<br>pitch ' + scan.result.px.toFixed(1) + ' px · ' + scan.result.cols +
      ' columns · tap a bead to correct it';
  }
}

function importScan() {
  const seq = scanSequence();
  if (!seq.length) return;
  const shoe = activeShoe();
  seq.forEach((hand) => shoe.hands.push({ o: hand.o }));
  saveState();
  const n = seq.length;
  closeScan();
  render();
  flash('Imported ' + n + ' hands');
}

/* ---------------- scan wiring ---------------- */

function bindScan() {
  scanEl('btn-photo').addEventListener('click', openScan);
  scanEl('s-close').addEventListener('click', closeScan);
  scanEl('s-pick').addEventListener('click', () => scanEl('s-file').click());
  scanEl('s-clear').addEventListener('click', () => {
    scan.img = null;
    scan.result = null;
    scan.cells = [];
    scan.crop = null;
    scanEl('s-stage').classList.remove('has-image');
    scanEl('s-crop').hidden = true;
    Array.prototype.slice.call(scanEl('s-stage').querySelectorAll('.scan-cell')).forEach((n) => n.remove());
    scanEl('s-status').textContent = 'No picture loaded.';
    scanEl('s-strip').innerHTML = '';
    scanEl('s-import').disabled = true;
    scanEl('s-import').textContent = 'Import 0';
    scanEl('s-file').click();
  });

  scanEl('s-file').addEventListener('change', (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, SCAN_MAX / Math.max(img.width, img.height));
      if (scale < 1) {
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        scan.img = c;
      } else {
        scan.img = img;
      }
      URL.revokeObjectURL(url);
      scan.rot = 0;
      scanEl('s-rot').value = '0';
      scanEl('s-rot-val').textContent = '0°';
      scanEl('s-stage').classList.add('has-image');
      scanEl('s-note').textContent = file.name;
      layoutScan();
      autoPlace();
    };
    img.onerror = () => { URL.revokeObjectURL(url); flash('Could not open that picture'); };
    img.src = url;
  });

  // Level: the slider and the -/+ keys both move it one degree at a time.
  // Repainting is coalesced to one frame and the re-read waits until the level
  // stops moving, so dragging the lever stays responsive on a phone.
  const setLevel = (deg) => {
    const v = Math.max(-12, Math.min(12, Math.round(deg)));
    if (v === scan.rot) return;
    scan.rot = v;
    scanEl('s-rot').value = String(v);
    scanEl('s-rot-val').textContent = v + '\u00b0';
    queuePaint(true);
    clearTimeout(scan.relevel);
    scan.relevel = setTimeout(() => {
      if (scan.space === 'full') readWhole();
      else if (scan.crop) readCrop();
    }, 240);
  };
  scanEl('s-rot').addEventListener('input', (ev) => setLevel(Number(ev.target.value)));
  scanEl('s-rot-dec').addEventListener('click', () => setLevel(scan.rot - 1));
  scanEl('s-rot-inc').addEventListener('click', () => setLevel(scan.rot + 1));

  scanEl('s-swap').addEventListener('click', () => {
    scan.swap = !scan.swap;
    scanEl('s-swap').setAttribute('aria-pressed', scan.swap ? 'true' : 'false');
    if (scan.space === 'full') readWhole();
    else if (scan.crop) readCrop();
  });

  scanEl('s-auto').addEventListener('click', autoPlace);
  scanEl('s-read').addEventListener('click', readCrop);
  scanEl('s-import').addEventListener('click', importScan);

  // drag the crop, or resize from the bottom-right corner
  const cropEl = scanEl('s-crop');
  cropEl.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    cropEl.setPointerCapture(ev.pointerId);
    const handle = ev.target.dataset && ev.target.dataset.handle;
    scan.drag = {
      mode: handle ? 'size' : 'move',
      sx: ev.clientX,
      sy: ev.clientY,
      start: Object.assign({}, scan.crop)
    };
  });
  cropEl.addEventListener('pointermove', (ev) => {
    if (!scan.drag) return;
    const dx = ev.clientX - scan.drag.sx;
    const dy = ev.clientY - scan.drag.sy;
    const s0 = scan.drag.start;
    if (scan.drag.mode === 'move') setCrop(s0.x + dx, s0.y + dy, s0.w, s0.h);
    else setCrop(s0.x, s0.y, s0.w + dx, s0.h + dy);
  });
  const endDrag = () => {
    if (!scan.drag) return;
    scan.drag = null;
    readCrop();
  };
  cropEl.addEventListener('pointerup', endDrag);
  cropEl.addEventListener('pointercancel', endDrag);

  window.addEventListener('resize', () => { if (!scanEl('scan').hidden) layoutScan(); });
}

/* ---------------- sheets ---------------- */

function openMenu() { updateMenuLabels(); $('menu').hidden = false; }
function openHistory() { renderHistory(); $('history').hidden = false; }
function closeSheets() { $('menu').hidden = true; $('history').hidden = true; }

function updateMenuLabels() {
  $('m-sound-state').textContent = state.settings.sound ? 'On' : 'Off';
  $('m-haptics-state').textContent = state.settings.haptics ? 'On' : 'Off';
  $('m-build').textContent = APP_BUILD + (window.__NATIVE__ ? ' · app' : ' · browser');
  const archived = state.shoes.filter((s) => s.id !== state.activeId && s.hands.length);
  $('m-history-meta').textContent = archived.length
    ? archived.length + ' archived shoe' + (archived.length === 1 ? '' : 's')
    : 'No archived shoes';
}

function fmtDate(ts) {
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  } catch (err) { return ''; }
}

function renderHistory() {
  const list = $('h-list');
  const shoes = state.shoes.filter((s) => s.hands.length);
  if (!shoes.length) {
    list.innerHTML = '<div class="empty-note">No shoes recorded yet.</div>';
    return;
  }
  list.innerHTML = '';
  shoes.forEach((shoe) => {
    const st = computeStats(shoe.hands);
    const isActive = shoe.id === state.activeId;
    const row = document.createElement('div');
    row.className = 'shoe-row';
    row.innerHTML =
      '<div class="sr-main">' +
        '<b>' + fmtDate(shoe.startedAt) + (isActive ? ' · current' : '') + '</b>' +
        '<small>' + st.total + ' hands · B ' + st.B + ' / P ' + st.P + ' / T ' + st.T +
          ' · pairs ' + st.bp + '/' + st.pp + ' · natural ' + st.nat + '</small>' +
      '</div>' +
      '<div class="sr-actions">' +
        (isActive ? '' : '<button class="mini-btn" data-open="' + shoe.id + '">Open</button>') +
        '<button class="mini-btn danger" data-del="' + shoe.id + '">Delete</button>' +
      '</div>';
    list.appendChild(row);
  });

  list.querySelectorAll('[data-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeId = btn.dataset.open;
      saveState();
      closeSheets();
      render();
      flash('Shoe loaded');
    });
  });
  list.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.del;
      state.shoes = state.shoes.filter((s) => s.id !== id);
      if (state.activeId === id) state.activeId = state.shoes[0] ? state.shoes[0].id : null;
      saveState();
      renderHistory();
      render();
      flash('Shoe deleted');
    });
  });
}

/* ---------------- wiring ---------------- */

function bind() {
  bindScan();
  bindZoom();
  bindPages();
  $('btn-add').addEventListener('click', openEntry);
  $('btn-undo').addEventListener('click', undo);
  $('btn-menu').addEventListener('click', openMenu);
  $('e-close').addEventListener('click', closeEntry);
  $('e-undo').addEventListener('click', () => {
    undo();
    renderEntryState(computeStats(activeShoe().hands));
  });
  $('m-close').addEventListener('click', closeSheets);
  $('h-close').addEventListener('click', closeSheets);
  $('m-new').addEventListener('click', newShoe);
  $('m-history').addEventListener('click', () => { closeSheets(); openHistory(); });

  $('m-sound').addEventListener('click', () => {
    state.settings.sound = !state.settings.sound;
    saveState(); updateMenuLabels();
    if (state.settings.sound) beep();
  });
  $('m-haptics').addEventListener('click', () => {
    state.settings.haptics = !state.settings.haptics;
    saveState(); updateMenuLabels(); haptic();
  });

  // value buttons and the plain bottom strip both record a hand
  $('pads').addEventListener('click', (ev) => {
    const num = ev.target.closest('.num');
    if (num) { addHand(num.dataset.o, Number(num.dataset.v)); return; }
    const blank = ev.target.closest('.pad-blank');
    if (blank) addHand(blank.dataset.o, null);
  });

  document.querySelectorAll('.mod').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.mod;
      ui.mods[m] = !ui.mods[m];
      renderEntryState(computeStats(activeShoe().hands));
    });
  });

  ['menu', 'history'].forEach((id) => {
    $(id).addEventListener('click', (ev) => { if (ev.target.id === id) closeSheets(); });
  });

  window.addEventListener('keydown', (ev) => {
    const key = ev.key.toLowerCase();
    const entryOpen = !$('entry').hidden;

    // the enlarged card owns the keyboard while it is open
    if (zoom.open) {
      if (key === 'escape') {
        ev.preventDefault();
        if (!$('z-edit').hidden) hideBeadEditor();
        else closeZoom();
      } else if (key === 'arrowleft') {
        ev.preventDefault();
        pageZoom(-1);
      } else if (key === 'arrowright') {
        ev.preventDefault();
        pageZoom(1);
      } else if (key === 'x') {
        ev.preventDefault();
        closeZoom();
      }
      return;
    }

    if (key === 'escape') {
      if (!$('scan').hidden) closeScan();
      else if (entryOpen) closeEntry();
      else closeSheets();
      return;
    }

    // arrow keys page between the scoreboard and the chart when nothing else
    // owns the keyboard (the enlarged card already handled them above)
    if (!entryOpen && $('scan').hidden && (key === 'arrowright' || key === 'arrowleft')) {
      ev.preventDefault();
      setPage(key === 'arrowright' ? 1 : 0, true);
      return;
    }

    if (!entryOpen) {
      if (key === 'enter' || key === ' ') { ev.preventDefault(); openEntry(); }
      if ((ev.ctrlKey || ev.metaKey) && key === 'z') { ev.preventDefault(); undo(); }
      return;
    }

    if (key === 'b' || key === '1') addHand('B');
    else if (key === 'p' || key === '2') addHand('P');
    else if (key === 't' || key === '3') addHand('T');
    else if (key === '4') { ui.mods.bp = !ui.mods.bp; renderEntryState(computeStats(activeShoe().hands)); }
    else if (key === '5') { ui.mods.pp = !ui.mods.pp; renderEntryState(computeStats(activeShoe().hands)); }
    else if (key === '6') { ui.mods.nat = !ui.mods.nat; renderEntryState(computeStats(activeShoe().hands)); }
    else if ((ev.ctrlKey || ev.metaKey) && key === 'z') {
      ev.preventDefault();
      undo();
      renderEntryState(computeStats(activeShoe().hands));
    }
  });

  let raf = null;
  const relayout = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      render();
      if (zoom.open) renderZoom();
    });
  };
  window.addEventListener('resize', relayout);
  window.addEventListener('orientationchange', () => setTimeout(relayout, 120));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', relayout);
}

/* ---------------- boot ---------------- */

function boot() {
  buildPads();
  bind();
  render();
  setPage(0, false);
  // fonts / safe-area insets can shift the panels a pixel on first paint
  requestAnimationFrame(() => render());

  // The offline worker is for the browser and the iOS PWA only. Inside the
  // native shell it would serve the previous app shell out of its cache after
  // an APK update, which is exactly the "installed fine but still the old
  // version" bug (index.html clears any leftover copy before boot).
  if (!window.__NATIVE__ && 'serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => { /* file:// or unsupported */ });
    });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
