/* ============================================================
   Bead plate reader — find the bead plate in a photo and read it

   Why colour classification and not OCR: a bead plate carries no text
   that matters. Each cell is a saturated disc — red, blue or green —
   and the colour alone is the whole meaning. There is nothing to
   recognise, so the work is geometry, not character recognition.

   Pipeline
     1. classify every pixel to red / blue / green / none (hue + sat)
     2. find the lattice: independent x and y pitch from the projections'
        autocorrelation, then the phase that maximises cell coverage
     3. score candidate lattices by how *solid* the cells are — a bead
        plate is the only grid whose cells are filled discs (a big road
        is a hollow ring, a derived road is a small mark), so solidity
        separates the plate from every other grid on the screen
     4. extend the plate to its contiguous run of columns, sample each
        cell on an annulus (beads often carry a white digit in the
        middle), classify, and emit the hand sequence in bead order:
        top to bottom through six rows, then the next column

   Everything here is pure: pixels in, numbers out. No DOM, no canvas,
   so tools/test-reader.js can prove it on synthetic plates and on real
   photographs without a browser.
   ============================================================ */

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.Reader = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ROWS = 6;

  /* ---------------- colour classification ---------------- */

  // Hue windows, degrees. Deliberately wide: a photographed monitor shifts
  // and desaturates these a lot (glare, moiré, white balance).
  var RED = [0, 22];
  var RED2 = [332, 360];
  var BLUE = [194, 262];
  var GREEN = [76, 172];

  var MIN_SAT = 0.34;   // below this a pixel is background, not a bead
  var MIN_VAL = 0.14;

  function inRange(h, lo, hi) { return h >= lo && h <= hi; }

  /**
   * Classify one pixel.
   * Returns { c, w }: c is 0 red / 1 blue / 2 green / -1 none, and w is a
   * 0..1 weight (saturation above the floor) so washed-out beads still
   * vote, just weakly.
   */
  function classifyRGB(r, g, b) {
    var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    var v = mx / 255;
    if (v < MIN_VAL) return { c: -1, w: 0 };
    var d = mx - mn;
    var s = mx === 0 ? 0 : d / mx;
    if (s < MIN_SAT) return { c: -1, w: 0 };

    var h;
    if (d === 0) h = 0;
    else if (mx === r) h = 60 * (((g - b) / d) % 6);
    else if (mx === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;

    var c = -1;
    if (inRange(h, RED[0], RED[1]) || inRange(h, RED2[0], RED2[1])) c = 0;
    else if (inRange(h, BLUE[0], BLUE[1])) c = 1;
    else if (inRange(h, GREEN[0], GREEN[1])) c = 2;
    if (c < 0) return { c: -1, w: 0 };

    var w = (s - MIN_SAT) / (0.72 - MIN_SAT);
    if (w > 1) w = 1;
    if (w < 0.05) w = 0.05;
    return { c: c, w: w };
  }

  /** Per-pixel classification of an ImageData-like {data,width|w,height|h}. */
  function makeMask(img) {
    var W = img.width || img.w;
    var H = img.height || img.h;
    var n = W * H;
    var cls = new Int8Array(n);
    var conf = new Float32Array(n);
    var d = img.data;
    for (var i = 0, p = 0; i < n; i += 1, p += 4) {
      var k = classifyRGB(d[p], d[p + 1], d[p + 2]);
      cls[i] = k.c;
      conf[i] = k.w;
    }
    return { w: W, h: H, cls: cls, conf: conf };
  }

  /* ---------------- cell sampling ---------------- */

  // Dense disc sample: rings out to 0.40 of the pitch stay inside a cell (a
  // bead is drawn at ~0.42 pitch) while covering enough area that a white
  // digit hole in the middle, a ring-shaped bead or a soft blur cannot swing
  // the vote. Area, not a single probe, is what makes this stable.
  var RINGS = [0.0, 0.13, 0.26, 0.38];
  var PER_RING = [1, 8, 12, 16];
  var UNIT = (function () {
    var pts = [];
    for (var r = 0; r < RINGS.length; r += 1) {
      var n = PER_RING[r];
      for (var a = 0; a < n; a += 1) {
        var t = (a / n) * Math.PI * 2;
        pts.push([Math.cos(t) * RINGS[r], Math.sin(t) * RINGS[r]]);
      }
    }
    return pts;
  }());
  var UNIT_N = UNIT.length;

  /**
   * Sample one cell of the given pitch centred at cx, cy.
   * Returns per-class weighted sums, overall coverage, and hit counts.
   */
  function sampleCell(mask, cx, cy, pitch) {
    var f = [0, 0, 0];
    var total = 0;
    var hits = 0;
    var W = mask.w;
    var H = mask.h;
    for (var i = 0; i < UNIT_N; i += 1) {
      var u = UNIT[i];
      var x = Math.round(cx + u[0] * pitch);
      var y = Math.round(cy + u[1] * pitch);
      total += 1;
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      var idx = y * W + x;
      var c = mask.cls[idx];
      if (c >= 0) { f[c] += mask.conf[idx]; hits += 1; }
    }
    var cov = total ? (f[0] + f[1] + f[2]) / total : 0;
    void hits;
    return { f: f, cov: cov };
  }

  /* ---------------- pitch ---------------- */

  function projections(mask, x0, y0, x1, y1) {
    var col = new Float64Array(mask.w);
    var row = new Float64Array(mask.h);
    for (var y = y0; y < y1; y += 1) {
      var base = y * mask.w;
      for (var x = x0; x < x1; x += 1) {
        var v = mask.conf[base + x];
        if (v > 0) { col[x] += v; row[y] += v; }
      }
    }
    return { col: col, row: row, x0: x0, x1: x1, y0: y0, y1: y1 };
  }

  /**
   * Dominant period of a 1D profile.
   *
   * Runs on the first difference of the profile, not the profile itself: a
   * column of beads is a slow wide hump per cell, and autocorrelating the hump
   * leaves a broad plateau at low lags that swamps the real pitch. Differencing
   * turns each bead into a pair of edges and leaves a sharp peak exactly at the
   * cell pitch. Then the peak is refined parabolically and checked against its
   * own divisors so a strong second harmonic cannot masquerade as the pitch.
   */
  function dominantPeriod(prof) {
    var n = prof.length;
    if (n < 24) return 0;
    var diff = new Float64Array(n - 1);
    var i;
    var mean = 0;
    for (i = 0; i < n - 1; i += 1) { diff[i] = prof[i + 1] - prof[i]; mean += diff[i]; }
    mean /= (n - 1) || 1;
    var c = new Float64Array(n - 1);
    var energy = 0;
    for (i = 0; i < n - 1; i += 1) { c[i] = diff[i] - mean; energy += c[i] * c[i]; }
    if (energy <= 1e-6) return 0;

    var minLag = 4;
    var maxLag = Math.floor(n / 3);
    if (maxLag <= minLag) return 0;
    var ac = new Float64Array(maxLag + 2);
    for (var L = minLag; L <= maxLag; L += 1) {
      var num = 0;
      var den = 0;
      for (i = 0; i + L < c.length; i += 1) { num += c[i] * c[i + L]; den += c[i] * c[i]; }
      ac[L] = den > 1e-9 ? num / den : 0;
    }

    var best = 0;
    var bestLag = 0;
    for (L = minLag + 1; L < maxLag; L += 1) {
      if (ac[L] >= ac[L - 1] && ac[L] >= ac[L + 1] && ac[L] > best) { best = ac[L]; bestLag = L; }
    }
    if (!bestLag || best < 0.2) return 0;

    // a peak at twice the true pitch (two cells look alike) is common; drop a
    // divisor only when it is nearly as strong, so a real 2x plateau is kept
    for (var k = 2; k <= 3; k += 1) {
      var half = Math.round(bestLag / k);
      if (half >= minLag && ac[half] > best * 0.9) { bestLag = half; break; }
    }

    var y0 = ac[bestLag - 1] || 0;
    var y1 = ac[bestLag];
    var y2 = ac[bestLag + 1] || 0;
    var den2 = (y0 - 2 * y1 + y2);
    var delta = Math.abs(den2) > 1e-9 ? 0.5 * (y0 - y2) / den2 : 0;
    if (!isFinite(delta) || Math.abs(delta) > 0.5) delta = 0;
    return { period: bestLag + delta, strength: best };
  }

  /* ---------------- lattice search ---------------- */

  /** Summed-area table of the confidence mask, so any box mean is O(1). */
  function integral(mask) {
    var W = mask.w;
    var H = mask.h;
    var S = new Float64Array((W + 1) * (H + 1));
    for (var y = 0; y < H; y += 1) {
      var run = 0;
      for (var x = 0; x < W; x += 1) {
        run += mask.conf[y * W + x];
        S[(y + 1) * (W + 1) + (x + 1)] = S[y * (W + 1) + (x + 1)] + run;
      }
    }
    return S;
  }

  function boxMean(S, W, H, x0, y0, x1, y1) {
    x0 = Math.max(0, Math.floor(x0));
    y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(W, Math.ceil(x1));
    y1 = Math.min(H, Math.ceil(y1));
    if (x1 <= x0 || y1 <= y0) return 0;
    var w1 = W + 1;
    var a = S[y0 * w1 + x0];
    var b = S[y0 * w1 + x1];
    var c = S[y1 * w1 + x0];
    var d = S[y1 * w1 + x1];
    return (d - b - c + a) / ((x1 - x0) * (y1 - y0));
  }

  /**
   * Pick between pitch hypotheses. A doubled pitch reads every second column
   * perfectly, so it ties on coverage with the true pitch while seeing half
   * the beads; coverage decides first, then the hypothesis that explains more
   * beads wins.
   */
  function betterHyp(score, used, best) {
    if (!best) return true;
    if (Math.abs(score - best.score) > 0.03) return score > best.score;
    return used > best.used;
  }

  /** A candidate run beats the incumbent if it covers more per column. */
  function betterRun(len, cov, hits, bLen, bCov, bHits) {
    if (!bLen) return len > 0;
    if (!len) return false;
    var a = cov / len;
    var b = bCov / bLen;
    if (Math.abs(a - b) > 0.02) return a > b;
    if (hits !== bHits) return hits > bHits;
    return len > bLen;
  }

  /**
   * Score one (px, py) hypothesis: sweep the phase over a full pitch in x and
   * two in y, and keep the run of columns whose cells are solid.
   */
  function scanPitch(mask, S, px, py, minPitch, maxPitch) {
    var W = mask.w;
    var H = mask.h;
    // Square probe sized off the smaller pitch. An anisotropic probe would
    // happily sit inside a bead at half the true pitch, which is what makes a
    // half-pitch hypothesis score as well as the real one.
    var rx = Math.min(px, py) * 0.32;
    var ry = rx;
    // A real bead grid scores around 4; a slab of felt or a wall of interface
    // colour scores below 1 because its "cells" have no corners. Anything under
    // this floor is not a plate and must be rejected rather than imported.
    var MIN_SCORE = 1.9;
    var SOLID = 0.35;

    var best = null;
    var oxSteps = Math.max(2, Math.round(px * 2));   // one pitch, half-pixel steps
    var oySteps = Math.max(2, Math.round(py * 4));   // two pitches: the window may
                                                     // sit a row above or below
    for (var oy = 0; oy < oySteps; oy += 1) {
      var fy = oy * 0.5;
      for (var ox = 0; ox < oxSteps; ox += 1) {
        var fx = ox * 0.5;
        var c;
        var hits = [];
        for (c = 0; c < 16; c += 1) {
          var cx = fx + px * (c + 0.5);
          if (cx - rx < 0 || cx + rx > W) { hits.push(null); continue; }
          var n = 0;
          var cov = 0;
          var corner = 0;
          for (var r = 0; r < ROWS; r += 1) {
            var cy = fy + py * (r + 0.5);
            if (cy - ry < 0 || cy + ry > H) break;
            var m = boxMean(S, W, H, cx - rx, cy - ry, cx + rx, cy + ry);
            // score every row of the window, not only the solid ones: a window
            // that clips the plate's bottom row would otherwise look as good as
            // one that contains it
            cov += m;
            if (m > SOLID) n += 1;
            // cell corners: a bead is a disc on a light background, so its
            // corners are empty. A slab of coloured felt has no corners and
            // would otherwise score as a perfect grid at any pitch.
            var cr = Math.min(px, py) * 0.16;
            corner += boxMean(S, W, H, cx + px * 0.40 - cr, cy + py * 0.40 - cr,
              cx + px * 0.40 + cr, cy + py * 0.40 + cr);
          }
          hits.push({ n: n, cov: cov, corner: corner });
        }

        var runStart = -1;
        var runLen = 0;
        var runCov = 0;
        var runHits = 0;
        var runCorner = 0;
        var bStart = -1;
        var bLen = 0;
        var bCov = 0;
        var bHits = 0;
        for (c = 0; c < hits.length; c += 1) {
          var h = hits[c];
          if (h && h.n >= 3) {
            if (runStart < 0) { runStart = c; runLen = 0; runCov = 0; runHits = 0; }
            runLen += 1;
            runCov += h.cov;
            runHits += h.n;
            runCorner = Math.max(runCorner, h.corner / ROWS);
          } else if (runStart >= 0) {
            if (betterRun(runLen, runCov, runHits, bLen, bCov, bHits)) {
              bLen = runLen; bCov = runCov; bHits = runHits; bStart = runStart;
            }
            runStart = -1;
          }
        }
        if (runStart >= 0 && betterRun(runLen, runCov, runHits, bLen, bCov, bHits)) {
          bLen = runLen; bCov = runCov; bHits = runHits; bStart = runStart;
        }

        // Rank by MEAN column coverage, not total: a phase sitting half a cell
        // off reads each bead twice at half coverage, which would otherwise
        // beat the correctly aligned phase on raw totals.
        // Separability test: probe the gaps between the proposed cells. If the
        // midpoint between two columns is as colourful as the cells themselves,
        // the pitch is too small (half the true pitch scores this way), so the
        // hypothesis is discounted in proportion to how little it separates.
        var mean = bLen ? bCov / bLen : 0;
        var gap = 0;
        var gaps = 0;
        if (bLen >= 1 && bStart >= 0) {
          for (c = 0; c < bLen; c += 1) {
            var gx = fx + px * (bStart + c + 1.0);
            if (gx - rx < 0 || gx + rx > W) continue;
            var g = 0;
            for (var gr = 0; gr < ROWS; gr += 1) {
              var gy = fy + py * (gr + 0.5);
              if (gy - ry < 0 || gy + ry > H) break;
              g += boxMean(S, W, H, gx - rx, gy - ry, gx + rx, gy + ry);
            }
            gap += g / ROWS;
            gaps += 1;
          }
        }
        var sep = gaps ? Math.max(0, 1 - (gap / gaps) / (mean || 1)) : 1;
        // killed outright when the "cells" have no corners: that is a slab of
        // colour, not a grid of discs
        var cornerFree = Math.max(0, 1 - runCorner * 1.6);
        var adj = mean * (0.35 + 0.65 * sep) * (0.15 + 0.85 * cornerFree);
        if (bLen >= 1 && bHits >= 5 && adj >= MIN_SCORE && betterHyp(adj, bHits, best)) {
          best = {
            px: px, py: py,
            ox: fx + px * bStart,
            oy: fy,
            score: adj,
            used: bHits,
            cols: bLen
          };
        }
      }
    }
    return best;
  }

  /**
   * Find the best 6-row lattice of solid cells in the mask.
   *
   * Pitch comes from the autocorrelation of the row and column projections,
   * but each axis can fail on its own — a plate with a single filled column
   * has no periodicity in x at all — so a handful of pitch hypotheses are
   * scored and the best one wins on mean cell coverage. That also settles
   * harmonics: half the true pitch reads every bead twice at half coverage.
   */
  function findLattice(mask, opts) {
    opts = opts || {};
    var minPitch = opts.minPitch || 5;
    var maxPitch = opts.maxPitch || Math.min(mask.w, mask.h) / 3;

    var proj = projections(mask, 0, 0, mask.w, mask.h);
    var pxr = dominantPeriod(proj.col);
    var pyr = dominantPeriod(proj.row);

    var cands = [];
    var seen = {};
    // A pitch hint (from a user crop or a blob estimate) short-circuits the
    // projection estimate entirely, which is what makes reading work on a crop
    // that is small enough, or noisy enough, for autocorrelation to struggle.
    if (opts.pitch) {
      var ph = opts.pitch;
      add(ph, ph);
      add(ph * 0.94, ph * 1.06);
      add(ph * 1.06, ph * 0.94);
      if (!cands.length) {
        cands.push([ph, ph]);
      }
    }
    function add(px, py) {
      if (!(px >= minPitch && py >= minPitch && px <= maxPitch && py <= maxPitch)) return;
      var ratio = px / py;
      if (ratio < 0.5 || ratio > 2.0) return;
      var k = px.toFixed(2) + 'x' + py.toFixed(2);
      if (seen[k]) return;
      seen[k] = 1;
      cands.push([px, py]);
    }
    // Only trust an axis whose autocorrelation peak is sharp. A plate with a
    // single filled column has one hump in x and no period at all, and an
    // unguarded period estimate there invents a pitch that reads each bead
    // two or three times over.
    // Only trust an axis whose autocorrelation peak is sharp. A plate with a
    // single filled column has one hump in x and no period at all, and an
    // unguarded period estimate there invents a pitch that reads each bead
    // two or three times over.
    var MIN_STRENGTH = 0.4;
    var pxOk = !!(pxr && pxr.strength >= MIN_STRENGTH);
    var pyOk = !!(pyr && pyr.strength >= MIN_STRENGTH);

    // A bead plate is drawn on a square grid. When both axes are solid and
    // disagree by almost exactly 2x or 3x, one of them locked onto a harmonic
    // (two cells look alike); collapse it rather than score a lattice that
    // reads every second column.
    if (pxOk && pyOk) {
      var q = pxr.period / pyr.period;
      for (var h = 2; h <= 3; h += 1) {
        if (q > h * 0.86 && q < h * 1.14) {
          pxr = { period: pxr.period / h, strength: pxr.strength };
          break;
        }
        if (1 / q > h * 0.86 && 1 / q < h * 1.14) {
          pyr = { period: pyr.period / h, strength: pyr.strength };
          break;
        }
      }
    }

    var cands = [];
    var seen = {};
    // A pitch hint (from a user crop or a blob estimate) short-circuits the
    // projection estimate entirely, which is what makes reading work on a crop
    // that is small enough, or noisy enough, for autocorrelation to struggle.
    if (opts.pitch) {
      var ph = opts.pitch;
      add(ph, ph);
      add(ph * 0.94, ph * 1.06);
      add(ph * 1.06, ph * 0.94);
      if (!cands.length) {
        cands.push([ph, ph]);
      }
    }
    function add(px, py) {
      if (!(px >= minPitch && py >= minPitch && px <= maxPitch && py <= maxPitch)) return;
      var ratio = px / py;
      if (ratio < 0.45 || ratio > 2.2) return;
      var k = px.toFixed(2) + 'x' + py.toFixed(2);
      if (seen[k]) return;
      seen[k] = 1;
      cands.push([px, py]);
    }
    if (pxOk && pyOk) add(pxr.period, pyr.period);
    if (pxOk) add(pxr.period, pxr.period);
    if (pyOk) add(pyr.period, pyr.period);

    if (!cands.length) return null;

    var S = integral(mask);
    var best = null;
    for (var i = 0; i < cands.length; i += 1) {
      var r = scanPitch(mask, S, cands[i][0], cands[i][1], minPitch, maxPitch);
      if (r && (!best || r.score > best.score)) best = r;
    }
    return best;
  }

  /**
   * Read a detected lattice.
   *
   * Columns grow outward from the strongest one and stop at the first empty
   * column. Each column then refines its own (dx, dy) within +/-0.2 pitch and
   * picks the offset with the most colour: a photographed screen is never
   * perfectly square, so a fixed origin would drift by a pixel or two across a
   * wide plate and start clipping bead edges.
   *
   * Cells are read in bead order: down the column, then the next column.
   */
  function readLattice(mask, lat, opts) {
    opts = opts || {};
    var px = lat.px;
    var py = lat.py;
    var maxCols = opts.maxCols || 40;
    var CLS_MIN = 0.12;

    function classify(cx, cy) {
      var s = sampleCell(mask, cx, cy, px);
      var cls = -1;
      var conf = 0;
      if (s.cov > 0.10) {
        var top = 0;
        var second = 0;
        for (var k = 0; k < 3; k += 1) {
          if (s.f[k] > top) { second = top; top = s.f[k]; cls = k; }
          else if (s.f[k] > second) { second = s.f[k]; }
        }
        conf = top > 0 ? (top - second) / top : 0;
        if (top / 37 < CLS_MIN) { cls = -1; conf = 0; }
      }
      // confidence tracks both how decisively the class won and how much of the
      // cell was actually covered, so a smeared or clipped bead scores low
      conf = conf * Math.min(1, s.cov / 0.85);
      return { c: cls, cov: s.cov, conf: conf, f: s.f };
    }

    function columnAt(c) {
      var bx = lat.ox + px * (c + 0.5);
      var by = lat.oy + py * 0.5;

      // refine the whole column's phase
      var bestDx = 0;
      var bestDy = 0;
      var bestSum = -1;
      var k;
      for (var dyi = -2; dyi <= 2; dyi += 1) {
        for (var dxi = -2; dxi <= 2; dxi += 1) {
          var dx = dxi * 0.1 * px;
          var dy = dyi * 0.1 * py;
          var sum = 0;
          for (k = 0; k < ROWS; k += 1) {
            sum += sampleCell(mask, bx + dx, by + dy + py * k, px).cov;
          }
          if (sum > bestSum) { bestSum = sum; bestDx = dx; bestDy = dy; }
        }
      }

      // Sample two rows above and two below the nominal window. The lattice
      // phase can sit a row off the plate's real first row, and without the
      // slack the plate's bottom row would silently fall outside the window and
      // be dropped instead of being re-seated.
      var cells = [];
      var filled = 0;
      for (k = -2; k < ROWS + 2; k += 1) {
        var cell = classify(bx + bestDx, by + bestDy + py * k);
        if (cell.c >= 0 && k >= 0 && k < ROWS) filled += 1;
        cells.push(cell);
      }
      return { cells: cells, filled: filled, dx: bestDx, dy: bestDy };
    }

    var bestCol = 0;
    var bestFilled = -1;
    for (var c0 = 0; c0 < 10; c0 += 1) {
      var probe = columnAt(c0);
      if (probe.filled > bestFilled) { bestFilled = probe.filled; bestCol = c0; }
    }

    var cols = {};
    cols[bestCol] = columnAt(bestCol);
    var lo = bestCol;
    var hi = bestCol;
    var i;
    for (i = 1; i <= maxCols; i += 1) {
      var kk = bestCol + i;
      var cc = columnAt(kk);
      if (cc.filled === 0) break;
      cols[kk] = cc;
      hi = kk;
    }
    for (i = 1; i <= maxCols; i += 1) {
      var ka = bestCol - i;
      if (ka < -32) break;
      var ca = columnAt(ka);
      if (ca.filled === 0) break;
      cols[ka] = ca;
      lo = ka;
    }

    // Re-seat rows: a bead plate always fills its first column from the top, so
    // the first filled row of the leftmost column is row 0 of the plate. The
    // index is into the padded 10-row buffer, hence OFFSET.
    var OFFSET = 2;
    var first = cols[lo];
    var seat = OFFSET;
    for (var r0 = 0; r0 < first.cells.length; r0 += 1) {
      if (first.cells[r0].c >= 0) { seat = r0; break; }
    }
    var rowShift = seat - OFFSET;

    var grid = [];
    var confGrid = [];
    var seq = [];
    var confs = [];
    var dxs = [];
    var dys = [];
    for (var c3 = lo; c3 <= hi; c3 += 1) {
      var entry = cols[c3];
      var shown = [];
      var shownConf = [];
      dxs.push(entry.dx);
      dys.push(entry.dy);
      for (var rr = 0; rr < ROWS; rr += 1) {
        var src = seat + rr;
        if (src < 0 || src >= entry.cells.length) { shown.push(-1); shownConf.push(0); continue; }
        var cell = entry.cells[src];
        shown.push(cell.c);
        shownConf.push(cell.c >= 0 ? cell.conf : 0);
        if (cell.c >= 0) { seq.push(cell.c); confs.push(cell.conf); }
      }
      grid.push(shown);
      confGrid.push(shownConf);
    }

    var confSum = 0;
    for (i = 0; i < confs.length; i += 1) confSum += confs[i];

    var o = { x: lat.ox + px * (lo + 0.5), y: lat.oy + py * (0.5 + rowShift) };
    var centres = [];
    for (i = 0; i < grid.length; i += 1) {
      for (var rc = 0; rc < ROWS; rc += 1) {
        if (grid[i][rc] >= 0) {
          centres.push({ x: o.x + i * px, y: o.y + rc * py, c: i, r: rc });
        }
      }
    }

    return {
      grid: grid,
      confGrid: confGrid,
      colStart: 0,
      centres: centres,
      seq: seq,
      px: px,
      py: py,
      origin: o,
      cols: grid.length,
      confidence: confs.length ? confSum / confs.length : 0,
      drift: { dx: dxs, dy: dys }
    };
  }

  /* ---------------- skew ---------------- */

  /** Nearest-neighbour rotation of a mask, padded so nothing is clipped. */
  function rotateMask(mask, deg) {
    var rad = deg * Math.PI / 180;
    var cos = Math.cos(rad);
    var sin = Math.sin(rad);
    var W = mask.w;
    var H = mask.h;
    var nw = Math.ceil(Math.abs(W * cos) + Math.abs(H * cos) + Math.abs(H * sin) + 2);
    var nh = Math.ceil(Math.abs(W * sin) + Math.abs(H * sin) + Math.abs(H * cos) + 2);

    function clsBuf(buf) { return buf; }
    var cls = new Int8Array(nw * nh).fill(-1);
    var conf = new Float32Array(nw * nh);

    var cx = W / 2;
    var cy = H / 2;
    var ncx = nw / 2;
    var ncy = nh / 2;
    for (var y = 0; y < nh; y += 1) {
      var dy = y - ncy;
      for (var x = 0; x < nw; x += 1) {
        var dx = x - ncx;
        var sx = Math.round(cx + dx * cos + dy * sin);
        var sy = Math.round(cy - dx * sin + dy * cos);
        if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
        var si = sy * W + sx;
        var di = y * nw + x;
        cls[di] = mask.cls[si];
        conf[di] = mask.conf[si];
      }
    }
    void clsBuf;
    return { w: nw, h: nh, cls: cls, conf: conf };
  }

  /**
   * Search rotation for the plate.
   *
   * A phone photo of a screen is a degree or three off level, and over a wide
   * plate that drifts by more than a cell from one end to the other. Rather
   * than estimating the angle from a projection histogram — which is weak for a
   * six-row grid of discs — the mask is rotated through a handful of candidate
   * angles and the lattice that scores best wins. Coarse pass, then a fine pass
   * around the winner.
   */
  function bestSkew(mask, opts) {
    opts = opts || {};
    var coarse = opts.coarse || [-6, -4, -2, 0, 2, 4, 6];
    var best = null;
    var i;

    for (i = 0; i < coarse.length; i += 1) {
      var a = coarse[i];
      var m = a === 0 ? mask : rotateMask(mask, a);
      var lat = findLattice(m, opts);
      if (lat && (!best || lat.score > best.lat.score)) {
        best = { skew: a, mask: m, lat: lat };
      }
    }
    if (!best) return null;

    var fine = [best.skew - 1, best.skew - 0.5, best.skew + 0.5, best.skew + 1];
    for (i = 0; i < fine.length; i += 1) {
      var b = Math.round(fine[i] * 4) / 4;
      if (Math.abs(b) > 7 || b === best.skew) continue;
      var mm = rotateMask(mask, b);
      var lt = findLattice(mm, opts);
      if (lt && lt.score > best.lat.score) best = { skew: b, mask: mm, lat: lt };
    }
    return best;
  }

  /* ---------------- blob detection (crop suggestion) ---------------- */

  /**
   * Connected components of the colour mask, filtered to bead-sized, roughly
   * round, well-filled blobs. Used to suggest where a plate is: a bead is a
   * small saturated disc, while felt, buttons and panel backgrounds are large
   * or ragged and fall out here.
   */
  function findBlobs(mask, opts) {
    opts = opts || {};
    var W = mask.w;
    var H = mask.h;
    var n = W * H;
    var label = new Int32Array(n).fill(-1);
    var blobs = [];
    var stack = new Int32Array(n);
    var maxArea = opts.maxArea || Math.max(400, Math.round(n * 0.004));
    var minArea = opts.minArea || 12;

    for (var i = 0; i < n; i += 1) {
      if (label[i] !== -1 || mask.conf[i] === 0) continue;
      var sp = 0;
      stack[sp++] = i;
      label[i] = blobs.length;
      var area = 0;
      var minx = W;
      var maxx = -1;
      var miny = H;
      var maxy = -1;
      var sx = 0;
      var sy = 0;
      while (sp > 0) {
        var cur = stack[--sp];
        var cy = (cur / W) | 0;
        var cx = cur - cy * W;
        area += 1;
        sx += cx;
        sy += cy;
        if (cx < minx) minx = cx;
        if (cx > maxx) maxx = cx;
        if (cy < miny) miny = cy;
        if (cy > maxy) maxy = cy;
        if (cx > 0) { var l = cur - 1; if (label[l] === -1 && mask.conf[l] > 0) { label[l] = blobs.length; stack[sp++] = l; } }
        if (cx < W - 1) { var r2 = cur + 1; if (label[r2] === -1 && mask.conf[r2] > 0) { label[r2] = blobs.length; stack[sp++] = r2; } }
        if (cy > 0) { var u = cur - W; if (label[u] === -1 && mask.conf[u] > 0) { label[u] = blobs.length; stack[sp++] = u; } }
        if (cy < H - 1) { var dn = cur + W; if (label[dn] === -1 && mask.conf[dn] > 0) { label[dn] = blobs.length; stack[sp++] = dn; } }
      }
      var bw = maxx - minx + 1;
      var bh = maxy - miny + 1;
      var fill = area / (bw * bh);
      var ar = bw / Math.max(1, bh);
      if (area < minArea || area > maxArea) { blobs.push(null); continue; }
      if (ar < 0.45 || ar > 2.2 || fill < 0.38) { blobs.push(null); continue; }
      blobs.push({ x: sx / area, y: sy / area, w: bw, h: bh, area: area });
    }
    return blobs.filter(Boolean);
  }

  /**
   * Suggest a crop around the most bead-plate-like cluster of blobs.
   *
   * Estimates the cell pitch from nearest-neighbour spacing, then scores every
   * blob as a lattice seed: how many other blobs sit on a grid of that pitch.
   * Returns { rect, pitch, count } in image coordinates.
   */
  function suggestRegion(mask, opts) {
    opts = opts || {};
    var blobs = findBlobs(mask, opts);
    if (blobs.length < 6) return null;

    var i;
    var j;
    var nn = [];
    for (i = 0; i < blobs.length; i += 1) {
      var best = Infinity;
      for (j = 0; j < blobs.length; j += 1) {
        if (i === j) continue;
        var dx = blobs[i].x - blobs[j].x;
        var dy = blobs[i].y - blobs[j].y;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d < best) best = d;
      }
      if (best < Infinity) nn.push(best);
    }
    nn.sort(function (a, b) { return a - b; });
    var pitch = nn.length ? nn[Math.floor(nn.length / 2)] : 0;
    if (!pitch || pitch < 4) return null;
    var tol = pitch * 0.45;

    var bestSeed = null;
    for (i = 0; i < blobs.length; i += 1) {
      var seed = blobs[i];
      var hits = 1;
      var minx = seed.x;
      var maxx = seed.x;
      var miny = seed.y;
      var maxy = seed.y;
      for (j = 0; j < blobs.length; j += 1) {
        if (i === j) continue;
        var b = blobs[j];
        // distance to the nearest lattice node of the seed's grid
        var gx = Math.round((b.x - seed.x) / pitch);
        var gy = Math.round((b.y - seed.y) / pitch);
        var ex = b.x - (seed.x + gx * pitch);
        var ey = b.y - (seed.y + gy * pitch);
        if (Math.abs(ex) <= tol && Math.abs(ey) <= tol) {
          hits += 1;
          if (b.x < minx) minx = b.x;
          if (b.x > maxx) maxx = b.x;
          if (b.y < miny) miny = b.y;
          if (b.y > maxy) maxy = b.y;
        }
      }
      // Score by density inside the fitted box, not by raw count: any seed can
      // find a matching node for a stray blob far away, and that inflates the
      // count until the "plate" is the whole photograph.
      var cols = Math.max(1, Math.round((maxx - minx) / pitch) + 1);
      var rows = Math.max(1, Math.round((maxy - miny) / pitch) + 1);
      var dens = hits / (cols * rows);
      if (rows > 9) dens *= 0.5;          // a bead plate is six rows, not thirty
      if (!bestSeed || dens > bestSeed.score) {
        bestSeed = { count: hits, score: dens, x: minx, y: miny, x1: maxx, y1: maxy, rows: rows, cols: cols };
      }
    }
    if (!bestSeed || bestSeed.count < 6 || bestSeed.rows > 9) return null;

    var pad = pitch * 0.9;
    return {
      rect: {
        x: Math.max(0, bestSeed.x - pad),
        y: Math.max(0, bestSeed.y - pad),
        w: Math.min(mask.w, bestSeed.x1 + pad) - Math.max(0, bestSeed.x - pad),
        h: Math.min(mask.h, bestSeed.y1 + pad) - Math.max(0, bestSeed.y - pad)
      },
      pitch: pitch,
      count: bestSeed.count
    };
  }

  /** Crop an ImageData-like to a rectangle (clamped to the source). */
  function cropImage(img, rect) {
    var W = img.width || img.w;
    var H = img.height || img.h;
    var x0 = Math.max(0, Math.round(rect.x));
    var y0 = Math.max(0, Math.round(rect.y));
    var x1 = Math.min(W, Math.round(rect.x + rect.w));
    var y1 = Math.min(H, Math.round(rect.y + rect.h));
    var w = Math.max(1, x1 - x0);
    var h = Math.max(1, y1 - y0);
    var out = new Uint8ClampedArray(w * h * 4);
    for (var y = 0; y < h; y += 1) {
      var src = ((y0 + y) * W + x0) * 4;
      var dst = y * w * 4;
      out.set(img.data.subarray(src, src + w * 4), dst);
    }
    return { w: w, h: h, data: out };
  }

  /**
   * Find the bead plate inside a whole photograph.
   *
   * Reading the full frame directly fails on a real photo: the plate may be a
   * tenth of the picture, and the projection-based pitch estimate latches onto
   * the table, the panels or the buttons instead. So the frame is tiled and each
   * tile is read on its own; the tile whose lattice is most plate-like wins and
   * its grid is returned already read.
   */
  function locate(img, opts) {
    opts = opts || {};
    var W = img.width || img.w;
    var H = img.height || img.h;
    var cols = opts.cols || 3;
    var rows = opts.rows || 3;
    var frac = opts.frac || 0.55;
    var best = null;

    for (var gy = 0; gy < rows; gy += 1) {
      for (var gx = 0; gx < cols; gx += 1) {
        var w = W * frac;
        var h = H * frac;
        var x = (W - w) * (cols > 1 ? gx / (cols - 1) : 0.5);
        var y = (H - h) * (rows > 1 ? gy / (rows - 1) : 0.5);
        var tile = cropImage(img, { x: x, y: y, w: w, h: h });
        var res = read(tile, Object.assign({}, opts, { noSkew: true }));
        if (!res) continue;
        if (!best || res.score > best.score) {
          res.offset = { x: x, y: y };
          best = res;
        }
      }
    }
    if (!best) return null;
    var box = best.latticeBox;
    return {
      result: best,
      rect: {
        x: best.offset.x + box.x - best.px * 0.6,
        y: best.offset.y + box.y - best.py * 0.6,
        w: box.w + best.px * 1.2,
        h: box.h + best.py * 1.2
      },
      score: best.score
    };
  }

  /* ---------------- bead lattice (real photographs) ---------------- */

  /**
   * Solid-colour connected components, with each component's colour tally.
   *
   * This is the primitive the photo path is built on. A bead is a filled disc
   * of one saturated colour; nothing else on a baccarat screen has that shape
   * at that scale. Working from beads rather than from grid periodicity is what
   * makes the photo path survive glare, tilt and a plate that occupies a tenth
   * of the frame — projections over a tile latch onto the felt instead.
   */
  function beadBlobs(mask) {
    var W = mask.w;
    var H = mask.h;
    var n = W * H;
    var label = new Int32Array(n).fill(-1);
    var stack = new Int32Array(n);
    var out = [];

    for (var i = 0; i < n; i += 1) {
      if (label[i] !== -1 || mask.conf[i] === 0) continue;
      var id = out.length;
      var sp = 0;
      stack[sp++] = i;
      label[i] = id;
      var area = 0;
      var sx = 0;
      var sy = 0;
      var minx = W;
      var maxx = -1;
      var miny = H;
      var maxy = -1;
      var f0 = 0;
      var f1 = 0;
      var f2 = 0;
      while (sp > 0) {
        var cur = stack[--sp];
        var cy = (cur / W) | 0;
        var cx = cur - cy * W;
        area += 1;
        sx += cx;
        sy += cy;
        if (cx < minx) minx = cx;
        if (cx > maxx) maxx = cx;
        if (cy < miny) miny = cy;
        if (cy > maxy) maxy = cy;
        var c = mask.cls[cur];
        var w = mask.conf[cur];
        if (c === 0) f0 += w; else if (c === 1) f1 += w; else f2 += w;
        if (cx > 0) { var l = cur - 1; if (label[l] === -1 && mask.conf[l] > 0) { label[l] = id; stack[sp++] = l; } }
        if (cx < W - 1) { var r2 = cur + 1; if (label[r2] === -1 && mask.conf[r2] > 0) { label[r2] = id; stack[sp++] = r2; } }
        if (cy > 0) { var u = cur - W; if (label[u] === -1 && mask.conf[u] > 0) { label[u] = id; stack[sp++] = u; } }
        if (cy < H - 1) { var dn = cur + W; if (label[dn] === -1 && mask.conf[dn] > 0) { label[dn] = id; stack[sp++] = dn; } }
      }
      var bw = maxx - minx + 1;
      var bh = maxy - miny + 1;
      out.push({
        x: sx / area, y: sy / area,
        minx: minx, maxx: maxx, miny: miny, maxy: maxy,
        w: bw, h: bh, area: area,
        fill: area / (bw * bh),
        f: [f0, f1, f2]
      });
    }
    return out;
  }

  /**
   * Split the solid blobs into bead-sized groups.
   *
   * A photograph carries thousands of one- or two-pixel specks (moiré between
   * the screen's pixel grid and the camera's sensor), so a single "modal bead
   * size" is meaningless: the specks outnumber the beads and own the mode. What
   * works instead is to bin the solid blobs by size and let the lattice fit
   * decide — the group that lands on a proper six-row grid is the plate.
   *
   * Solidity separates the plate from the big road: a bead plate cell is a
   * filled disc with a digit punched out, while a big-road mark is a thin
   * hollow ring around its digit.
   */
  /**
   * Candidate bead groups, as size bands around the peaks of the size
   * histogram.
   *
   * Neither an absolute size nor a single mode works: a photograph carries more
   * moiré specks than beads, so the tallest histogram bin can easily be the
   * noise. Instead every distinct size peak becomes a candidate band, and the
   * lattice fit decides which one is the plate. A bead plate produces a dense
   * six-row block of filled cells; noise cannot fake that.
   */
  function pickBeadSets(blobs, opts) {
    opts = opts || {};
    var maxSide = opts.maxSide || 1e9;
    var minFill = opts.minFill || 0.55;
    var solid = blobs.filter(function (b) {
      var side = Math.sqrt(b.w * b.h);
      var ar = b.w / b.h;
      return b.area >= 20 && side >= 5 && side <= maxSide &&
        b.fill >= minFill && ar >= 0.55 && ar <= 1.85;
    });
    if (solid.length < 5) return [];

    var hist = {};
    solid.forEach(function (b) {
      var k = Math.round(Math.sqrt(b.w * b.h));
      hist[k] = (hist[k] || 0) + 1;
    });
    var keys = Object.keys(hist).map(Number).sort(function (a, b) { return a - b; });

    // local maxima of the (smoothed) histogram
    var peaks = [];
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var v = (hist[k - 1] || 0) + hist[k] + (hist[k + 1] || 0);
      var isPeak = true;
      for (var d = -2; d <= 2; d += 1) {
        if (d === 0) continue;
        var o = (hist[k + d - 1] || 0) + (hist[k + d] || 0) + (hist[k + d + 1] || 0);
        if (o > v) { isPeak = false; break; }
      }
      if (isPeak) peaks.push({ side: k, weight: v });
    }
    peaks.sort(function (a, b) { return b.weight - a.weight; });

    var sets = [];
    var byCount = keys.slice().sort(function (a, b) { return hist[b] - hist[a]; });
    var seenBands = {};
    for (var p = 0; p < byCount.length && sets.length < 10; p += 1) {
      var c = byCount[p];
      if (hist[c] < 3) continue;
      var sig = Math.round(c * 0.75) + '-' + Math.round(c * 1.35);
      if (seenBands[sig]) continue;
      seenBands[sig] = 1;
      var cc = c;
      var band = solid.filter(function (b) {
        var s = Math.sqrt(b.w * b.h);
        return s >= cc * 0.75 && s <= cc * 1.35;
      });
      if (band.length >= 5) sets.push(band);
    }
    // widest band last, as a catch-all when the bead sizes are spread out
    if (sets.length < 2 && solid.length >= 5) sets.push(solid);
    return sets;
  }

  /** Weighted class of a blob: which colour it is, and how decisively. */
  function blobClass(b) {
    var f = b.f;
    var top = 0;
    var ti = 0;
    var second = 0;
    for (var k = 0; k < 3; k += 1) {
      if (f[k] > top) { second = top; top = f[k]; ti = k; }
      else if (f[k] > second) second = f[k];
    }
    return { c: ti, conf: top > 0 ? (top - second) / top : 0, top: top };
  }

  /** Histogram peak with parabolic refinement, over [lo, hi]. */
  function peakOf(votes, binW, lo, hi) {
    var best = -1;
    var bi = -1;
    for (var i = lo; i <= hi; i += 1) {
      if (votes[i] > best) { best = votes[i]; bi = i; }
    }
    if (bi < 0 || best <= 0) return null;
    var y0 = votes[bi - 1] || 0;
    var y1 = votes[bi];
    var y2 = votes[bi + 1] || 0;
    var d = y0 - 2 * y1 + y2;
    var delta = Math.abs(d) > 1e-9 ? 0.5 * (y0 - y2) / d : 0;
    if (!isFinite(delta) || Math.abs(delta) > 0.5) delta = 0;
    return { v: (bi + delta) * binW, score: best };
  }

  /** Fit once, over all candidate angles, on the given bead set. */
  function fitBeadGridOnce(beads, opts) {
    opts = opts || {};
    if (beads.length < 4) return null;

    var n = beads.length;
    var ref = 0;
    for (var i = 0; i < n; i += 1) ref += Math.sqrt(beads[i].w * beads[i].h);
    ref /= n;
    var tol = ref * 0.30;                     // how far a bead may sit off its cell
    var A = new Float64Array(n);
    var B = new Float64Array(n);

    var best = null;
    var angles = opts.angles || (function () {
      var a = [];
      for (var d = -9; d <= 9; d += 1) a.push(d);
      return a;
    }());

    for (var ai = 0; ai < angles.length; ai += 1) {
      var deg = angles[ai];
      var rad = deg * Math.PI / 180;
      var co = Math.cos(rad);
      var si = Math.sin(rad);
      for (i = 0; i < n; i += 1) {
        A[i] = beads[i].x * co + beads[i].y * si;
        B[i] = -beads[i].x * si + beads[i].y * co;
      }

      // spacing histograms: pairs that share a row / a column
      var minSep = ref * 0.75;
      var maxSep = ref * 4.5;
      var nb = Math.ceil((maxSep + 1) / 0.5) + 2;
      var vx = new Float64Array(nb);
      var vy = new Float64Array(nb);
      var j;
      for (i = 0; i < n; i += 1) {
        for (j = i + 1; j < n; j += 1) {
          var dA = A[j] - A[i];
          var dB = B[j] - B[i];
          if (dA < 0) dA = -dA;
          if (dB < 0) dB = -dB;
          if (dA < tol) {
            var iy = Math.round(dB / 0.5);
            if (dB > minSep && dB < maxSep && iy < nb) vy[iy] += 1;
          }
          if (dB < tol) {
            var ix = Math.round(dA / 0.5);
            if (dA > minSep && dA < maxSep && ix < nb) vx[ix] += 1;
          }
        }
      }
      var lo = Math.floor(minSep / 0.5);
      var hi = Math.ceil(maxSep / 0.5);
      var py = peakOf(vy, 0.5, lo, hi);
      var px = peakOf(vx, 0.5, lo, hi);
      if (!py || !px) continue;
      if (px.v < ref * 0.8 || py.v < ref * 0.8) continue;

      // phase: the residue most beads agree on
      for (var pass = 0; pass < 2; pass += 1) {
        var usePx = px.v;
        var usePy = py.v;
        var bx = Math.max(4, Math.ceil(usePx / 0.5));
        var by = Math.max(4, Math.ceil(usePy / 0.5));
        var hx = new Float64Array(bx + 2);
        var hy = new Float64Array(by + 2);
        for (i = 0; i < n; i += 1) {
          hx[Math.round((((A[i] % usePx) + usePx) % usePx) / 0.5) % bx] += 1;
          hy[Math.round((((B[i] % usePy) + usePy) % usePy) / 0.5) % by] += 1;
        }
        var oxr = peakOf(hx, 0.5, 0, bx - 1);
        var oyr = peakOf(hy, 0.5, 0, by - 1);
        if (!oxr || !oyr) break;
        // circular mean of the residues that agree with the peak
        var sa = 0;
        var ca = 0;
        var cnt = 0;
        for (i = 0; i < n; i += 1) {
          var rx = ((A[i] % usePx) + usePx) % usePx;
          var df = rx - oxr.v;
          if (df > usePx / 2) df -= usePx;
          if (df < -usePx / 2) df += usePx;
          if (Math.abs(df) <= tol) { sa += Math.sin(rx / usePx * 2 * Math.PI); ca += Math.cos(rx / usePx * 2 * Math.PI); cnt += 1; }
        }
        if (!cnt) break;
        var ang2 = Math.atan2(sa, ca);
        var oxc = (ang2 / (2 * Math.PI)) * usePx;
        if (oxc < 0) oxc += usePx;
        sa = 0; ca = 0; cnt = 0;
        for (i = 0; i < n; i += 1) {
          var ry = ((B[i] % usePy) + usePy) % usePy;
          var dfy = ry - oyr.v;
          if (dfy > usePy / 2) dfy -= usePy;
          if (dfy < -usePy / 2) dfy += usePy;
          if (Math.abs(dfy) <= tol) { sa += Math.sin(ry / usePy * 2 * Math.PI); ca += Math.cos(ry / usePy * 2 * Math.PI); cnt += 1; }
        }
        if (!cnt) break;
        var ang3 = Math.atan2(sa, ca);
        var oyc = (ang3 / (2 * Math.PI)) * usePy;
        if (oyc < 0) oyc += usePy;
        px = { v: usePx, score: 1 };
        py = { v: usePy, score: 1 };
        var fit = { px: usePx, py: usePy, ox: oxc, oy: oyc, angle: deg, inliers: [], score: 0, beads: beads };

        // assign beads to cells and score how well the grid explains them
        var cols = {};
        var loose = 0;
        for (i = 0; i < n; i += 1) {
          var cxi = Math.round((A[i] - oxc) / usePx);
          var cyi = Math.round((B[i] - oyc) / usePy);
          var ex = A[i] - (oxc + cxi * usePx);
          var ey = B[i] - (oyc + cyi * usePy);
          var near = Math.abs(ex) <= tol && Math.abs(ey) <= tol;
          if (!near) { loose += 1; continue; }
          var key = cxi + ',' + cyi;
          if (cols[key]) { loose += 1; continue; }  // two beads in one cell: wrong grid
          cols[key] = { c: cxi, r: cyi, i: i };
          fit.inliers.push({ c: cxi, r: cyi, i: i, ex: ex, ey: ey });
        }
        var keys = Object.keys(cols);
        if (fit.inliers.length < 4) { pass = 9; px = null; break; }
        var minr = 99;
        var maxr = -99;
        var minc = 1e9;
        var maxc = -1e9;
        for (i = 0; i < fit.inliers.length; i += 1) {
          if (fit.inliers[i].r < minr) minr = fit.inliers[i].r;
          if (fit.inliers[i].r > maxr) maxr = fit.inliers[i].r;
          if (fit.inliers[i].c < minc) minc = fit.inliers[i].c;
          if (fit.inliers[i].c > maxc) maxc = fit.inliers[i].c;
        }
        fit.rows = maxr - minr + 1;
        fit.colCount = maxc - minc + 1;
        // Structural check: a bead plate fills columns strictly top to bottom,
        // so every column is a prefix of rows 0..k. A grid that leaves a hole
        // above a bead has slipped by a row and must not be trusted — this is
        // what stops a blurred or half-merged plate from being read as a
        // shorter, shifted shoe.
        var badCols = 0;
        var cbest;
        for (cbest = minc; cbest <= maxc; cbest += 1) {
          var seen = [];
          var rr2;
          for (rr2 = 0; rr2 <= maxr - minr; rr2 += 1) {
            if (cols[cbest + ',' + (minr + rr2)]) seen.push(rr2);
          }
          if (!seen.length) { badCols += 1; continue; }
          for (rr2 = 0; rr2 < seen.length; rr2 += 1) {
            if (seen[rr2] !== rr2) { badCols += 1; break; }
          }
        }
        fit.badCols = badCols;
        fit.contiguous = badCols === 0;
        // A bead plate is six rows. Seven or eight rows means the fit has
        // slipped by a row somewhere, and a single row means it latched onto
        // one line of beads in a betting panel.
        var rowPen = fit.rows === 6 ? 1 : (fit.rows === 5 ? 0.86 : (fit.rows === 4 ? 0.7 : 0.35));
        if (fit.rows > 6) rowPen = 0.2;
        var colPen = fit.colCount ? 1 - 0.7 * (badCols / fit.colCount) : 0;
        fit.score = fit.inliers.length * rowPen * colPen * (1 - 0.10 * loose);
        fit.density = fit.inliers.length / Math.max(1, keys.length);
        fit.angleList = keys;
        if (!best || fit.score > best.score) best = fit;
        break;
      }
    }
    return best && best.score > 0 ? best : null;
  }

  /**
   * Fit, then refit on what fitted.
   *
   * A stray blob in the set — a chip, a digit, a bead from the neighbouring
   * grid — pollutes the pairwise spacing histogram that sets the pitch, and one
   * column of merged beads can flatten the row count. Refitting on the inliers
   * only is the difference between "five rows, two columns" and the real plate,
   * and it costs one extra pass.
   */
  function fitBeadGrid(beads, opts) {
    var fit = fitBeadGridOnce(beads, opts);
    for (var round = 0; round < 3 && fit && fit.inliers.length >= 4; round += 1) {
      var keep = fit.inliers.map(function (it) { return beads[it.i]; });
      if (keep.length === beads.length) break;
      var next = fitBeadGridOnce(keep, opts);
      if (!next || next.inliers.length < fit.inliers.length) break;
      if (next.rows === fit.rows && next.score <= fit.score) break;
      fit = next;
      beads = keep;
    }
    if (fit) fit.beads = beads;
    return fit;
  }

  /* ---------------- projective refinement ---------------- */

  /** Solve an n×n linear system by Gaussian elimination with partial pivoting. */
  function solveN(A, b) {
    var n = b.length;
    var m = [];
    for (var i = 0; i < n; i += 1) m.push(A[i].slice().concat([b[i]]));
    for (var c = 0; c < n; c += 1) {
      var piv = c;
      for (var r = c + 1; r < n; r += 1) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
      if (Math.abs(m[piv][c]) < 1e-12) return null;
      var t = m[c]; m[c] = m[piv]; m[piv] = t;
      for (r = 0; r < n; r += 1) {
        if (r === c) continue;
        var f = m[r][c] / m[c][c];
        for (var k = c; k < n + 1; k += 1) m[r][k] -= f * m[c][k];
      }
    }
    var out = [];
    for (i = 0; i < n; i += 1) out.push(m[i][n] / m[i][i]);
    return out;
  }

  var solve3 = function (A, b) { return solveN(A, b); };

  /** Invert a 3x3 matrix given as a flat array [a,b,c,d,e,f,g,h,i]. */
  function inv3(h) {
    var a = h[0]; var b = h[1]; var c = h[2];
    var d = h[3]; var e = h[4]; var f = h[5];
    var g = h[6]; var p = h[7]; var i = h[8];
    var A = e * i - f * p;
    var B = -(d * i - f * g);
    var C = d * p - e * g;
    var det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-12) return null;
    var id = 1 / det;
    return [
      A * id, (c * p - b * i) * id, (b * f - c * e) * id,
      B * id, (a * i - c * g) * id, (c * d - a * f) * id,
      C * id, (b * g - a * p) * id, (a * e - b * d) * id
    ];
  }

  /** Map a point through a homography (flat 3x3). */
  function applyH(h, u, v) {
    var w = h[6] * u + h[7] * v + h[8];
    if (Math.abs(w) < 1e-9) return null;
    return { x: (h[0] * u + h[1] * v + h[2]) / w, y: (h[3] * u + h[4] * v + h[5]) / w };
  }

  /**
   * Direct linear transform: the projective map from cell (column, row) to
   * image position that best explains the beads.
   *
   * An affine map is not enough. A photograph of a monitor is a projective view
   * of a plane: the far edge of the plate is smaller than the near edge, so the
   * pitch changes across the plate and an affine fit drifts by a full cell on
   * one side. That drift is exactly what silently truncates the last columns of
   * a five-column plate, so the extra two degrees of freedom earn their keep.
   */
  function fitHomography(points) {
    var A = [];
    var b = [];
    for (var i = 0; i < 8; i += 1) {
      A.push([0, 0, 0, 0, 0, 0, 0, 0]);
      b.push(0);
    }
    var rows = [];
    for (var j = 0; j < points.length; j += 1) {
      var p = points[j];
      var u = p.c;
      var v = p.r;
      rows.push([[u, v, 1, 0, 0, 0, -u * p.x, -v * p.x], p.x]);
      rows.push([[0, 0, 0, u, v, 1, -u * p.y, -v * p.y], p.y]);
    }
    var n = rows.length;
    if (n < 8) return null;
    for (var a = 0; a < 8; a += 1) {
      for (var c = 0; c < 8; c += 1) {
        var s = 0;
        for (var k = 0; k < n; k += 1) s += rows[k][0][a] * rows[k][0][c];
        A[a][c] = s;
      }
      var t = 0;
      for (k = 0; k < n; k += 1) t += rows[k][0][a] * rows[k][1];
      b[a] = t;
    }
    var sol = solveN(A, b);
    if (!sol) return null;
    return [sol[0], sol[1], sol[2], sol[3], sol[4], sol[5], sol[6], sol[7], 1];
  }

  /**
   * Fit, assign, repeat.
   *
   * The first pass only needs to be roughly right: once a projective model
   * exists, the tolerance widens and it pulls in the beads the rigid lattice
   * missed at the far edge.
   */
  function refineHomography(beads, fit, opts) {
    opts = opts || {};
    var iters = opts.iterations || 4;
    var cells = fit.inliers.map(function (it) {
      return { c: it.c, r: it.r, x: beads[it.i].x, y: beads[it.i].y };
    });
    if (cells.length < 6) return null;

    var H = null;
    for (var round = 0; round < iters; round += 1) {
      if (cells.length < 8) {
        // too few beads for a projective fit: fall back to a similarity, which
        // is enough to place the origin of a nearly-empty plate
        var ax = 0;
        var ay = 0;
        var cx = 0;
        var cy = 0;
        for (var q = 0; q < cells.length; q += 1) { ax += cells[q].c; ay += cells[q].r; cx += cells[q].x; cy += cells[q].y; }
        ax /= cells.length; ay /= cells.length; cx /= cells.length; cy /= cells.length;
        var num = 0;
        var den = 0;
        for (q = 0; q < cells.length; q += 1) {
          num += cells[q].c * cells[q].x + cells[q].r * cells[q].y;
          den += cells[q].c * cells[q].c + cells[q].r * cells[q].r;
        }
        var s = den > 1e-9 ? (num / den) : 1;
        H = [s, 0, cx - s * ax, 0, s, cy - s * ay, 0, 0, 1];
      } else {
        var h = fitHomography(cells);
        if (!h) return null;
        H = h;
      }
      var inv = inv3(H);
      if (!inv) return null;

      var tol = round === 0 ? 0.34 : 0.46;
      var used = {};
      var next = [];
      var order = beads.slice().sort(function (p1, p2) { return p2.area - p1.area; });
      for (var i = 0; i < order.length; i += 1) {
        var b = order[i];
        var g = applyH(inv, b.x, b.y);
        if (!g) continue;
        var ci = Math.round(g.x);
        var ri = Math.round(g.y);
        if (Math.abs(g.x - ci) > tol || Math.abs(g.y - ri) > tol) continue;
        var key = ci + ',' + ri;
        if (used[key]) continue;
        used[key] = 1;
        next.push({ c: ci, r: ri, x: b.x, y: b.y, blob: b });
      }
      if (next.length < Math.min(6, cells.length)) return null;
      cells = next;
    }

    var model = { H: H, cells: cells };
    var minc = 1e9;
    var minr = 1e9;
    var maxr = -1e9;
    for (var j = 0; j < cells.length; j += 1) {
      if (cells[j].c < minc) minc = cells[j].c;
      if (cells[j].r < minr) minr = cells[j].r;
      if (cells[j].r > maxr) maxr = cells[j].r;
    }
    model.minc = minc;
    model.minr = minr;
    model.rows = maxr - minr + 1;
    return model;
  }

  /**
   * Fit the cell grid as an affine map of (column, row) to image position.
   *
   * A rigid pitch plus a rotation is not enough on a real photograph: the screen
   * is caught at an angle, so the plate is sheared and foreshortened, and a
   * fixed pitch drifts by a whole cell across five columns. Fitting x and y as
   * linear functions of (column, row) keeps every column aligned, which is the
   * difference between reading the whole plate and losing the bottom of the
   * right-hand columns.
   *
   * Assignment and fit are alternated a few times, with the tolerance widening
   * once a model exists: the first pass only needs to be roughly right, then it
   * pulls in the beads the rigid lattice missed.
   */
  function refineAffine(beads, fit, opts) {
    opts = opts || {};
    var iters = opts.iterations || 4;
    var cells = fit.inliers.map(function (it) { return { c: it.c, r: it.r, b: beads[it.i] }; });
    if (cells.length < 6) return null;

    var model = null;
    for (var it2 = 0; it2 < iters; it2 += 1) {
      var n = cells.length;
      var sc = 0; var sr = 0; var sx = 0; var sy = 0;
      var scc = 0; var srr = 0; var scr = 0;
      var scx = 0; var srx = 0; var scy = 0; var sry = 0;
      var i;
      for (i = 0; i < n; i += 1) {
        var k = cells[i];
        sc += k.c; sr += k.r; sx += k.b.x; sy += k.b.y;
        scc += k.c * k.c; srr += k.r * k.r; scr += k.c * k.r;
        scx += k.c * k.b.x; srx += k.r * k.b.x;
        scy += k.c * k.b.y; sry += k.r * k.b.y;
      }
      var A = [[n, sc, sr], [sc, scc, scr], [sr, scr, srr]];
      var ax = solve3(A, [sx, scx, srx]);
      var ay = solve3(A, [sy, scy, sry]);
      if (!ax || !ay) return null;
      var M = { a0: ax[0], a1: ax[1], a2: ax[2], b0: ay[0], b1: ay[1], b2: ay[2] };
      // inverse of the 2x2 (dcolumn, drow) map, to assign beads back to cells
      var det = M.a1 * M.b2 - M.a2 * M.b1;
      if (Math.abs(det) < 1e-9) return null;
      model = M;

      // reassign with a tolerance that grows after the first pass
      var tol = (it2 === 0 ? 0.34 : 0.45);
      var used = {};
      var next = [];
      var order = beads.slice().sort(function (p, q) { return q.score - p.score || 0; });
      for (i = 0; i < order.length; i += 1) {
        var b = order[i];
        var dx = b.x - M.a0;
        var dy = b.y - M.b0;
        var cc = (dx * M.b2 - dy * M.a2) / det;
        var rr = (dy * M.a1 - dx * M.b1) / det;
        var ci = Math.round(cc);
        var ri = Math.round(rr);
        var ex = cc - ci;
        var ey = rr - ri;
        if (Math.abs(ex) > tol || Math.abs(ey) > tol) continue;
        var key = ci + ',' + ri;
        if (used[key]) continue;
        used[key] = 1;
        next.push({ c: ci, r: ri, b: b, i: i });
      }
      if (next.length < 6) return null;
      cells = next;
    }

    if (!model) return null;
    model.cells = cells;
    // align to the plate's own origin: the leftmost occupied column, top row
    var minc = 1e9;
    var minr = 1e9;
    var maxr = -1e9;
    for (var j = 0; j < cells.length; j += 1) {
      if (cells[j].c < minc) minc = cells[j].c;
      if (cells[j].r < minr) minr = cells[j].r;
      if (cells[j].r > maxr) maxr = cells[j].r;
    }
    model.minc = minc;
    model.minr = minr;
    model.rows = maxr - minr + 1;
    return model;
  }

  /**
   * Turn a bead lattice into the hand sequence.
   *
   * Beads, not cell samples: every inlier blob is one hand, so the sequence
   * cannot drift by half a cell the way a phase-based reader does over a wide
   * plate. Cells with no blob are sampled so a washed-out bead still lands, and
   * a column with no beads at all ends the plate.
   */
  function readBeads(mask, fit, opts) {
    opts = opts || {};
    var aff = refineHomography(fit.beads || [], fit, opts);
    var at = aff
      ? function (c, r) { return applyH(aff.H, c, r); }
      : (function () {
        var rad = (fit.angle || 0) * Math.PI / 180;
        var co = Math.cos(rad);
        var si = Math.sin(rad);
        return function (c, r) {
          var X = fit.ox + c * fit.px;
          var Y = fit.oy + r * fit.py;
          return { x: X * co - Y * si, y: X * si + Y * co };
        };
      }());

    var cells = {};
    var i;
    var list = aff ? aff.cells.map(function (e) {
      return { c: e.c, r: e.r, b: e.blob || { x: e.x, y: e.y, f: [0, 0, 0] } };
    }) : fit.inliers.map(function (it) {
      return { c: it.c, r: it.r, b: fit.beads[it.i] };
    });
    for (i = 0; i < list.length; i += 1) cells[list[i].c + ',' + list[i].r] = list[i].b;

    var minc = 1e9;
    var maxc = -1e9;
    var minr = 1e9;
    for (i = 0; i < list.length; i += 1) {
      if (list[i].c < minc) minc = list[i].c;
      if (list[i].c > maxc) maxc = list[i].c;
      if (list[i].r < minr) minr = list[i].r;
    }

    var maxCols = opts.maxCols || 64;
    var grid = [];
    var confGrid = [];
    var seq = [];
    var confs = [];
    var centres = [];
    var low = [];
    var px = fit.px;
    var py = fit.py;
    if (aff) {
      // local scale from the homography's 2x2 Jacobian at the plate's corner
      var o0 = applyH(aff.H, 0, 0) || { x: 0, y: 0 };
      var o1 = applyH(aff.H, 1, 0) || o0;
      var o2 = applyH(aff.H, 0, 1) || o0;
      px = Math.max(3, Math.hypot(o1.x - o0.x, o1.y - o0.y));
      py = Math.max(3, Math.hypot(o2.x - o0.x, o2.y - o0.y));
    }

    for (var c = minc; c <= maxc && c < minc + maxCols; c += 1) {
      var colClasses = [];
      var colConf = [];
      var any = false;
      for (var r = 0; r < ROWS; r += 1) {
        var ri = minr + r;
        var cell = cells[c + ',' + ri];
        var cls = -1;
        var conf = 0;
        if (cell) {
          var bc = blobClass(cell);
          cls = bc.c;
          conf = bc.conf;
          any = true;
        } else {
          // nothing detected here: sample the cell anyway, so a bead the blob
          // pass dropped (glare, a clipped edge) does not silently shorten the
          // sequence
          var p = at(c, ri);
          var s = sampleCell(mask, p.x, p.y, Math.min(px, py) * 0.9);
          if (s.cov > 0.16) {
            var t = 0;
            var ti = 0;
            var sec = 0;
            for (var k = 0; k < 3; k += 1) {
              if (s.f[k] > t) { sec = t; t = s.f[k]; ti = k; }
              else if (s.f[k] > sec) sec = s.f[k];
            }
            if (t / UNIT_N > 0.10) {
              cls = ti;
              conf = 0.5 * (t > 0 ? (t - sec) / t : 0);
              any = true;
            }
          }
        }
        colClasses.push(cls);
        colConf.push(cls >= 0 ? conf : 0);
        if (cls >= 0) {
          seq.push(cls);
          confs.push(conf);
          // A cell backed by a detected bead reports that bead's centroid, not
          // the grid's extrapolated position. The extrapolation drifts near a
          // photographed plate's edge, and anything drawing a marker from it
          // lands beside the bead instead of on it.
          var pt = cells[c + ',' + ri];
          if (pt && pt.x !== undefined && pt.y !== undefined && pt.w) {
            centres.push({ x: pt.x, y: pt.y, c: c, r: r });
          } else {
            var cc = at(c, ri);
            centres.push({ x: cc.x, y: cc.y, c: c, r: r });
          }
          if (conf < 0.18) low.push(seq.length - 1);
        }
      }
      if (!any) break;
      grid.push(colClasses);
      confGrid.push(colConf);
    }

    // Report the spacing the cells actually have. The Jacobian at the plate's
    // corner drifts against the refitted grid, and a pitch that disagrees with
    // the real bead spacing makes every consumer that sizes a cell from it
    // (the review overlay) render boxes that do not match the beads.
    if (centres.length > 1) {
      var byCR = {};
      var ci2;
      for (ci2 = 0; ci2 < centres.length; ci2 += 1) byCR[centres[ci2].c + ',' + centres[ci2].r] = centres[ci2];
      var hor = [];
      var ver = [];
      for (ci2 = 0; ci2 < centres.length; ci2 += 1) {
        var pp = centres[ci2];
        var qc = byCR[(pp.c + 1) + ',' + pp.r];
        var qr = byCR[pp.c + ',' + (pp.r + 1)];
        if (qc) hor.push(Math.hypot(qc.x - pp.x, qc.y - pp.y));
        if (qr) ver.push(Math.hypot(qr.x - pp.x, qr.y - pp.y));
      }
      function med(a) { a.sort(function (x, y) { return x - y; }); return a[Math.floor(a.length / 2)]; }
      if (hor.length) px = med(hor);
      if (ver.length) py = med(ver);
    }

    var confSum = 0;
    for (i = 0; i < confs.length; i += 1) confSum += confs[i];

    // Post-fit structural check. The affine refit can otherwise reach across a
    // long thin structure (a column of interface text) and hand back a grid full
    // of holes; a real plate is dense from the top of every column.
    var badCols = 0;
    for (i = 0; i < grid.length; i += 1) {
      var filled = 0;
      var gapSeen = false;
      var ok = true;
      for (var ri2 = 0; ri2 < ROWS; ri2 += 1) {
        if (grid[i][ri2] >= 0) {
          if (gapSeen) ok = false;
          filled += 1;
        } else if (filled > 0) gapSeen = true;
      }
      if (!ok || !filled) badCols += 1;
    }

    var o = at(minc, minr);
    return {
      grid: grid,
      confGrid: confGrid,
      colStart: minc,
      seq: seq,
      px: px,
      py: py,
      origin: o,
      cols: grid.length,
      skew: fit.angle,
      confidence: confs.length ? confSum / confs.length : 0,
      low: low,
      centres: centres,
      hits: list.length,
      angle: fit.angle,
      badCols: badCols,
      affine: aff ? { a: [aff.a0, aff.a1, aff.a2], b: [aff.b0, aff.b1, aff.b2] } : null
    };
  }

  /**
   * How well a read result is actually supported by the pixels.
   *
   * Every claimed cell is sampled in the mask: a real bead plate is a dense
   * block of coloured cells, while a mis-fit onto specks or onto a slab of felt
   * produces cells that are empty or only half covered. This is the tie-breaker
   * between candidate bead groups — the fit score alone will happily prefer a
   * larger, wrong grid.
   */
  function verifyCells(mask, out) {
    if (!out.centres.length) return { mean: 0, strong: 0, gap: 1, fill: 0 };
    var sum = 0;
    var strong = 0;
    var pitch = Math.max(6, Math.min(out.px, out.py));
    var i;
    for (i = 0; i < out.centres.length; i += 1) {
      var c = out.centres[i];
      var s = sampleCell(mask, c.x, c.y, pitch);
      var cov = Math.min(1, s.cov / 0.55);
      sum += cov;
      if (cov > 0.6) strong += 1;
    }

    // Separation: the empty point where four cells meet must be background. A
    // bead is a disc inside its cell, so the corners of a cell are bare; a slab
    // of colour, a text block or a wall of interface fill has no bare corners.
    // Corners rather than edge midpoints, because two beads can touch while the
    // four-cell corner stays clear.
    var gaps = 0;
    var gapSum = 0;
    var byCell = {};
    for (i = 0; i < out.centres.length; i += 1) {
      byCell[out.centres[i].c + ',' + out.centres[i].r] = out.centres[i];
    }
    var pr = pitch * 0.11;
    for (i = 0; i < out.centres.length; i += 1) {
      var a = out.centres[i];
      var dxs = [0.5, -0.5];
      var dys = [0.5, -0.5];
      for (var kx = 0; kx < 2; kx += 1) {
        for (var ky = 0; ky < 2; ky += 1) {
          // only probe a corner inside the plate's cell block
          var nb = byCell[(a.c + (dxs[kx] > 0 ? 1 : -1)) + ',' + (a.r + (dys[ky] > 0 ? 1 : -1))];
          if (!nb) continue;
          var sx = a.x + dxs[kx] * pitch * 0.5;
          var sy = a.y + dys[ky] * pitch * 0.5;
          gapSum += sampleCell(mask, sx, sy, pr * 2).cov;
          gaps += 1;
        }
      }
    }
    return {
      mean: sum / out.centres.length,
      strong: strong / out.centres.length,
      gap: gaps ? gapSum / gaps : 0,
      fill: out.centres.length / Math.max(1, out.cols * ROWS)
    };
  }

  /* ---------------- public ---------------- */

  var OUTCOME = ['B', 'P', 'T'];   // class order: 0 red, 1 blue, 2 green

  /**
   * Detect and read the bead plate.
   * img  : {data,width,height} RGBA
   * opts : { swap:boolean }  swap = the board uses red for Player / blue for Banker
   * Returns null when no plate-shaped lattice is found.
   */
  function read(img, opts) {
    opts = opts || {};
    var mask = opts.mask || makeMask(img);

    var out = null;

    // Bead path first. It is the one that survives a photograph: it needs only
    // that beads exist and sit on a six-row lattice, not that the whole frame
    // is a periodic texture. The projection path stays as the fallback for
    // images where blobs are too merged to separate (heavy blur, low contrast).
    if (opts.beads !== false) {
      var blobList = beadBlobs(mask);
      var maxSide = Math.min(mask.w, mask.h) / 8;
      var sets = pickBeadSets(blobList, { minFill: 0.55, maxSide: maxSide })
        .concat(pickBeadSets(blobList, { minFill: 0.26, maxSide: maxSide }));
      var chosen = null;
      for (var si = 0; si < sets.length; si += 1) {
        var beads = sets[si];
        if (beads.length < 6) continue;
        var fit = fitBeadGrid(beads, { angles: opts.angles });
        if (!fit) continue;
        // A missing bead is normal (a digit punches a hole in a small bead, the
        // camera merges two neighbours), so a column does not have to be a
        // perfect prefix. A grid where a third of the columns are malformed is
        // a slipped fit, not a plate.
        if (fit.badCols > Math.max(1, Math.floor(fit.colCount * 0.34))) continue;
        var cand0 = readBeads(mask, fit, opts);
        if (cand0.seq.length < 4) continue;
        if (cand0.badCols > Math.max(1, Math.floor(cand0.cols * 0.34))) continue;
        var v = verifyCells(mask, cand0);
        // Cells must contain beads AND the gaps between them must be empty.
        // Separation is the strongest single discriminator on a real screen: a
        // bead plate is discs on a panel, so its cell middles are filled and its
        // inter-cell middles are not. A slab of felt, a wall of interface colour
        // or a grid of text has no such gap, and it is heavily penalised here —
        // that is what stops a dense 30-column false fit from outscoring a
        // genuine 5-column plate on cell count alone.
        var sep = Math.max(0, 1 - v.gap);
        if (sep < 0.12) continue;
        var quality = cand0.seq.length * (0.3 + v.strong) * sep * sep * (0.4 + v.fill);
        if (!chosen || quality > chosen.quality) chosen = { out: cand0, quality: quality, verify: v, fit: fit };
      }
      if (chosen && chosen.verify.strong >= 0.5) {
        out = chosen.out;
        out.score = chosen.fit.score;
        out.verify = chosen.verify;
      }
    }

    if (!out) {
      var found;
      if (opts.noSkew) {
        var lat0 = findLattice(mask, opts);
        found = lat0 ? { skew: 0, mask: mask, lat: lat0 } : null;
      } else if (opts.skew) {
        var fixed = rotateMask(mask, opts.skew);
        var lt = findLattice(fixed, opts);
        found = lt ? { skew: opts.skew, mask: fixed, lat: lt } : null;
      } else {
        found = bestSkew(mask, opts);
      }
      if (!found) return null;

      out = readLattice(found.mask, found.lat, opts);
      out.skew = found.skew;
      out.score = found.lat.score;

      // The lattice path has no blob support behind it, so it needs the same
      // pixel-level check the bead path takes for granted: cells filled, gaps
      // between them empty, and a pitch that could plausibly be a bead. A
      // texture, a row of interface text or a moire band otherwise resolves
      // into a large, confident-looking, completely invented shoe — the exact
      // failure this gate exists to stop.
      var lv = verifyCells(found.mask, out);
      var lp = Math.min(out.px, out.py);
      if (lp < 8 || lv.strong < 0.30 || lv.fill < 0.5) return null;
      out.verify = lv;

      out.latticeBox = {
        x: Math.round(found.lat.ox),
        y: Math.round(found.lat.oy),
        w: Math.round(found.lat.px * (out.cols + 1)),
        h: Math.round(found.lat.py * ROWS),
        skew: found.skew
      };
    } else if (!out.latticeBox) {
      out.latticeBox = boxOf(out);
    }

    var seq = out.seq;
    if (opts.swap) {
      seq = seq.map(function (c) {
        if (c === 0) return 1;
        if (c === 1) return 0;
        return c;
      });
      out.grid = out.grid.map(function (col) {
        return col.map(function (c) {
          if (c === 0) return 1;
          if (c === 1) return 0;
          return c;
        });
      });
    }
    out.seq = seq;
    out.hands = seq.map(function (c) { return OUTCOME[c]; });
    out.counts = {
      B: out.hands.filter(function (h) { return h === 'B'; }).length,
      P: out.hands.filter(function (h) { return h === 'P'; }).length,
      T: out.hands.filter(function (h) { return h === 'T'; }).length
    };
    return out;
  }

  /** Axis-aligned box covering the detected cells. */
  function boxOf(out) {
    if (out.centres && out.centres.length) {
      var minx = 1e9;
      var miny = 1e9;
      var maxx = -1e9;
      var maxy = -1e9;
      for (var i = 0; i < out.centres.length; i += 1) {
        var q = out.centres[i];
        if (q.x < minx) minx = q.x;
        if (q.y < miny) miny = q.y;
        if (q.x > maxx) maxx = q.x;
        if (q.y > maxy) maxy = q.y;
      }
      var hx = out.px * 0.5;
      var hy = out.py * 0.5;
      return {
        x: Math.round(minx - hx), y: Math.round(miny - hy),
        w: Math.round(maxx - minx + out.px), h: Math.round(maxy - miny + out.py),
        skew: out.skew || 0
      };
    }
    var m = out.px * out.cols;
    var n = out.py * ROWS;
    var rad = (out.skew || 0) * Math.PI / 180;
    var co = Math.cos(rad);
    var si = Math.sin(rad);
    var pts = [[0, 0], [m, 0], [0, n], [m, n]];
    var minx = 1e9;
    var miny = 1e9;
    var maxx = -1e9;
    var maxy = -1e9;
    for (var i = 0; i < pts.length; i += 1) {
      var x = out.origin.x + pts[i][0] * co - pts[i][1] * si;
      var y = out.origin.y + pts[i][0] * si + pts[i][1] * co;
      if (x < minx) minx = x;
      if (y < miny) miny = y;
      if (x > maxx) maxx = x;
      if (y > maxy) maxy = y;
    }
    return {
      x: Math.round(minx), y: Math.round(miny),
      w: Math.round(maxx - minx), h: Math.round(maxy - miny),
      skew: out.skew || 0
    };
  }

  return {
    ROWS: ROWS,
    OUTCOME: OUTCOME,
    classifyRGB: classifyRGB,
    makeMask: makeMask,
    sampleCell: sampleCell,
    findLattice: findLattice,
    findBlobs: findBlobs,
    beadBlobs: beadBlobs,
    pickBeadSets: pickBeadSets,
    blobClass: blobClass,
    fitBeadGrid: fitBeadGrid,
    readBeads: readBeads,
    verifyCells: verifyCells,
    refineHomography: refineHomography,
    applyH: applyH,
    suggestRegion: suggestRegion,
    readLattice: readLattice,
    dominantPeriod: dominantPeriod,
    rotateMask: rotateMask,
    bestSkew: bestSkew,
    read: read,
    locate: locate,
    cropImage: cropImage
  };
}));
