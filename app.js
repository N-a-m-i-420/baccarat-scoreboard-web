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

// Bumped with every shipped www/ change. Shown next to the APK build in the menu
// so a phone still running an older cached shell is obvious instead of looking
// like a bug that came back.
const SHELL_REV = 'r19';

const DEFAULT_SETTINGS = {
  sound: true,
  haptics: true,
  // multi table: up to three shoes side by side, one scoreboard tab each.
  // tableSlots[i] is the shoe id shown on table i (null = empty slot);
  // viewTable is the tab the scoreboard is currently showing.
  multiTable: false,
  tableSlots: [null, null, null],
  viewTable: 0,
  // invert: swap the Banker/Player colours everywhere (red for player, blue for
  // banker), for owners who read the table the other way round
  invert: false,
  // bead plate look: 'solid' | 'ring' | 'letter' | 'cjk' (see BEAD_STYLES).
  // Only the paint of a bead changes — its size and slot never do, so the plate
  // keeps the same geometry whichever style is picked.
  beadStyle: 'solid',
  // pro mode: enter every card dealt to Banker and Player; the hand's points,
  // winner, pairs and naturals are worked out from the cards as they are added
  // (see dealState) and the bead plate + big road fill themselves in.
  proMode: false
};
const TABLE_COUNT = 3;

/**
 * Bead plate display styles. The owner asked for the filled circle plus three
 * alternatives: a hollow circle, a filled circle carrying the English letter,
 * and a hollow circle carrying the traditional character (莊 / 閒 / 和 — the
 * glyphs come from an embedded subset, see styles.css, so they cannot fall back
 * to tofu boxes on a device without a CJK face).
 */
const BEAD_STYLES = [
  { key: 'solid', label: 'Solid', hint: 'Filled circle' },
  { key: 'ring', label: 'Empty', hint: 'Hollow circle' },
  { key: 'letter', label: 'Letter', hint: 'Filled circle with B / P / T' },
  { key: 'cjk', label: 'Chinese', hint: 'Hollow circle with the traditional character' }
];
const BEAD_STYLE_KEYS = BEAD_STYLES.map((s) => s.key);

/** The style in force, always one of BEAD_STYLE_KEYS. */
function beadStyle() {
  const want = state && state.settings ? state.settings.beadStyle : 'solid';
  return BEAD_STYLE_KEYS.indexOf(want) >= 0 ? want : 'solid';
}

function beadStyleLabel() {
  const hit = BEAD_STYLES.find((s) => s.key === beadStyle());
  return hit ? hit.label : 'Solid';
}

let state = loadState();
const ui = {
  mods: { bp: false, pp: false, nat: false },
  // pro mode: the suit picked for each side's next card, and the cards already
  // dealt into the hand being entered. Both sides clear as soon as the hand is
  // settled (dealState says no more cards can follow).
  suit: { B: 'S', P: 'S' },
  deal: { B: [], P: [] },
  toastTimer: null,
  audio: null,
  clips: {}
};

/* ---------------- pro mode: cards ---------------- */

function proMode() {
  return !!(state && state.settings && state.settings.proMode);
}

/** The four suits, in the order the pads draw them. */
const SUITS = [
  { key: 'S', glyph: '\u2660', name: 'Spades', red: false },
  { key: 'H', glyph: '\u2665', name: 'Hearts', red: true },
  { key: 'D', glyph: '\u2666', name: 'Diamonds', red: true },
  { key: 'C', glyph: '\u2663', name: 'Clubs', red: false }
];
const SUIT_KEYS = SUITS.map((s) => s.key);
const SUIT_BY_KEY = {};
SUITS.forEach((s) => { SUIT_BY_KEY[s.key] = s; });

/** Ranks in pad order. Baccarat points: A=1, 2-9 face value, 10/J/Q/K=0. */
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const RANK_VALUE = {
  A: 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
  '10': 0, J: 0, Q: 0, K: 0
};
const FACE_RANKS = ['10', 'J', 'Q', 'K'];

function rankValue(r) { return RANK_VALUE[r] || 0; }

/** A baccarat total: the card points summed, tens dropped (mod 10). */
function cardsTotal(cards) {
  let n = 0;
  (cards || []).forEach((c) => { n += rankValue(c && c.r); });
  return n % 10;
}

/**
 * Pair rule (any pair): the first two cards of a side share a rank, and the
 * ten-valued cards 10/J/Q/K count as one rank — a 10 and a K is a pair, the way
 * most tables pay it. A natural is 8 or 9 on the first two cards only.
 */
function rankGroup(r) { return FACE_RANKS.indexOf(r) >= 0 ? '10' : r; }

function isPair(cards) {
  if (!cards || cards.length < 2) return false;
  return rankGroup(cards[0].r) === rankGroup(cards[1].r);
}

/** Banker's third-card tableau. playerThird is the player's 3rd card (or null if the player stood). */
function bankerMustDraw(bTotal, playerThirdRank) {
  if (playerThirdRank === null || playerThirdRank === undefined) return bTotal <= 5;
  const t = rankValue(playerThirdRank);
  if (bTotal <= 2) return true;
  if (bTotal === 3) return t !== 8;
  if (bTotal === 4) return t >= 2 && t <= 7;
  if (bTotal === 5) return t >= 2 && t <= 7;
  if (bTotal === 6) return t === 6 || t === 7;
  return false;
}

/**
 * Work out where a hand stands from the cards entered so far. `done` turns true
 * the moment the baccarat drawing rules say no further card can be dealt (a
 * natural on two cards, a stood player whose banker stands, a third card that
 * ends the hand), which is what makes the entry commit itself as soon as the
 * last card of the hand lands. Points, pair and natural flags are reported at
 * every step so the entry sheet can show them after each card.
 */
function dealState(bCards, pCards) {
  const b = bCards || [];
  const p = pCards || [];
  const out = {
    b: b, p: p,
    bTotal: cardsTotal(b), pTotal: cardsTotal(p),
    bp: isPair(b), pp: isPair(p),
    natB: b.length === 2 && cardsTotal(b) >= 8,
    natP: p.length === 2 && cardsTotal(p) >= 8,
    done: false, o: null, value: null
  };
  out.nat = out.natB || out.natP;
  if (!b.length || !p.length) return out;
  if (b.length < 2 || p.length < 2) return out;

  if (out.natB || out.natP) {
    out.done = true;
  } else if (p.length === 2) {
    // player still on two cards: stands on 6-7, so only the banker can be waiting
    if (out.pTotal >= 6) {
      if (b.length >= 3 || out.bTotal >= 6) out.done = true;
    }
    // player total 0-5: the player must draw, so the hand is not over
  } else if (b.length === 2) {
    // player has drawn; banker stands or takes a third per the tableau
    if (!bankerMustDraw(out.bTotal, p[2].r)) out.done = true;
  } else {
    out.done = true;                 // three cards each (or more), hand is over
  }
  if (b.length > 3 || p.length > 3) out.done = true;
  if (!out.done) return out;

  out.o = out.bTotal > out.pTotal ? 'B' : out.pTotal > out.bTotal ? 'P' : 'T';
  // the big road digit is the winning (or tied) hand's total
  out.value = out.o === 'P' ? out.pTotal : out.bTotal;
  return out;
}

function clearDeal() {
  ui.deal = { B: [], P: [] };
}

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
    const st = parsed.settings;
    if (!Array.isArray(st.tableSlots)) st.tableSlots = [null, null, null];
    while (st.tableSlots.length < TABLE_COUNT) st.tableSlots.push(null);
    // slots can only point at shoes that still exist
    const ids = parsed.shoes.map((s) => s.id);
    st.tableSlots = st.tableSlots.slice(0, TABLE_COUNT).map((id) => (ids.indexOf(id) >= 0 ? id : null));
    st.multiTable = !!st.multiTable;
    st.viewTable = Math.min(TABLE_COUNT - 1, Math.max(0, Number(st.viewTable) || 0));
    // an older save (or a hand-edited one) may not know the style at all
    if (BEAD_STYLE_KEYS.indexOf(st.beadStyle) < 0) st.beadStyle = 'solid';
    st.proMode = !!st.proMode;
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
  return { id, startedAt: Date.now(), hands: [], beads: 0 };
}

/**
 * Bead plate slots. hands[] is the hand order the roads read; `beads` is how
 * many plate slots the shoe has claimed. An edited-out hand leaves a hole
 * (null at that index) instead of collapsing the plate, so the next hand fills
 * the gap when it is tapped.
 */
function beadsOf(shoe) {
  if (!shoe) return 0;
  const n = shoe.beads;
  if (typeof n === 'number' && n >= 0) return Math.max(n, shoe.hands.length);
  shoe.beads = shoe.hands.length;
  return shoe.beads;
}

function beadAt(hands, i) {
  return hands[i] || null;      // holes read as empty plate cells
}

/**
 * Can slot i be tapped? Yes for every slot the plate is drawing — filled or
 * blank — and for the single slot just past the last bead, which is where the
 * next hand goes. Offsets beyond that would silently write at the end instead.
 */
function slotInUse(shoe, i) {
  if (!shoe || i < 0) return false;
  return i <= beadsOf(shoe);
}

/** Empty the plate slot at i, leaving the hole in place. */
function clearBeadAt(shoe, i) {
  if (!shoe || !shoe.hands[i]) return false;
  shoe.hands[i] = null;
  while (shoe.hands.length && !shoe.hands[shoe.hands.length - 1]) shoe.hands.pop();
  beadsOf(shoe);
  // the plate keeps its size: the deleted bead's slot stays blank and tappable
  shoe.beads = Math.max(shoe.beads, shoe.hands.length, (i | 0) + 1);
  return true;
}

/**
 * Write a hand at plate slot i. The slot index is honoured exactly — it is not
 * clamped to the current bead count, so a hand entered in a blank cell far out
 * on the plate lands in THAT cell instead of being pulled back to the end of
 * the shoe. Missing slots in between are filled with holes (null), never sparse.
 */
function setBeadAt(shoe, i, hand) {
  const at = Math.max(0, i | 0);
  while (shoe.hands.length < at) shoe.hands.push(null);   // holes, never sparse
  shoe.hands[at] = hand;                                   // fills a hole or appends
  let last = -1;
  for (let k = shoe.hands.length - 1; k >= 0; k -= 1) { if (shoe.hands[k]) { last = k; break; } }
  shoe.beads = Math.max(shoe.beads, at + 1, last + 1);
  return at;
}

/** The next plate slot a new hand belongs in: the last hole, else the end. */
function nextBeadIndex(shoe) {
  if (!shoe) return 0;
  const n = beadsOf(shoe);
  // a hole left by a delete or an undo is where the next hand belongs — taking
  // the appended slot instead would skip over it and leave a permanent gap
  for (let i = 0; i < n; i += 1) if (!shoe.hands[i]) return i;
  return n;
}

/** Hands in plate order, holes dropped — what the roads and stats read. */
function liveHands(shoe) {
  return shoe ? shoe.hands.filter(Boolean) : [];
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

/* ---------------- multi table ----------------
   With multi table on, the scoreboard is a row of up to three tables. The tab
   the owner is looking at is the "active" shoe, so every existing action
   (Add Hand, Undo, Photo import, the stats bar) keeps working unchanged. A
   slot is only ever a pointer at a shoe id inside state.shoes. */

function slots() {
  if (!Array.isArray(state.settings.tableSlots)) state.settings.tableSlots = [null, null, null];
  while (state.settings.tableSlots.length < TABLE_COUNT) state.settings.tableSlots.push(null);
  return state.settings.tableSlots;
}

function slotShoe(i) {
  const id = slots()[i];
  return id ? state.shoes.find((s) => s.id === id) || null : null;
}

function slotOfShoe(id) {
  return slots().indexOf(id);
}

function detailOf(shoe) {
  return (shoe && shoe.detail) || {};
}

function tableLabel(i) {
  const shoe = slotShoe(i);
  const d = detailOf(shoe);
  if (d.name) return d.name;
  const at = shoe ? slotOfShoe(shoe.id) : -1;
  return 'Table ' + (at >= 0 ? at + 1 : i + 1);
}

/**
 * The bottom-bar table button always names the table you would get by tapping
 * it, not the one you are looking at: with three tables that is the next one
 * round, and the tooltip says which one is on screen now.
 */
function nextTableIndex() {
  return (viewIndex() + 1) % maxTables();
}

/** The tab the scoreboard shows. Falls back to a filled slot, then the shoe. */
function viewIndex() {
  const v = state.settings.viewTable | 0;
  return Math.min(TABLE_COUNT - 1, Math.max(0, v));
}

/** The shoe shown on tab i (empty slots show the active shoe's blank board). */
function viewShoeAt(i) {
  if (!state.settings.multiTable) return activeShoe();
  return slotShoe(i) || { id: null, hands: [] };
}

/** Which shoe every read applies to. Pure — it never mints a game. */
function viewShoe() {
  if (state.settings.multiTable) {
    return slotShoe(viewIndex()) || { id: null, hands: [] };
  }
  return activeShoe();
}

/**
 * The shoe a write lands on. Viewing an empty table mints its game here and
 * only here, so a hand entered while looking at table 2 can never fall into
 * table 1's shoe — but merely paging past an empty table leaves it empty.
 */
function entryShoe() {
  if (state.settings.multiTable) {
    ensureSlot(viewIndex());
    const shoe = slotShoe(viewIndex());
    if (shoe) return shoe;
  }
  return activeShoe();
}

function maxTables() {
  return state.settings.multiTable ? TABLE_COUNT : 1;
}

/** Sync the tab pointer with the active shoe after any view change. */
function syncActive() {
  if (state.settings.multiTable) {
    const shoe = slotShoe(viewIndex());
    if (shoe) state.activeId = shoe.id;
  }
}

function setViewTable(i) {
  state.settings.viewTable = Math.min(maxTables() - 1, Math.max(0, i | 0));
  // a bead picked for the next hand belongs to the plate that was on screen;
  // carrying that index onto another table is what put a hand six slots into an
  // empty table's first bead
  entryBead.sel = -1;
  clearDeal();
  syncActive();
  saveState();
  render();
}

/** Create a shoe for a slot that has none, so a table tab is never dead. */
function ensureSlot(i) {
  if (!state.settings.multiTable) return;
  if (slotShoe(i)) return;
  const shoe = makeShoe();
  state.shoes.unshift(shoe);
  slots()[i] = shoe.id;
  state.activeId = shoe.id;
  saveState();
}

/** Put a shoe on table `i`. A shoe can only sit on one table at a time. */
function assignSlot(i, id) {
  const list = slots();
  const at = list.indexOf(id);
  // tables 1..3 each hold one game: whatever sat on table i moves to the
  // vacated table so no game is ever dropped by a swap
  const from = list[i];
  if (at >= 0 && at !== i) list[at] = from;
  list[i] = id;
  state.settings.viewTable = i;
  state.activeId = id;
  saveState();
  render();
}

function setMultiTable(on) {
  state.settings.multiTable = !!on;
  entryBead.sel = -1;
  clearDeal();
  if (!on) {
    state.settings.viewTable = 0;
    syncActive();
  } else {
    // the table that is open right now keeps its shoe
    const current = state.shoes.find((s) => s.id === state.activeId);
    if (current && !slotShoe(0) && !slotShoe(1) && !slotShoe(2)) slots()[0] = current.id;
    ensureSlot(viewIndex());
    syncActive();
  }
  saveState();
  renderMenuSlots();
  render();
}

/* ---------------- table details sheet ----------------
   `slot` is the table the sheet was opened on (-1 when the game is on none of
   the three tables) and `shoeId` is the game whose detail object is being
   edited. Keeping the shoe id means a game that is not on a table can still be
   named from History — before, that path flashed "All three tables are in use"
   and the Edit button looked dead. */
const DETAIL_FIELDS = ['name', 'loc', 'min', 'max', 'win', 'loss'];

const details = { slot: -1, shoeId: null };

/** The game the details sheet is editing: the table's shoe, else the shoe. */
function detailShoe() {
  if (details.slot >= 0) {
    const shoe = slotShoe(details.slot);
    if (shoe) return shoe;
  }
  if (!details.shoeId) return null;
  return state.shoes.find((s) => s.id === details.shoeId) || null;
}

/** The sheet header. #d-slot is the table number, or the game's label when it
 *  is not on a table. It is rebuilt on every open because the two forms differ. */
function fillDetailsHead(slot, shoe) {
  const d = detailOf(shoe);
  const title = $('d-title');
  const label = d.name || fmtDate(shoe.startedAt) || 'this game';
  if (title) {
    title.innerHTML = slot >= 0
      ? 'Table <b id="d-slot">' + (slot + 1) + '</b> Details'
      : 'Game Details · <b id="d-slot">' + escapeHtml(label) + '</b>';
  } else if ($('d-slot')) {
    $('d-slot').textContent = slot >= 0 ? String(slot + 1) : label;
  }
  const note = $('d-note');
  if (note) note.hidden = slot >= 0;
}

function fillDetailsFields(shoe, slot) {
  const d = detailOf(shoe);
  details.slot = (typeof slot === 'number' && slot >= 0) ? slot : -1;
  details.shoeId = shoe.id;
  fillDetailsHead(details.slot, shoe);
  $('d-name').value = d.name || '';
  $('d-loc').value = d.loc || '';
  ['min', 'max', 'win', 'loss'].forEach((k) => {
    $('d-' + k).value = (d[k] === 0 || d[k]) ? String(d[k]) : '';
  });
}

function fillDetails(i) {
  const list = slots();
  if (!list[i]) {
    // an empty table still gets a game so its details have somewhere to live
    const shoe = makeShoe();
    state.shoes.unshift(shoe);
    list[i] = shoe.id;
    saveState();
  }
  fillDetailsFields(slotShoe(i), i);
}

/**
 * Details sheet for a history row. The row's shoe goes onto its own table if it
 * has one, otherwise onto the first free table (swapping whatever was there).
 * With all three tables taken it is edited in place instead — naming an archived
 * game must never be blocked by the tables the owner happens to be playing.
 */
function openDetailsForShoe(id) {
  const list = slots();
  let at = list.indexOf(id);
  if (at < 0) {
    at = list.indexOf(null);
    if (at >= 0) {
      list[at] = id;
      saveState();
    }
  }
  const shoe = id ? state.shoes.find((s) => s.id === id) : null;
  if (at >= 0) {
    fillDetails(at);
  } else if (shoe) {
    fillDetailsFields(shoe, -1);
  } else if (slotShoe(0)) {
    fillDetails(0);
  } else {
    return;
  }
  $('details').hidden = false;
}

function openDetails(i) {
  fillDetails(i);
  $('details').hidden = false;
}

function closeDetails() { $('details').hidden = true; }

function readDetails() {
  const out = {};
  const name = $('d-name').value.trim().slice(0, 24);
  const loc = $('d-loc').value.trim().slice(0, 32);
  if (name) out.name = name;
  if (loc) out.loc = loc;
  ['min', 'max', 'win', 'loss'].forEach((k) => {
    const raw = $('d-' + k).value.trim();
    const n = Number(raw);
    if (raw !== '' && isFinite(n)) out[k] = n;
  });
  return out;
}

function saveDetails() {
  const shoe = detailShoe();
  if (!shoe) return;
  const d = readDetails();
  shoe.detail = Object.keys(d).length ? d : null;
  if (!shoe.detail) delete shoe.detail;
  const where = details.slot >= 0 ? 'Table ' + (details.slot + 1) : 'Game details';
  saveState();
  closeDetails();
  renderHistory();
  renderMenuSlots();
  render();
  flash(where + ' saved');
}

function clearDetails() {
  const shoe = detailShoe();
  if (!shoe) return;
  delete shoe.detail;
  saveState();
  fillDetailsFields(shoe, details.slot);
  renderHistory();
  renderMenuSlots();
  render();
}

/* ---------------- roads ---------------- */

/**
 * The road engine (Big Road, Big Eye Boy, Small Road, Cockroach Pig and the
 * predictor) lives in roads.js so it can be unit-tested outside the browser:
 *   node tools/test-roads.js
 */
const cellAt = (road, r, c) => road.cells.get(r + ':' + c);

function computeStats(hands) {
  // hands[] is the plate order and may contain holes (null) left by a delete or
  // an undo, so every hand has to be tested before it is read. Without the skip
  // a single hole threw inside openEntry and the entry sheet died on open.
  const s = { B: 0, P: 0, T: 0, bp: 0, pp: 0, nat: 0, total: 0 };
  for (const h of hands || []) {
    if (!h) continue;
    s[h.o] += 1;
    if (h.bp) s.bp += 1;
    if (h.pp) s.pp += 1;
    if (h.nat) s.nat += 1;
    s.total += 1;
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
   identical marks. The bead plate carries its display style as a class on the
   mark itself (`bs-solid` / `bs-ring` / `bs-letter` / `bs-cjk`), so the paint
   follows the setting without a second render path — and the settings menu can
   preview every style at once by writing the class it wants. */
function beadInner(hand) {
  if (!hand) return '';
  let inner = `<span class="mk bmark ${hand.o.toLowerCase()} bs-${beadStyle()}"></span>`;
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
/* ---------------- table views ----------------
   With multi table on, one scoreboard is swapped between up to three tables;
   the DOM ids gain a `-b2` / `-b3` suffix so a table's panels can be addressed
   in a test without rebuilding the markup. Table 1 is the original board. */

const TAB = ['b', 'b2', 'b3'];
const SUFFIX = ['', '-b2', '-b3'];

const TD = {
  big: { grid: 'bigroad', scroll: 'big-scroll' },
  bead: { grid: 'bead', scroll: 'bead-scroll' },
  beb: { grid: 'beb', scroll: 'beb-scroll' },
  small: { grid: 'smallroad', scroll: 'small-scroll' },
  cock: { grid: 'cockroad', scroll: 'cock-scroll' },
  big2: { grid: 'bigroad2', scroll: 'big2-scroll' }
};

/** DOM id of a panel or scroll box, for the scoreboard of table t.
    There is one scoreboard in the DOM, so an unknown suffix falls back to it. */
function tid(id, t) {
  const suffixed = id + (SUFFIX[t] || '');
  return $(suffixed) ? suffixed : id;
}

/** Page element: the whole table (`kind` = 'page-board') or one of its panels. */
function viewEl(kind, t) {
  return $(tid(kind, t));
}

const MIN_BIG_CELL = 22;
const MAX_BIG_CELL = 72;
const TARGET_BIG_COLS = 20;
const MIN_PRED_H = 66;   // the predictor needs room for 3 mark rows + headers
/* Bead plate floor. A long shoe used to keep shrinking the cell (down to 6 px,
   where a bead is ~4 px and the ring/distortion stops reading as a circle) and
   the panel's height shrank with it. Now the cell bottoms out here and the
   plate pans sideways to the newest column, so bead size and plate height stay
   the same for the whole shoe. */
const BEAD_CELL_MIN = 16;

function headHeight(id) {
  const panel = $(id);
  const head = panel ? panel.querySelector('.panel-head') : null;
  return head ? Math.round(head.getBoundingClientRect().height) : 17;
}

function layoutBoard(hands, road, lays, t, beads) {
  const tab = t | 0;
  const board = viewEl('page-board', tab);
  if (!board) return null;
  const GAP = 6;
  const H = Math.max(120, board.clientHeight - 6);       // padding-top only
  const scBig = $(tid('big-scroll', tab));
  const scBead = $(tid('bead-scroll', tab));
  const scBeb = $(tid('beb-scroll', tab));
  const bigW = Math.max(80, scBig ? scBig.clientWidth : 0);
  const beadW = Math.max(40, scBead ? scBead.clientWidth : 0);
  const derW = Math.max(60, scBeb ? scBeb.clientWidth : 0);
  const hBig = headHeight(tid('p-big', tab));
  const hDer = headHeight(tid('p-beb', tab));
  const hBead = headHeight(tid('p-bead', tab));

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
  // rail minus a usable predictor. The width fit is floored at BEAD_CELL_MIN
  // (the plate scrolls instead of shrinking); the height cap still wins on a
  // short screen so the predictor keeps its room.
  const beadSlots = Math.max(beads || 0, hands.length);
  const beadNeeded = Math.max(1, Math.ceil(beadSlots / ROWS));
  const beadHeightCap = Math.floor((bigH - GAP - hBead - MIN_PRED_H) / 6);
  const beadWidthFit = Math.max(BEAD_CELL_MIN, Math.floor(beadW / beadNeeded));
  const beadCell = Math.max(6, Math.min(beadHeightCap, beadWidthFit, 44));
  const beadCols = Math.max(beadNeeded, Math.floor(beadW / beadCell));

  const beadH = hBead + beadCell * 6 + 2;
  board.style.gridTemplateRows = bigH + 'px minmax(0, 1fr)';
  const pBead = $(tid('p-bead', tab));
  if (pBead) pBead.style.height = beadH + 'px';

  // predictor marks scale to the row height that is actually left over, so they
  // never spill out of their chips on a short screen
  const predH = Math.max(46, bigH - GAP - beadH);
  const predInner = Math.max(28, predH - headHeight(tid('p-pred', tab)) - 5);
  const rowH = (predInner - 20) / 3;
  const sym = Math.max(7, Math.min(28, Math.floor(rowH * 0.92)));
  const root = document.documentElement.style;
  root.setProperty('--pred-sym', sym + 'px');
  board.style.setProperty('--pred-sym', sym + 'px');

  return {
    bigH,
    big: { cell: bigCell, cols: Math.max(road.colCount + 1, Math.ceil(bigW / bigCell)) },
    bead: { cell: beadCell, cols: beadCols, rows: ROWS, content: beadNeeded },
    mini: { cell: miniCell, cols: derCols }
  };
}

function applyCellVars(cells, t) {
  const root = document.documentElement.style;
  root.setProperty('--cell', cells.big + 'px');
  root.setProperty('--bead', cells.bead + 'px');
  root.setProperty('--mini', cells.mini + 'px');
  // a second/third table measures its own big road, so pin its cell there
  const board = viewEl('page-board', t);
  if (board) {
    board.style.setProperty('--cell', cells.big + 'px');
    board.style.setProperty('--bead', cells.bead + 'px');
    board.style.setProperty('--mini', cells.mini + 'px');
  }
}

function renderBead(hands, fit, t) {
  const grid = $(tid('bead', t));
  if (!grid) return;
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let c = 0; c < fit.cols; c += 1) {
    for (let r = 0; r < fit.rows; r += 1) {
      const i = c * ROWS + r;
      const attrs = i >= hands.length ? { class: 'gc' } : null;
      frag.appendChild(cellEl(r, c, beadInner(beadAt(hands, i)), attrs));
    }
  }
  grid.appendChild(frag);
  const meta = $(tid('bead-meta', t));
  if (meta) meta.textContent = hands.length ? String(hands.length) : '';
}

function renderBigRoad(road, cols, t) {
  const grid = $(tid('bigroad', t));
  if (!grid) return;
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < ROWS; r += 1) {
      frag.appendChild(cellEl(r, c, bigInner(cellAt(road, r, c))));
    }
  }
  grid.appendChild(frag);
  const meta = $(tid('big-meta', t));
  if (meta) meta.textContent = road.colCount ? road.columns.length + ' col' : '';
}

function renderDerived(id, laid, cols, t) {
  const grid = $(tid(id, t));
  if (!grid) return;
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

function renderPredictor(pred, t) {
  let bReds = 0;
  let pReds = 0;
  let known = 0;

  PRED_ROWS.forEach((row) => {
    const b = pred.B[row];
    const p = pred.P[row];
    const eb = $(tid('pred-' + row + '-b', t));
    const ep = $(tid('pred-' + row + '-p', t));
    if (eb) eb.innerHTML = predSym(row, b);
    if (ep) ep.innerHTML = predSym(row, p);
    if (b || p) known += 1;
    if (b === 'R') bReds += 1;
    if (p === 'R') pReds += 1;
  });

  const foot = $(tid('pred-foot', t));
  const meta = $(tid('pred-meta', t));
  if (!foot) return;
  if (!known) {
    foot.className = 'pred-foot dim';
    foot.textContent = 'Needs more columns';
    if (meta) meta.textContent = '';
    return;
  }
  foot.className = 'pred-foot';
  foot.innerHTML =
    '<span class="' + (bReds >= pReds ? 'lead' : '') + '">B&nbsp;' + bReds + '</span>' +
    '<span class="sep">&middot;</span>' +
    '<span class="' + (pReds > bReds ? 'lead' : '') + '">P&nbsp;' + pReds + '</span>';
  foot.title = 'Derived roads that would show a repeat: ' + bReds + ' if Banker, ' + pReds + ' if Player';
  if (meta) meta.textContent = known + '/3';
}

/** Stats bar and entry overlay always describe the table being viewed. */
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
  const t = state.settings.multiTable ? viewIndex() : 0;
  const shoe = viewShoe();
  const hands = liveHands(shoe);              // plate holes are not hands
  const road = Roads.buildRoad(hands);
  const stats = computeStats(hands);

  const lays = {
    beb: Roads.layoutMarks(Roads.derivedMarks(road, 1)),
    small: Roads.layoutMarks(Roads.derivedMarks(road, 2)),
    cock: Roads.layoutMarks(Roads.derivedMarks(road, 3))
  };
  const lay = layoutBoard(hands, road, lays, t, beadsOf(shoe));

  applyCellVars({ big: lay.big.cell, bead: lay.bead.cell, mini: lay.mini.cell }, t);

  renderBead(shoe.hands, lay.bead, t);
  renderBigRoad(road, lay.big.cols, t);
  renderPredictor(Roads.predictor(road), t);
  renderDerived('beb', lays.beb, lay.mini.cols, t);
  renderDerived('smallroad', lays.small, lay.mini.cols, t);
  renderDerived('cockroad', lays.cock, lay.mini.cols, t);
  renderStats(stats);
  renderEntryState(stats);
  renderMenuSlots();
  const trendLay = renderTrend(hands, road);

  $('e-undo').disabled = hands.length === 0;
  renderTableBtn();
  renderInvertBtn();

  requestAnimationFrame(() => {
    scrollToEnd(tid('bead-scroll', t), lay.bead.cell, lay.bead.content);
    scrollToEnd(tid('big-scroll', t), lay.big.cell, road.columns.length);
    scrollToEnd('big2-scroll', trendLay.cell, trendLay.content);
    scrollToEnd(tid('beb-scroll', t), lay.mini.cell, lays.beb.colCount);
    scrollToEnd(tid('small-scroll', t), lay.mini.cell, lays.small.colCount);
    scrollToEnd(tid('cock-scroll', t), lay.mini.cell, lays.cock.colCount);
  });

  if (opts.flash) {
    const tie = opts.flash.toLowerCase() === 't';
    const el = tie ? $('e-tie') : document.querySelector('.pad.pad-' + opts.flash.toLowerCase());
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
  const pro = proMode();
  $('entry').classList.toggle('pro', pro);
  if (pro) {
    $('e-preview').textContent = proStatusText();
    renderProDeal();
  } else {
    $('e-preview').textContent = 'Next hand: ' + previewLabel();
  }
  document.querySelectorAll('.mod').forEach((btn) => {
    btn.setAttribute('aria-pressed', ui.mods[btn.dataset.mod] ? 'true' : 'false');
  });

  const shoe = viewShoe();
  const live = liveHands(shoe);
  const last = live[live.length - 1];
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

  if (!$('entry').hidden) renderEntryPlate(shoe, stats);
}

/** One-line points readout for the pro-mode strip, updated after every card. */
function proStatusText() {
  const st = dealState(ui.deal.B, ui.deal.P);
  let out = 'Banker ' + (st.b.length ? st.bTotal + ' pts' : '—') +
    '   Player ' + (st.p.length ? st.pTotal + ' pts' : '—');
  if (st.b.length || st.p.length) {
    const tags = [];
    if (st.bp) tags.push('B pair');
    if (st.pp) tags.push('P pair');
    if (st.natB || st.natP) tags.push('natural');
    if (st.b.length && st.p.length) {
      tags.push(st.bTotal > st.pTotal ? 'Banker leads'
        : st.pTotal > st.bTotal ? 'Player leads' : 'tied');
    }
    if (tags.length) out += ' · ' + tags.join(' · ');
  }
  return out;
}

/** The cards already dealt into the hand being entered, per side. */
function renderProDeal() {
  PADS.forEach((p) => {
    const box = $('e-cards-' + p.cls);
    if (!box) return;
    const cards = ui.deal[p.o];
    box.innerHTML = '';
    if (!cards.length) {
      const hint = document.createElement('span');
      hint.className = 'e-hint';
      hint.textContent = 'Pick a suit, then a card';
      box.appendChild(hint);
    } else {
      cards.forEach((c) => {
        const suit = SUIT_BY_KEY[c.s];
        const el = document.createElement('span');
        el.className = 'e-card' + (suit && suit.red ? ' red' : '');
        el.textContent = (suit ? suit.glyph : '') + c.r;
        box.appendChild(el);
      });
      const pts = document.createElement('b');
      pts.className = 'e-pts';
      pts.textContent = cardsTotal(cards) + ' pts';
      box.appendChild(pts);
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'card-back';
      back.dataset.o = p.o;
      back.setAttribute('aria-label', 'Remove last ' + p.name + ' card');
      back.textContent = '×';
      box.appendChild(back);
    }
    document.querySelectorAll('.card-suit[data-o="' + p.o + '"]').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.s === ui.suit[p.o] ? 'true' : 'false');
    });
  });
}

/**
 * The bead plate inside the entry sheet. It sits where the Tie pad used to be,
 * so the hand being entered can be read against the shoe without closing the
 * sheet. Cells are measured from the live box, six rows tall like the board's
 * plate, and it stays pinned to the newest bead. Every bead is tappable: a
 * filled one opens the hand editor, a blank one (including the hole a delete
 * left behind) takes the next hand.
 *
 * Every cell inside the drawn plate is live. This was previously gated on
 * slotInUse(), which only allows indices up to beadsOf(shoe) — so on an empty
 * table (beads == 0) every blank except cell 0 was inert, and a hole could not
 * be tapped at all. A blank cell now always opens the editor, which is what
 * makes "tap the empty spot to edit the hand" work.
 */
const entryBead = { sel: -1 };

/* A bead you cannot hit is a bead you cannot delete: on a small phone a full
   shoe squeezed the entry plate down to 8-13 px cells, and the grey hole a
   delete leaves behind was then too small to press. The plate now keeps every
   cell thumb-sized and scrolls to the newest column instead of shrinking. */
const ENTRY_CELL_MIN = 20;

function renderEntryPlate(shoe, stats) {
  const grid = $('e-bead');
  const box = $('e-bead-scroll');
  if (!grid || !box) return;

  const hands = shoe.hands;          // plate order, holes included
  const slots = beadsOf(shoe);
  const rows = ROWS;
  const needed = Math.max(1, Math.ceil(slots / rows));
  const w = Math.max(60, box.clientWidth);
  const h = Math.max(60, box.clientHeight);
  const cell = Math.max(ENTRY_CELL_MIN,
    Math.min(Math.floor(h / rows), Math.floor(w / needed)));
  const cols = Math.max(needed, Math.floor(w / cell));

  grid.style.gridAutoRows = cell + 'px';
  grid.style.gridAutoColumns = cell + 'px';
  grid.style.fontSize = cell + 'px';
  grid.innerHTML = '';

  const frag = document.createDocumentFragment();
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < rows; r += 1) {
      const i = c * rows + r;
      const hand = hands[i] || null;
      let cls = 'gc';
      if (hand && i === slots - 1) cls += ' newest';
      else if (!hand && i < slots) cls += ' hole';
      else if (!hand && i === slots) cls += ' hole next';
      // Every drawn cell is a real <button>: a native control is what makes the
      // tap land on every WebView. A plain div with role="button" is a div, and
      // a hole (the grey box a delete leaves) could swallow the press there.
      const el = document.createElement('button');
      el.type = 'button';
      el.className = cls;
      el.style.gridRow = String(r + 1);
      el.style.gridColumn = String(c + 1);
      el.innerHTML = beadInner(hand);
      el.setAttribute('data-bead', String(i));
      el.setAttribute('aria-label', hand
        ? 'Hand ' + (i + 1) + ', ' + HAND_NAMES[hand.o] + ', tap to edit'
        : 'Empty bead ' + (i + 1) + (i < slots ? ', deleted hand, tap to restore or remove' : ', tap to add a hand here'));
      frag.appendChild(el);
    }
  }
  grid.appendChild(frag);

  $('e-bead-count').textContent = String(liveHands(shoe).length);
  $('e-tie-count').textContent = String(stats ? stats.T : 0);

  // stay on the newest column: the shoe always grows to the right
  const target = Math.max(0, needed * cell - box.clientWidth + cell);
  box.scrollLeft = Math.min(box.scrollWidth - box.clientWidth, target);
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
  const meta = $('big2-meta');
  if (meta) meta.textContent = road.columns.length ? road.columns.length + ' col' : '';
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
  // page two carries one table only, so the other boards step out of the track
  const trend = $('page-trend');
  if (trend) trend.hidden = state.settings.multiTable && pages.idx !== 1;

  if (pages.idx === 1) {
    requestAnimationFrame(() => {
      const hands = liveHands(viewShoe());
      const road = Roads.buildRoad(hands);
      const lay = layoutTrend(road);
      drawNetChart($('net-canvas'), hands);
      scrollToEnd('big2-scroll', lay.cell, lay.content);
    });
  } else {
    requestAnimationFrame(render);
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
// which shoe + plate slot the hand editor is on (set per open, never stale)
const editor = { shoeId: null, shoe: null };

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
  const hands = liveHands(viewShoe());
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
    const cols = Math.max(1, Math.ceil(beadsOf(viewShoe()) / ROWS));
    const cell = fit(cols, ROWS);
    // the plate is read in slot order with its holes, so a deleted bead keeps
    // its place and stays tappable
    const shoe = viewShoe();
    const slots = beadsOf(shoe);
    body.appendChild(zoomGrid('bead', cols, ROWS, cell, (r, c) => {
      const index = c * ROWS + r;
      const hand = shoe.hands[index] || null;
      const el = cellEl(r, c, beadInner(hand));
      if (index < slots || hand) {
        el.dataset.hand = String(index);
        el.setAttribute('role', 'button');
        el.setAttribute('aria-label', hand
          ? 'Hand ' + (index + 1) + ', ' + HAND_NAMES[hand.o] + ', tap to edit'
          : 'Empty bead ' + (index + 1) + ', tap to add a hand');
      }
      if (hand) el.classList.add('has-hand');
      else if (index < slots) el.classList.add('hole');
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
  editor.shoeId = null;
  editor.shoe = null;
  $('z-edit').hidden = true;
}

/** The hand the open editor is working on, or null when its slot is blank. */
function editHand() {
  const shoe = editShoe();
  if (!shoe || zoom.edit < 0) return null;
  return shoe.hands[zoom.edit] || null;
}

function editShoe() {
  if (editor.shoe) return editor.shoe;                 // a view-only blank board
  if (!editor.shoeId) return null;
  return state.shoes.find((s) => s.id === editor.shoeId) || null;
}

/**
 * Open the hand editor on one bead. A filled bead edits in place; a blank slot
 * (the hole a delete left, or the slot past the last bead) is where the next
 * tapped result lands, so picking an outcome there creates the hand.
 */
function openBeadEditor(index, shoe) {
  const target = shoe || viewShoe();
  const i = index | 0;
  if (i < 0) return;
  editor.shoeId = target.id || null;
  // an empty table tab has a throwaway view shoe; resolving it lazily would
  // mint a real game, so hold the reference the board is already drawing
  editor.shoe = target.id ? null : target;
  zoom.edit = i;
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
  const hand = editHand();
  if (!editShoe()) { hideBeadEditor(); return; }

  if (!hand) {
    // a blank slot: the editor becomes "what goes in this bead?"
    $('z-edit-title').textContent = 'Empty bead ' + (zoom.edit + 1) + ' · tap a result';
    Array.prototype.forEach.call(document.querySelectorAll('#z-edit-out .eo'), (b) => {
      b.classList.remove('on');
      b.setAttribute('aria-pressed', 'false');
    });
    const vals = $('z-edit-vals');
    vals.innerHTML = '';
    Array.prototype.forEach.call(document.querySelectorAll('#z-edit .eo.flag'), (b) => {
      b.classList.remove('on');
      b.setAttribute('aria-pressed', 'false');
    });
    // a blank slot can still be deleted: that drops the blank from the plate
    const blank = zoom.edit < beadsOf(editShoe());
    $('z-edit-del').disabled = !blank;
    $('z-edit-del').textContent = blank ? 'Remove blank' : 'Delete';
    return;
  }
  $('z-edit-del').disabled = false;
  $('z-edit-del').textContent = 'Delete';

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
  // 1-9 matches the pads (0 and 10 cannot win). A shoe recorded by an older
  // build can still hold 0 or 10, so keep that key visible or the stored value
  // would look like it had been dropped.
  const choices = [null].concat(PAD_VALUES);
  if (typeof hand.v === 'number' && PAD_VALUES.indexOf(hand.v) < 0) choices.splice(1, 0, hand.v);
  choices.forEach((v) => {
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
  if (zoom.open) renderZoom();
  render();
  if (!$('entry').hidden) renderEntryState(computeStats(liveHands(viewShoe())));
  haptic();
}

/**
 * Write the edited slot back into its shoe. On an empty table tab the board is
 * drawing a throwaway shoe, so the view is refreshed from the write instead.
 */
function putEditHand(hand) {
  const shoe = editShoe();
  if (!shoe) return;
  setBeadAt(shoe, zoom.edit, hand);
  if (shoe.id) return;                          // real game: same object, done
  // promote the throwaway board into the viewed table so the hand sticks
  const fresh = entryShoe();                    // mints this table's game
  fresh.hands = shoe.hands.slice();
  fresh.beads = shoe.beads;
  editor.shoe = shoe;                           // keep drawing the same board
  editor.shoeId = fresh.id;
}

function setBeadOutcome(o) {
  const shoe = editShoe();
  if (!shoe) return;
  const hand = shoe.hands[zoom.edit] || { o: null, bp: 0, pp: 0, nat: 0 };
  if (hand.o === o) return;
  playClip(o);
  hand.o = o;
  putEditHand(hand);
  afterBeadEdit();
}

function setBeadValue(v) {
  const hand = editHand();
  if (!hand) return;
  if (v === null) delete hand.v;
  else hand.v = v;
  afterBeadEdit();
}

function toggleBeadFlag(key) {
  const hand = editHand();
  if (!hand) return;
  hand[key] = hand[key] ? 0 : 1;
  afterBeadEdit();
}

/**
 * Drop a blank plate slot completely: the hole at i is spliced out and every
 * later hand shifts down one. Unlike deleteBead (which leaves a tappable hole),
 * this is the explicit "remove this blank entirely" the owner asked for after a
 * delete: open the empty bead, pick Delete again, and the plate closes up.
 */
function dropBeadSlot(shoe, i) {
  if (!shoe || shoe.hands[i] || i < 0 || i >= shoe.hands.length) return false;
  shoe.hands.splice(i, 1);
  let last = -1;
  for (let k = shoe.hands.length - 1; k >= 0; k -= 1) { if (shoe.hands[k]) { last = k; break; } }
  shoe.beads = Math.max(0, Math.max(shoe.hands.length, last + 1));
  return true;
}

/**
 * Delete a hand. The bead's slot is left blank instead of closing the plate up,
 * so the gap stays tappable and the next hand taken there fills it. Delete on a
 * blank slot is the second half of that story: it drops the blank for good.
 */
function deleteBead() {
  const shoe = editShoe();
  const i = zoom.edit;
  if (!shoe) return;

  if (!shoe.hands[i]) {
    // deleting an empty bead removes the blank slot itself
    if (!dropBeadSlot(shoe, i)) return;
    entryBead.sel = -1;
    hideBeadEditor();
    saveState();
    if (zoom.open) renderZoom();
    render();
    if (!$('entry').hidden) renderEntryState(computeStats(liveHands(viewShoe())));
    flash('Blank bead ' + (i + 1) + ' removed');
    haptic();
    return;
  }

  clearBeadAt(shoe, i);
  hideBeadEditor();
  saveState();
  if (zoom.open) renderZoom();
  render();
  if (!$('entry').hidden) {
    // the owner was entering hands when they corrected this bead, so keep the
    // plate exactly as long as it was and stand the next hand in that slot
    entryBead.sel = i;
    renderEntryState(computeStats(liveHands(viewShoe())));
  }
  flash('Hand ' + (i + 1) + ' cleared · next hand fills that bead');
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
      if (cell && zoomCard().key === 'bead') openBeadEditor(Number(cell.dataset.hand), viewShoe());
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
 * Record a hand. `value` is the hand total (1-9) when the player tapped a
 * number button, or null when they tapped the win strip at the bottom of the
 * pad ("record the hand, no value"). Values are stored on the hand but never
 * touch the road engine — the roads only care about the winner.
 *
 * `slot` is the bead plate slot to write into: the one the owner tapped on the
 * entry plate, or the next free slot when nothing is picked. A slot inside the
 * plate's tail (a bead that was deleted) is filled, not skipped.
 */
function addHand(outcome, value, slot) {
  const hand = {
    o: outcome,
    bp: ui.mods.bp ? 1 : 0,
    pp: ui.mods.pp ? 1 : 0,
    nat: ui.mods.nat ? 1 : 0
  };
  const v = Number(value);
  if (value !== null && value !== undefined && v >= 0 && v <= 10) hand.v = v;

  if (proMode()) clearDeal();
  ui.mods = { bp: false, pp: false, nat: false };
  recordHand(hand, slot);
  playClip(outcome);
  haptic();
  render({ flash: outcome });
}

/**
 * Put a finished hand on the plate. `slot` is an explicitly tapped bead slot;
 * otherwise the picked slot, otherwise the first hole. Shared by the pads and
 * the pro-mode card entry, so both honour the same rules (see addHand's note).
 */
function recordHand(hand, slot) {
  const shoe = entryShoe();
  const n = beadsOf(shoe);
  const picked = (typeof slot === 'number') ? slot : entryBead.sel;
  // Honour an explicitly tapped slot (that is the whole point of tapping a blank
  // bead). With no slot picked, fall back to the first hole on the plate, not to
  // the appended index — a hole left by a delete or an undo is where the next
  // hand goes, and writing past it is what made hands appear to skip the gap.
  //
  // A picked slot also has to belong to THIS plate. entryBead.sel outlives the
  // shoe it was set on, so a bead deleted on table 1 (or in the shoe that just
  // got archived) used to drag the first hand of a brand new shoe to that same
  // index: New Shoe, one Banker win, and the plate opened on two columns of grey
  // holes with the hand at the bottom right. Anything outside the plate is
  // dropped and the hand goes where it belongs instead.
  const inPlate = picked >= 0 && picked <= n && !shoe.hands[picked];
  const at = inPlate ? picked : nextBeadIndex(shoe);
  setBeadAt(shoe, at, hand);
  entryBead.sel = -1;
  saveState();
  return at;
}

/* ---------------- pro mode: card entry ---------------- */

/**
 * Add one card to a side. The table's cards are entered as they are dealt;
 * after every card the standing (points, pairs, naturals, who leads) is
 * recomputed, and the moment the drawing rules say the hand cannot take another
 * card it is written to the plate and big road and the deal resets for the next
 * hand. That auto-settle is what "after adding each card, auto calculate"
 * needs — nothing else has to be tapped.
 */
function addCard(side, rank) {
  if (!proMode() || (side !== 'B' && side !== 'P')) return;
  if (RANKS.indexOf(rank) < 0) return;
  const suit = SUIT_KEYS.indexOf(ui.suit[side]) >= 0 ? ui.suit[side] : 'S';
  if (ui.deal[side].length >= 4) { flash('That side already has 4 cards'); return; }
  ui.deal[side].push({ r: rank, s: suit });

  const st = dealState(ui.deal.B, ui.deal.P);
  if (!st.done) {
    haptic();
    renderEntryState(computeStats(liveHands(viewShoe())));
    return;
  }

  const hand = {
    o: st.o,
    bp: st.bp ? 1 : 0,
    pp: st.pp ? 1 : 0,
    nat: st.nat ? 1 : 0,
    v: st.value,
    cards: {
      b: ui.deal.B.map((c) => ({ r: c.r, s: c.s })),
      p: ui.deal.P.map((c) => ({ r: c.r, s: c.s }))
    }
  };
  clearDeal();
  recordHand(hand);
  playClip(hand.o);
  haptic();
  const bits = [HAND_NAMES[hand.o] + ' ' + hand.v + ' pts'];
  if (hand.bp) bits.push('B pair');
  if (hand.pp) bits.push('P pair');
  if (hand.nat) bits.push('natural');
  flash(bits.join(' · '));
  render({ flash: hand.o });
}

/** Take back the last card entered for a side (before the hand settles). */
function removeCard(side) {
  const list = ui.deal[side];
  if (!list || !list.length) return;
  list.pop();
  haptic();
  renderEntryState(computeStats(liveHands(viewShoe())));
}

function undo() {
  const shoe = viewShoe();
  const live = liveHands(shoe);
  if (!live.length) { flash('Nothing to undo'); return; }
  // remove the newest hand that is still on the plate, leaving its slot blank
  for (let i = beadsOf(shoe) - 1; i >= 0; i -= 1) {
    if (shoe.hands[i]) { clearBeadAt(shoe, i); break; }
  }
  // the plate just changed underneath any armed bead choice, so drop it —
  // a stale sel pointed past the holes undo left behind and made the next hand
  // land several slots down the plate, skipping the gap it should have filled
  entryBead.sel = -1;
  clearDeal();
  saveState();
  haptic();
  render();
}

/**
 * Start a brand new game on the table being viewed. With multi table on, only
 * that table gets a fresh shoe — the other tables keep their games. With multi
 * table off it archives the current shoe exactly as before.
 */
function newShoe() {
  // a fresh plate starts empty: any bead picked for the next hand belonged to
  // the shoe being archived
  entryBead.sel = -1;
  clearDeal();
  if (state.settings.multiTable) {
    const i = viewIndex();
    const current = slotShoe(i);
    if (current && current.hands.length === 0) { flash('Shoe already empty'); return; }
    const shoe = makeShoe();
    state.shoes.unshift(shoe);
    slots()[i] = shoe.id;
    state.activeId = shoe.id;
    state.settings.viewTable = i;
    trimShoes();
    saveState();
    closeSheets();
    render();
    flash('New shoe on ' + tableLabel(i));
    return;
  }

  const current = state.shoes.find((s) => s.id === state.activeId);
  if (current && current.hands.length === 0) { flash('Shoe already empty'); return; }
  const shoe = makeShoe();
  state.shoes.unshift(shoe);
  state.activeId = shoe.id;
  trimShoes();
  saveState();
  closeSheets();
  render();
  flash('New shoe started');
}

/** Drop the oldest games first, but never a game that sits on a table now. */
function trimShoes() {
  if (state.shoes.length <= MAX_SHOES) return;
  const onTable = slots().filter(Boolean);
  for (let i = state.shoes.length - 1; i >= 0 && state.shoes.length > MAX_SHOES; i -= 1) {
    const id = state.shoes[i].id;
    if (onTable.indexOf(id) < 0 && id !== state.activeId) state.shoes.splice(i, 1);
  }
}


/* ---------------- entry pad ---------------- */

const PADS = [
  { o: 'B', cls: 'b', name: 'Banker' },
  { o: 'P', cls: 'p', name: 'Player' }
];
/* 1-9 only: a hand cannot win on 0 or 10, so those keys were dead weight on the
   pad and are gone. Kept in one place because the bead editor uses it too. */
const PAD_VALUES = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/**
 * One large pad per side (Banker, Player): name + running count, a 1-9 value
 * grid, and the win strip along the bottom ("Banker Win" / "Player Win") that
 * records the hand with no value. The third column is the bead plate + Tie
 * button, not a third pad.
 */
function buildPads() {
  const wrap = $('pads');
  wrap.innerHTML = '';
  if (proMode()) { buildProPads(wrap); return; }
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
        '" aria-label="Record a ' + p.name + ' win with no value">' +
        '<span>' + p.name + ' Win</span></button>';
    pad.innerHTML = html;
    wrap.appendChild(pad);
  });
}

/**
 * Pro-mode pads: each side gets its card buttons — four suits (pick the suit,
 * then tap the rank) and A..K — plus the same "Banker Win" / "Player Win" strip
 * for a hand the owner only knows the winner of. There is no value grid: the
 * points are computed from the cards, so the 1-9 keys would be meaningless.
 */
function buildProPads(wrap) {
  PADS.forEach((p) => {
    const pad = document.createElement('section');
    pad.className = 'pad pad-' + p.cls + ' pad-pro';
    pad.dataset.o = p.o;
    let suits = '';
    SUITS.forEach((s) => {
      suits += '<button class="card-suit' + (s.red ? ' red' : '') + '" type="button" data-o="' + p.o +
        '" data-s="' + s.key + '" aria-pressed="' + (ui.suit[p.o] === s.key ? 'true' : 'false') +
        '" aria-label="' + p.name + ' suit ' + s.name + '">' + s.glyph + '</button>';
    });
    let ranks = '';
    RANKS.forEach((r) => {
      ranks += '<button class="card-rank" type="button" data-o="' + p.o + '" data-r="' + r +
        '" aria-label="' + p.name + ' card ' + r + '">' + r + '</button>';
    });
    pad.innerHTML =
      '<header class="pad-head">' +
        '<span class="pad-name">' + p.name + '</span>' +
        '<b class="pad-count" id="o-' + p.cls + '">0</b>' +
      '</header>' +
      '<div class="pad-cards" id="e-cards-' + p.cls + '"></div>' +
      '<div class="pad-suits" role="group" aria-label="' + p.name + ' suit">' + suits + '</div>' +
      '<div class="pad-ranks" role="group" aria-label="' + p.name + ' card">' + ranks + '</div>' +
      '<button class="pad-blank" type="button" data-o="' + p.o +
        '" aria-label="Record a ' + p.name + ' win without cards">' +
        '<span>' + p.name + ' Win</span></button>';
    wrap.appendChild(pad);
  });
}

/** Pro mode: switch the pads between card entry and the 1-9 value grid. */
function setProMode(on) {
  state.settings.proMode = !!on;
  clearDeal();
  ui.mods = { bp: false, pp: false, nat: false };
  saveState();
  buildPads();
  updateMenuLabels();
  render();
  if (!$('entry').hidden) renderEntryState(computeStats(liveHands(viewShoe())));
  flash(on ? 'Pro mode on · enter every card' : 'Pro mode off');
  haptic();
}

/* ---------------- entry overlay ---------------- */

function openEntry() {
  ui.mods = { bp: false, pp: false, nat: false };
  clearDeal();
  $('entry').hidden = false;
  // Render from the VIEW shoe, never the write shoe: entryShoe() mints a game
  // for an empty table, and minting here meant merely opening the sheet gave
  // every table a game. The viewed table keeps its own plate either way, and
  // the game is minted the moment a hand is actually entered.
  renderEntryState(computeStats(viewShoe().hands));
}

function closeEntry() {
  $('entry').hidden = true;
  clearDeal();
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

/**
 * Put a scanned plate on a table of its own. Importing used to append the beads
 * to the table on screen, which mixed a photo into a game in progress; the
 * scanned hands now always start a fresh game and the view follows it.
 *
 * With multi table on the new game takes an empty table (never the one that is
 * showing), or — when all three hold a game — the next table round, whose game
 * stays in History. With multi table off the fresh game becomes the active shoe
 * and the previous game is archived exactly like New Shoe.
 */
function importScan() {
  const seq = scanSequence();
  if (!seq.length) return;
  entryBead.sel = -1;
  clearDeal();
  const shoe = makeShoe();
  seq.forEach((hand) => shoe.hands.push({ o: hand.o }));
  beadsOf(shoe);
  state.shoes.unshift(shoe);

  let where = '';
  if (state.settings.multiTable) {
    const here = viewIndex();
    let slot = -1;
    // prefer a table that holds no game at all, starting next to the shown one
    for (let k = 1; k <= TABLE_COUNT; k += 1) {
      const i = (here + k) % TABLE_COUNT;
      if (!slotShoe(i)) { slot = i; break; }
    }
    // every table is busy: the next one round takes it (its game stays in History)
    if (slot < 0) slot = nextTableIndex();
    slots()[slot] = shoe.id;
    state.settings.viewTable = slot;
    state.activeId = shoe.id;
    where = tableLabel(slot);
  } else {
    state.activeId = shoe.id;
  }
  trimShoes();
  saveState();
  const n = seq.length;
  closeScan();
  render();
  flash('Imported ' + n + ' hands · ' + (where || 'new game'));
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

function openMenu() { $('toast').hidden = true; updateMenuLabels(); $('menu').hidden = false; }
function openHistory() { $('toast').hidden = true; renderHistory(); $('history').hidden = false; }
function closeSheets() {
  $('menu').hidden = true;
  $('history').hidden = true;
  $('details').hidden = true;
  $('stats-sheet').hidden = true;
}

function updateMenuLabels() {
  $('m-sound-state').textContent = state.settings.sound ? 'On' : 'Off';
  $('m-haptics-state').textContent = state.settings.haptics ? 'On' : 'Off';
  $('m-invert-state').textContent = state.settings.invert ? 'On' : 'Off';
  $('m-pro-state').textContent = proMode() ? 'On' : 'Off';
  const cur = computeStats(liveHands(viewShoe())).total;
  $('m-stats-meta').textContent = cur ? cur + ' hand' + (cur === 1 ? '' : 's') + ' · this game' : 'This game';
  $('m-bead-style-state').textContent = beadStyleLabel();
  const style = beadStyle();
  document.querySelectorAll('#m-bead-style [data-style]').forEach((btn) => {
    btn.setAttribute('aria-pressed', btn.dataset.style === style ? 'true' : 'false');
    const hit = BEAD_STYLES.find((s) => s.key === btn.dataset.style);
    if (hit) btn.title = hit.hint;
  });
  $('m-build').textContent = APP_BUILD + ' · shell ' + SHELL_REV +
    (window.__NATIVE__ ? ' · app' : ' · browser');
  const archived = state.shoes.filter((s) => s.id !== state.activeId && s.hands.length);
  renderMenuSlots();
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

/* ---------------- settings: multi table + table summary ----------------
   The menu toggle turns the feature on; under it, one line per table shows
   which game that slot is showing, with Edit details right there. `slug` is
   what the bottom-bar button prints, so the board itself names the table. */

function detailSummary(shoe) {
  const d = detailOf(shoe);
  const bits = [];
  if (d.loc) bits.push(d.loc);
  const money = (n) => (n === 0 || n ? String(n) : '');
  if (money(d.min) || money(d.max)) {
    bits.push(((money(d.min) || '?') + '–' + (money(d.max) || '?')) + ' bet');
  }
  if (money(d.win) || money(d.loss)) {
    bits.push('W ' + (money(d.win) || '0') + ' / L ' + (money(d.loss) || '0'));
  }
  return bits.join(' · ');
}

function renderMenuSlots() {
  $('m-multi-state').textContent = state.settings.multiTable ? 'On' : 'Off';
  const list = $('m-tables');
  list.hidden = !state.settings.multiTable;
  if (!state.settings.multiTable) { list.innerHTML = ''; renderTableBtn(); return; }

  list.innerHTML = '';
  for (let i = 0; i < TABLE_COUNT; i += 1) {
    const shoe = slotShoe(i);
    const showing = i === viewIndex();
    const st = shoe ? computeStats(liveHands(shoe)) : null;
    const d = detailOf(shoe);
    const sum = detailSummary(shoe);
    const row = document.createElement('div');
    row.className = 'slot-row' + (showing ? ' current' : '') + (shoe ? '' : ' empty');
    row.innerHTML =
      '<span class="slot-num">' + (i + 1) + '</span>' +
      '<div class="slot-main">' +
        '<b>' + escapeHtml(d.name || (shoe ? (showing ? 'Showing now' : 'Table ' + (i + 1)) : 'Empty table')) + '</b>' +
        '<small>' + (shoe
          ? (st.total + ' hands · B ' + st.B + ' / P ' + st.P + ' / T ' + st.T + (sum ? ' · ' + escapeHtml(sum) : ''))
          : 'Tap Edit to give it a game') + '</small>' +
      '</div>' +
      '<div class="slot-actions">' +
        (shoe && !showing ? '<button class="mini-btn" data-show="' + i + '">Show</button>' : '') +
        '<button class="mini-btn" data-edit="' + i + '">Edit</button>' +
      '</div>';
    list.appendChild(row);
  }

  list.querySelectorAll('[data-show]').forEach((btn) => {
    btn.addEventListener('click', () => { setViewTable(Number(btn.dataset.show)); renderMenuSlots(); });
  });
  list.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openDetails(Number(btn.dataset.edit)));
  });
  renderTableBtn();
}

/**
 * The bottom-bar table button names the table currently ON SCREEN, so the bar
 * always tells you which game the board is showing; the tooltip and the screen
 * reader label name the table a tap moves you to. (It used to name the target,
 * which read as the bar being one table ahead of the board.) With multi table
 * off the button is hidden, and it goes with the invert swap.
 */
function renderTableBtn() {
  const btn = $('btn-table');
  if (!btn) return;
  btn.hidden = !state.settings.multiTable;
  if (!state.settings.multiTable) return;
  const here = viewIndex();
  const next = nextTableIndex();
  btn.textContent = tableLabel(here);
  btn.title = 'Showing ' + tableLabel(here) + ' — tap for ' + tableLabel(next);
  btn.setAttribute('aria-label', 'Showing ' + tableLabel(here) + ', tap to show ' + tableLabel(next));
}

/** Invert: swap the Banker and Player colours once, for the whole app. */
function setInvert(on) {
  state.settings.invert = !!on;
  document.documentElement.classList.toggle('invert', state.settings.invert);
  saveState();
  render();
  haptic();
}

/**
 * Bead plate style. Only the mark's paint changes, so every plate has to be
 * repainted: the scoreboard bead plate, the plate inside the entry sheet (which
 * is already open when the owner tries a style) and the enlarged bead card.
 */
function setBeadStyle(key) {
  if (BEAD_STYLE_KEYS.indexOf(key) < 0 || key === beadStyle()) return;
  state.settings.beadStyle = key;
  saveState();
  render();
  if (!$('entry').hidden) renderEntryState(computeStats(liveHands(viewShoe())));
  if (zoom.open) renderZoom();
  updateMenuLabels();
  haptic();
}

function renderInvertBtn() {
  const btn = $('btn-invert');
  if (!btn) return;
  btn.classList.toggle('on', !!state.settings.invert);
  btn.setAttribute('aria-pressed', state.settings.invert ? 'true' : 'false');
  btn.title = state.settings.invert
    ? 'Colours inverted: Banker blue, Player red — tap to restore'
    : 'Invert colours: Banker blue, Player red';
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function renderHistory() {
  const list = $('h-list');
  const shoes = state.shoes.filter((s) => s.hands.length);
  const multi = state.settings.multiTable;
  if (!shoes.length) {
    list.innerHTML = '<div class="empty-note">No shoes recorded yet.</div>';
    return;
  }
  list.innerHTML = '';
  shoes.forEach((shoe) => {
    const st = computeStats(liveHands(shoe));
    const isActive = shoe.id === state.activeId;
    const at = slotOfShoe(shoe.id);
    const d = detailOf(shoe);
    const sum = detailSummary(shoe);
    const tags = [];
    tags.push(st.total + ' hands · B ' + st.B + ' / P ' + st.P + ' / T ' + st.T +
      ' · pairs ' + st.bp + '/' + st.pp + ' · natural ' + st.nat);
    if (sum) tags.push(escapeHtml(sum));

    // table buttons sit to the LEFT of Open; the one holding this game is lit
    let slots = '';
    if (multi) {
      for (let i = 0; i < TABLE_COUNT; i += 1) {
        slots += '<button class="mini-btn slot-btn' + (at === i ? ' on' : '') +
          '" data-slot="' + i + '" data-shoe="' + shoe.id + '" title="Show this game on table ' + (i + 1) + '">T' + (i + 1) + '</button>';
      }
    }

    const row = document.createElement('div');
    row.className = 'shoe-row';
    // the date is always shown: naming a table used to replace it, so the row
    // lost the one thing that told two games apart
    row.innerHTML =
      '<div class="sr-main">' +
        '<b>' + (d.name ? escapeHtml(d.name) + ' · ' : '') +
          '<span class="sr-date">' + escapeHtml(fmtDate(shoe.startedAt)) + '</span>' +
          (isActive ? ' · current' : '') +
          (at >= 0 ? ' · <span class="sr-slot">Table ' + (at + 1) + '</span>' : '') + '</b>' +
        '<small>' + tags.join(' · ') + '</small>' +
      '</div>' +
      '<div class="sr-actions">' +
        (multi ? slots : '') +
        '<button class="mini-btn" data-edit="' + shoe.id + '">Edit</button>' +
        (isActive ? '' : '<button class="mini-btn" data-open="' + shoe.id + '">Open</button>') +
        '<button class="mini-btn danger" data-del="' + shoe.id + '">Delete</button>' +
      '</div>';
    list.appendChild(row);
  });

  list.querySelectorAll('[data-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.open;
      const at = slotOfShoe(id);
      // with three tables in play a game that sits on none of them cannot be
      // shown; say so instead of closing the sheet and changing nothing
      if (state.settings.multiTable && at < 0) {
        closeSheets();
        flash('Not on a table — tap T1/T2/T3 to show this game');
        return;
      }
      state.activeId = id;
      if (state.settings.multiTable && at >= 0) state.settings.viewTable = at;
      saveState();
      closeSheets();
      render();
      flash('Shoe loaded');
    });
  });
  list.querySelectorAll('[data-slot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      assignSlot(Number(btn.dataset.slot), btn.dataset.shoe);
      renderHistory();
      flash('Table ' + (Number(btn.dataset.slot) + 1) + ' set');
    });
  });
  list.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openDetailsForShoe(btn.dataset.edit));
  });
  list.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.del;
      state.shoes = state.shoes.filter((s) => s.id !== id);
      slots().forEach((sid, i) => { if (sid === id) slots()[i] = null; });
      if (state.activeId === id) state.activeId = state.shoes[0] ? state.shoes[0].id : null;
      syncActive();
      saveState();
      renderHistory();
      renderMenuSlots();
      render();
      flash('Shoe deleted');
    });
  });
}

/* ---------------- statistics screen ----------------
   One screen for the game on the board, in both input modes. The hand counts,
   pair/natural counts and the "hands since…" streaks come from the hand flags
   every hand carries (pro mode fills the same flags from the cards); the card
   and suit counts come from the cards stored by pro mode, so they are only
   shown as a matrix when at least one hand has card data. */

/** Hands played since the last hand matching pred: 0 = the last hand, null = never. */
function handsSince(hands, pred) {
  for (let i = hands.length - 1; i >= 0; i -= 1) {
    if (pred(hands[i])) return hands.length - 1 - i;
  }
  return null;
}

function cardStats(hands) {
  const rank = {};
  RANKS.forEach((r) => { rank[r] = 0; });
  const suit = {};
  SUIT_KEYS.forEach((s) => { suit[s] = 0; });
  const cell = {};
  SUITS.forEach((s) => {
    cell[s.key] = {};
    RANKS.forEach((r) => { cell[s.key][r] = 0; });
  });
  let total = 0;
  let withCards = 0;
  let bCards = 0;
  let pCards = 0;
  (hands || []).forEach((h) => {
    if (!h || !h.cards) return;
    const b = h.cards.b || [];
    const p = h.cards.p || [];
    if (!b.length && !p.length) return;
    withCards += 1;
    b.concat(p).forEach((c) => {
      if (!c || RANKS.indexOf(c.r) < 0 || SUIT_KEYS.indexOf(c.s) < 0) return;
      rank[c.r] += 1;
      suit[c.s] += 1;
      cell[c.s][c.r] += 1;
      total += 1;
    });
    bCards += b.length;
    pCards += p.length;
  });
  return { rank: rank, suit: suit, cell: cell, total: total, withCards: withCards, bCards: bCards, pCards: pCards };
}

function statPct(n, total) {
  if (!total) return '—';
  return (Math.round((n / total) * 1000) / 10).toFixed(1) + '%';
}

function statCell(label, value, sub) {
  return '<div class="sx-cell"><span>' + escapeHtml(label) + '</span><b>' + escapeHtml(String(value)) + '</b>' +
    (sub ? '<em>' + escapeHtml(String(sub)) + '</em>' : '') + '</div>';
}

function renderStatsSheet() {
  const shoe = viewShoe();
  const hands = liveHands(shoe);
  const st = computeStats(hands);
  const cs = cardStats(hands);
  const d = detailOf(shoe);
  const where = d.name || (state.settings.multiTable ? tableLabel(viewIndex()) : 'Current game');
  $('sx-title').textContent = 'Statistics · ' + where;

  const since = {
    bp: handsSince(hands, (h) => h.bp),
    pp: handsSince(hands, (h) => h.pp),
    tie: handsSince(hands, (h) => h.o === 'T'),
    nat: handsSince(hands, (h) => h.nat)
  };
  const sinceCell = (label, n) => statCell(label, n === null ? '—' : n,
    n === null ? 'none yet' : (n === 1 ? 'hand ago' : 'hands ago'));

  let html = '';
  if (!hands.length) {
    html += '<p class="sx-note">No hands recorded yet — the statistics fill in as the game is played.</p>';
  }
  html +=
    '<section class="sx-sec"><h4>Hands</h4><div class="sx-grid">' +
      statCell('Hands played', st.total) +
      statCell('Banker wins', st.B, statPct(st.B, st.total)) +
      statCell('Player wins', st.P, statPct(st.P, st.total)) +
      statCell('Ties', st.T, statPct(st.T, st.total)) +
      statCell('Banker pairs', st.bp, statPct(st.bp, st.total)) +
      statCell('Player pairs', st.pp, statPct(st.pp, st.total)) +
      statCell('Naturals', st.nat, statPct(st.nat, st.total)) +
    '</div></section>' +
    '<section class="sx-sec"><h4>Hands since the last</h4><div class="sx-grid">' +
      sinceCell('Banker Pair', since.bp) +
      sinceCell('Player Pair', since.pp) +
      sinceCell('Tie', since.tie) +
      sinceCell('Natural', since.nat) +
    '</div></section>' +
    '<section class="sx-sec"><h4>Cards</h4>';
  if (!cs.total) {
    html += '<p class="sx-note">No card data yet. Turn on <b>Pro Mode</b> and enter the cards dealt to count ' +
      'every rank and suit — wins, pairs, naturals and the streaks above work in both modes.</p>';
  } else {
    html += '<p class="sx-note">' + cs.total + ' cards from ' + cs.withCards + ' of ' + st.total +
      ' hands · Banker ' + cs.bCards + ' / Player ' + cs.pCards + ' · ' +
      SUITS.map((s) => '<span class="' + (s.red ? 'sx-red' : '') + '">' + s.glyph + '</span> ' + cs.suit[s.key]).join(' · ') +
      '</p>';
    html += '<div class="sx-cards-wrap"><table class="sx-cards"><thead><tr><th></th>' +
      RANKS.map((r) => '<th>' + r + '</th>').join('') + '<th>Total</th></tr></thead><tbody>';
    SUITS.forEach((s) => {
      const subtotal = RANKS.reduce((n, r) => n + cs.cell[s.key][r], 0);
      html += '<tr><th class="' + (s.red ? 'sx-red' : '') + '" title="' + s.name + '">' + s.glyph + '</th>' +
        RANKS.map((r) => {
          const n = cs.cell[s.key][r];
          return '<td' + (n ? '' : ' class="zero"') + '>' + n + '</td>';
        }).join('') +
        '<td class="sx-tot">' + subtotal + '</td></tr>';
    });
    html += '</tbody><tfoot><tr><th>Total</th>' +
      RANKS.map((r) => '<td>' + cs.rank[r] + '</td>').join('') +
      '<td>' + cs.total + '</td></tr></tfoot></table></div>';
  }
  html += '</section>';
  $('sx-body').innerHTML = html;
}

function openStatsSheet() {
  $('toast').hidden = true;
  renderStatsSheet();
  $('stats-sheet').hidden = false;
}

/* ---------------- wiring ---------------- */

function bind() {
  bindScan();
  bindZoom();
  bindPages();
  $('btn-add').addEventListener('click', openEntry);
  $('btn-menu').addEventListener('click', openMenu);
  $('e-close').addEventListener('click', closeEntry);
  $('e-undo').addEventListener('click', () => {
    undo();
    renderEntryState(computeStats(liveHands(viewShoe())));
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
  $('m-multi').addEventListener('click', () => setMultiTable(!state.settings.multiTable));
  $('m-invert').addEventListener('click', () => {
    setInvert(!state.settings.invert);
    updateMenuLabels();
  });

  // bead plate style: one chip per style, each drawn in that style so the
  // owner picks what they see instead of guessing from a name
  $('m-bead-style').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-style]');
    if (!btn) return;
    setBeadStyle(btn.dataset.style);
    flash('Beads: ' + beadStyleLabel());
  });

  // pro mode: card-by-card entry on the Hand Entry screen
  $('m-pro').addEventListener('click', () => setProMode(!proMode()));

  // statistics sheet for the game on the board (both input modes)
  $('m-stats').addEventListener('click', () => { closeSheets(); openStatsSheet(); });
  $('sx-close').addEventListener('click', () => { $('stats-sheet').hidden = true; });
  $('stats-sheet').addEventListener('click', (ev) => { if (ev.target.id === 'stats-sheet') $('stats-sheet').hidden = true; });

  $('btn-invert').addEventListener('click', () => {
    setInvert(!state.settings.invert);
    flash(state.settings.invert ? 'Colours inverted' : 'Colours restored');
  });

  $('btn-table').addEventListener('click', () => {
    setViewTable(nextTableIndex());
    renderMenuSlots();
  });

  $('d-save').addEventListener('click', saveDetails);
  $('d-reset').addEventListener('click', clearDetails);
  $('d-close').addEventListener('click', closeDetails);
  $('details').addEventListener('click', (ev) => { if (ev.target.id === 'details') closeDetails(); });

  // value buttons and the plain bottom strip both record a hand; in pro mode
  // the same three handlers serve the suit picker, the card ranks and the
  // per-side "take back last card" key
  $('pads').addEventListener('click', (ev) => {
    const suit = ev.target.closest('.card-suit');
    if (suit) {
      if (SUIT_KEYS.indexOf(suit.dataset.s) >= 0) ui.suit[suit.dataset.o] = suit.dataset.s;
      renderEntryState(computeStats(liveHands(viewShoe())));
      return;
    }
    const rank = ev.target.closest('.card-rank');
    if (rank) { addCard(rank.dataset.o, rank.dataset.r); return; }
    const back = ev.target.closest('.card-back');
    if (back) { removeCard(back.dataset.o); return; }
    const num = ev.target.closest('.num');
    if (num) { addHand(num.dataset.o, Number(num.dataset.v)); return; }
    const blank = ev.target.closest('.pad-blank');
    if (blank) addHand(blank.dataset.o, null);
  });

  // the bead plate took the Tie pad's place, so Tie is its own button
  $('e-tie').addEventListener('click', () => addHand('T'));

  // tapping a bead is the whole point of keeping the plate in the entry sheet:
  // a filled bead opens the hand editor, and a blank one opens the same editor
  // in its "empty" form so a hand can be put in that exact slot (and a hole can
  // be tapped rather than looking dead). Every drawn cell is live now, so there
  // is no slotInUse() gate here.
  $('e-bead').addEventListener('click', (ev) => {
    const cell = ev.target.closest('[data-bead]');
    if (!cell) return;
    // Every drawn cell is a slot the owner can fill, and the tapped index is
    // honoured exactly (PR#12: a blank bead far out on the plate puts the hand
    // THERE, not at the end of the shoe). The plate fills its panel, so a tap
    // far to the right of a short shoe leaves the beads in between as holes —
    // that is the documented trade, see baccarat-pr12.js.
    const i = Number(cell.dataset.bead);
    const shoe = viewShoe();
    if (shoe.hands[i]) entryBead.sel = -1;
    openBeadEditor(i, shoe);
    flash('Bead ' + (i + 1), 'flash');
    haptic();
  });

  window.addEventListener('resize', () => {
    if ($('entry').hidden) return;
    renderEntryPlate(viewShoe(), computeStats(liveHands(viewShoe())));
  });

  document.querySelectorAll('.mod').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.mod;
      ui.mods[m] = !ui.mods[m];
      renderEntryState(computeStats(liveHands(viewShoe())));
    });
  });

  ['menu', 'history', 'stats-sheet'].forEach((id) => {
    $(id).addEventListener('click', (ev) => { if (ev.target.id === id) closeSheets(); });
  });

  /* Keyboard.
     Two rules keep the shortcuts out of places they do not belong. A text field
     owns every key it can type: typing "VIP 7" into a table name used to eat
     the space AND open the Hand Entry sheet underneath the details sheet (the
     entry overlay sits at z-index 40, the sheet at 60, so the sheet looked
     frozen and the entry screen was waiting behind it on Save). And a sheet that
     covers the board owns Enter/Space, so a shortcut can never open a layer
     underneath an open sheet. Escape is the one key that always works: it closes
     the TOPMOST layer, bead editor first, then the enlarged card, then whatever
     sheet is up. */
  window.addEventListener('keydown', (ev) => {
    const key = ev.key ? ev.key.toLowerCase() : '';
    const el = ev.target;
    const entryOpen = !$('entry').hidden;
    const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ||
      el.tagName === 'SELECT' || el.isContentEditable);
    const sheetOpen = !$('scan').hidden || !$('menu').hidden ||
      !$('history').hidden || !$('details').hidden || !$('stats-sheet').hidden;

    if (key === 'escape') {
      ev.preventDefault();
      if (!$('z-edit').hidden) hideBeadEditor();
      else if (zoom.open) closeZoom();
      else if (!$('scan').hidden) closeScan();
      else if (!$('details').hidden) closeDetails();
      else if (entryOpen) closeEntry();
      else closeSheets();
      return;
    }

    // a field keeps every other key: no shortcut may eat a character
    if (typing) return;

    // the enlarged card owns the keyboard while it is open
    if (zoom.open) {
      if (key === 'arrowleft') {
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

    // arrow keys page between the scoreboard and the chart when nothing else
    // owns the keyboard (the enlarged card already handled them above)
    if (!entryOpen && !sheetOpen && (key === 'arrowright' || key === 'arrowleft')) {
      ev.preventDefault();
      setPage(key === 'arrowright' ? 1 : 0, true);
      return;
    }

    if (!entryOpen) {
      // a focused button already does its own thing with Enter/Space, and a
      // sheet over the board must keep the board's shortcuts out
      const onControl = !!(el && el.closest && el.closest('button, .btn, a, [role="button"]'));
      const free = !onControl && !sheetOpen;
      if (free && (key === 'enter' || key === ' ')) {
        ev.preventDefault();
        openEntry();
        return;
      }
      if (free && (ev.ctrlKey || ev.metaKey) && key === 'z') {
        ev.preventDefault();
        undo();
      }
      return;
    }

    if (key === 'b' || key === '1') addHand('B');
    else if (key === 'p' || key === '2') addHand('P');
    else if (key === 't' || key === '3') addHand('T');
    else if (!proMode() && key === '4') { ui.mods.bp = !ui.mods.bp; renderEntryState(computeStats(liveHands(viewShoe()))); }
    else if (!proMode() && key === '5') { ui.mods.pp = !ui.mods.pp; renderEntryState(computeStats(liveHands(viewShoe()))); }
    else if (!proMode() && key === '6') { ui.mods.nat = !ui.mods.nat; renderEntryState(computeStats(liveHands(viewShoe()))); }
    else if ((ev.ctrlKey || ev.metaKey) && key === 'z') {
      ev.preventDefault();
      undo();
      renderEntryState(computeStats(liveHands(viewShoe())));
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
  // the saved colour choice has to be on the root before the first paint, or
  // the board flashes the default red/blue and then swaps
  document.documentElement.classList.toggle('invert', !!state.settings.invert);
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
