/**
 * CYCLE IQ — Strict LH Camera Validation and State Machine  v2.0
 *
 * Implements the full canCapture gate:
 *   cassetteDetected AND fullyInsideROI AND validCoverage
 *   AND correctOrientation AND confirmedLH AND NOT detectedFSH
 *   AND cMarkingVisible AND rMarkingVisible AND tMarkingVisible
 *   AND validBrightness AND validSharpness AND stableForRequiredDuration
 *
 * State machine:
 *   SEARCHING → ALIGNING → VALIDATING → STABILIZING → CAPTURING
 *   → ANALYZING → RESULT
 *
 * v2.0 fix: corrected C/R/T letter positions to match actual PathyaHealth
 * cassette geometry (measured from assets/cassette_lh.png 284×854px):
 *   C centre: 41.1% of cassette height  (was 39.0% — 18px off)
 *   R centre: 49.3% of cassette height  (was 45.5% — 32px off → sampled
 *             the reading-window membrane → contrast -29.9 → false MISSING)
 *   T centre: 57.4% of cassette height  (was 52.0% — 46px off)
 *
 * Also: narrow the line-sample strip to 1.5% (just the ink band), use a
 * ±5% adaptive search window so minor per-cassette layout variation doesn't
 * cause false rejection, and broaden the contrast threshold to 1.5 (the
 * T letter produces ~2.5 contrast in the reference, real cassettes under
 * varying lighting can be lower).
 */

// ─────────────────────────────────────────────────────────
//  CONFIGURATION  (all thresholds in one place)
// ─────────────────────────────────────────────────────────
const SCAN_CFG = {
  // Stability: how many consecutive valid frames AND how long (ms) before capture
  REQUIRED_STABLE_FRAMES:   10,
  REQUIRED_STABLE_MS:      750,

  // Brightness limits (0–255 luminance of cassette region)
  MIN_BRIGHTNESS:   18,
  MAX_BRIGHTNESS:  245,

  // Blur: luminance variance inside cassette region
  MIN_BLUR_VAR:     12,

  // Cassette presence: fraction of guide-region pixels above lum 100
  MIN_WHITE_FRACTION: 0.22,

  // Corner: each corner must be >= this fraction of the guide-region average luminance
  CORNER_MIN_RATIO: 0.28,

  // Edge: each edge strip must be >= this fraction of guide-region average
  EDGE_MIN_RATIO: 0.30,

  // Orientation: inverted if botHalf > topHalf * this ratio AND botHalf > 60
  ORIENTATION_INVERT_RATIO: 1.9,

  // ── C/R/T detection ────────────────────────────────────────────────────
  //
  // CORRECTED positions (v2.0) — measured from assets/cassette_lh.png (284×854).
  // The cassette has three ink clusters in the left label column:
  //   C cluster centre: y≈351 → 41.1% of image height
  //   R cluster centre: y≈421 → 49.3% of image height
  //   T cluster centre: y≈490 → 57.4% of image height
  //
  // FSH cassette is identical in layout (same 284×854 image, same cluster positions):
  //   C≈41.3%  R≈49.1%  T≈56.7%
  //
  // Previous code used C=39%, R=45.5%, T=52% — these put R and T in the
  // reading-window membrane (high reflectance), producing negative contrast
  // → false "missing" rejection on every real cassette.
  //
  // Detection strategy: for each label, scan a ±CRT_SEARCH_RADIUS_FRAC window
  // around the expected centre, pick the row with highest positive contrast.
  // This tolerates ±3% cassette-to-cassette layout variation.
  CRT_LINE_FRAC_LH:  { C: 0.411, R: 0.493, T: 0.574 },
  CRT_LINE_FRAC_FSH: { C: 0.413, R: 0.491, T: 0.567 },

  // Search radius around each expected centre (fraction of guide height)
  CRT_SEARCH_RADIUS_FRAC: 0.045,

  // Line-sample height: narrow strip (1.5% of guide) captures just the ink band.
  // Using 3% (old value) averaged ink pixels with surrounding paper → low contrast.
  CRT_LINE_HEIGHT_FRAC: 0.015,

  // Minimum positive contrast (paper lum − line lum) to accept a letter as present.
  // Lowered from 2.5 to 1.5: the T letter in reference image achieves ~2.4 in ideal
  // lighting; real cassettes scanned at angle or in dim light need more headroom.
  CRT_MIN_CONTRAST: 1.5,

  // Paper brightness range: outside this range the region is unreadable
  CRT_PAPER_MIN:  40,
  CRT_PAPER_MAX: 253,

  // Left-column x and width for CRT detection (fraction of guide width)
  CRT_COL_X_FRAC:  0.02,
  CRT_COL_W_FRAC:  0.30,

  // Right-label ink: minimum dark-pixel fraction in the right-side label zone.
  // Lowered from 0.01 to 0.005 — the right label area is very small in camera
  // pixels on most phones; even a few dark pixels should suffice.
  CRT_RIGHT_INK_MIN: 0.005,

  // LH/FSH NCC: margin needed to confidently reject wrong type
  NCC_WRONG_TYPE_MARGIN: 0.06,
  NCC_VOTE_THRESHOLD:    0.02,
  NCC_CONFIDENCE_MARGIN: 0.04,

  // Corner movement between frames (camera pixels) to reset stability
  CORNER_MOVEMENT_RESET_PX: 12,

  // Content-based motion: luminance delta in a corner patch that resets the
  // stability window (guide-corner positions are constant, so they cannot
  // detect cassette or camera movement on their own).
  CORNER_LUM_DELTA_RESET: 30,

  // Safety margin inset from guide edge for corner checks (% of guide w/h)
  CORNER_INSET_FRAC: 0.02,
};

// ─────────────────────────────────────────────────────────
//  STATE MACHINE
// ─────────────────────────────────────────────────────────
const ScanState = Object.freeze({
  SEARCHING:   "SEARCHING",
  ALIGNING:    "ALIGNING",
  VALIDATING:  "VALIDATING",
  STABILIZING: "STABILIZING",
  CAPTURING:   "CAPTURING",
  ANALYZING:   "ANALYZING",
  RESULT:      "RESULT",
});

let scannerState     = ScanState.SEARCHING;
let stableFrames     = 0;
let stableStartMs    = 0;
let lastCornerPos    = null;   // {TL,TR,BL,BR} in camera pixels — for movement detection
let lastCornerLum    = null;   // measured corner-patch luminances — content-based motion
let captureTriggered = false;  // prevent duplicate triggers in one sweep
let validationBusy   = false;  // prevent overlapping async validations

// STRICT CAPTURE PERMISSION — default DENIED. Capture may only be enabled by
// an all-mandatory-conditions-pass validation result, and the permission goes
// stale (auto-disabled) unless a fresh passing frame arrives within the TTL.
// TTL is set to 1200ms: at ~15 validation fps (every 2nd animation frame,
// each async call taking ~50-150ms) a valid frame arrives every ~130ms.
// 600ms was marginal on slow devices. 1200ms gives 8-9 frames of headroom
// while still auto-disabling promptly when the cassette is removed.
window.__cycleIQCaptureAllowed    = false;
window.__cycleIQCaptureAllowedAt  = 0;
const CAPTURE_PERMISSION_TTL_MS    = 1200;

// All checks for the current frame
let frameChecks = {
  brightness:        false,
  blur:              false,
  cassettePresent:   false,
  cornersInROI:      false,
  edgesVisible:      false,
  orientationOK:     false,
  lhConfirmed:       false,     // null = unknown, false = wrong, true = confirmed
  fshDetected:       false,
  cVisible:          false,
  rVisible:          false,
  tVisible:          false,
};

// Expose state for diagnostic panel
window._scanState  = () => scannerState;
window._scanChecks = () => ({ ...frameChecks });

// ─────────────────────────────────────────────────────────
//  STATE TRANSITIONS
// ─────────────────────────────────────────────────────────

function transitionTo(newState) {
  if (scannerState === newState) return;
  console.log(`[State] ${scannerState} → ${newState}`);
  scannerState = newState;

  if (newState !== ScanState.STABILIZING && newState !== ScanState.CAPTURING) {
    stableFrames  = 0;
    stableStartMs = 0;
    captureTriggered = false;
  }
}

function resetToSearching(reason) {
  stableFrames     = 0;
  stableStartMs    = 0;
  captureTriggered = false;
  lastCornerPos    = null;
  lastCornerLum    = null;
  frameChecks      = Object.fromEntries(Object.keys(frameChecks).map(k => [k, false]));
  transitionTo(ScanState.SEARCHING);
}

// ─────────────────────────────────────────────────────────
//  COORDINATE HELPERS  (identical to getCoverMap in app.js)
// ─────────────────────────────────────────────────────────

function _getCoverMap(videoEl) {
  const area  = document.getElementById("scan-area");
  if (!area) return null;
  const dispW = area.offsetWidth;
  const dispH = area.offsetHeight;
  const camW  = videoEl.videoWidth;
  const camH  = videoEl.videoHeight;
  if (!camW || !camH || !dispW || !dispH) return null;
  const scale   = Math.max(dispW / camW, dispH / camH);
  const offsetX = (camW - dispW / scale) / 2;
  const offsetY = (camH - dispH / scale) / 2;
  return { scale, offsetX, offsetY, dispW, dispH, camW, camH };
}

function _cssToCam(map, px, py) {
  return {
    x: Math.max(0, Math.min(map.camW - 1, Math.round(map.offsetX + px / map.scale))),
    y: Math.max(0, Math.min(map.camH - 1, Math.round(map.offsetY + py / map.scale))),
  };
}

function _cssRegionToCam(map, px, py, pw, ph) {
  const tl = _cssToCam(map, px,      py);
  const br = _cssToCam(map, px + pw, py + ph);
  return { x: tl.x, y: tl.y, w: Math.max(1, br.x - tl.x), h: Math.max(1, br.y - tl.y) };
}

/** Guide rectangle in CSS scan-area coordinates */
function _getGuideCss(map) {
  const { dispW, dispH } = map;
  return {
    x: dispW * 0.29,
    y: dispH * 0.10,
    w: dispW * 0.42,
    h: dispH * 0.80,
  };
}

// ─────────────────────────────────────────────────────────
//  PIXEL HELPERS
// ─────────────────────────────────────────────────────────

/** Average luminance from ImageData.data array */
function _lum(data, step) {
  if (!data || !data.length) return 128;
  const s = (step || 4) * 4;
  let sum = 0, n = 0;
  for (let i = 0; i < data.length; i += s) {
    sum += (data[i] + data[i+1] + data[i+2]) / 3;
    n++;
  }
  return n > 0 ? sum / n : 128;
}

/** Luminance variance */
function _lumVar(data, mean, step) {
  if (!data || !data.length) return 999;
  const s = (step || 4) * 4;
  let sum = 0, n = 0;
  for (let i = 0; i < data.length; i += s) {
    const lum = (data[i] + data[i+1] + data[i+2]) / 3;
    sum += (lum - mean) * (lum - mean);
    n++;
  }
  return n > 0 ? sum / n : 999;
}

/** Read a camera-pixel region from the overlay canvas */
function _readCam(canvas, x, y, w, h) {
  x = Math.max(0, Math.round(x));
  y = Math.max(0, Math.round(y));
  w = Math.max(1, Math.min(canvas.width  - x, Math.round(w)));
  h = Math.max(1, Math.min(canvas.height - y, Math.round(h)));
  if (w < 1 || h < 1) return null;
  try { return canvas.getContext("2d").getImageData(x, y, w, h).data; }
  catch (e) { return null; }
}

// ─────────────────────────────────────────────────────────
//  VALIDATE BRIGHTNESS
// ─────────────────────────────────────────────────────────

function _checkBrightness(canvas, guide, map) {
  const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);
  // Sample centre 60%
  const cx = camGuide.x + Math.round(camGuide.w * 0.20);
  const cy = camGuide.y + Math.round(camGuide.h * 0.20);
  const cw = Math.round(camGuide.w * 0.60);
  const ch = Math.round(camGuide.h * 0.60);
  const data = _readCam(canvas, cx, cy, cw, ch);
  if (!data) return { ok: false, reason: "Cannot read camera frame", brightness: 0, blur: 0 };

  const brightness = _lum(data, 8);
  const blur       = _lumVar(data, brightness, 8);

  if (brightness < SCAN_CFG.MIN_BRIGHTNESS)
    return { ok: false, reason: "Insufficient lighting. Move to a brighter area.", event: "IMAGE_TOO_DARK", brightness, blur };
  if (brightness > SCAN_CFG.MAX_BRIGHTNESS)
    return { ok: false, reason: "Too much brightness. Reduce the light or disable the flash.", event: "IMAGE_TOO_BRIGHT", brightness, blur };
  if (blur < SCAN_CFG.MIN_BLUR_VAR)
    return { ok: false, reason: "Image is blurry. Hold the camera steady and focus on the strip.", event: "IMAGE_BLURRY", brightness, blur };

  return { ok: true, reason: "", brightness, blur };
}

// ─────────────────────────────────────────────────────────
//  VALIDATE CASSETTE PRESENCE
// ─────────────────────────────────────────────────────────

function _checkCassettePresence(canvas, guide, map, guideBrightness) {
  const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);
  const data = _readCam(canvas, camGuide.x, camGuide.y, camGuide.w, camGuide.h);
  if (!data) return { ok: false, reason: "Cannot read guide region" };

  let bright = 0, total = 0;
  for (let i = 0; i < data.length; i += 32) {
    if ((data[i] + data[i+1] + data[i+2]) / 3 > 100) bright++;
    total++;
  }
  const frac = total > 0 ? bright / total : 0;
  if (frac < SCAN_CFG.MIN_WHITE_FRACTION)
    return { ok: false, reason: "Place the complete test strip inside the rectangular guide.", frac };
  return { ok: true, frac };
}

// ─────────────────────────────────────────────────────────
//  VALIDATE ALL 4 EDGES VISIBLE
// ─────────────────────────────────────────────────────────

function _checkEdges(canvas, guide, map, guideBrightness) {
  const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);
  const edgeW = Math.round(camGuide.w * 0.08);
  const edgeH = Math.round(camGuide.h * 0.06);
  const thresh = guideBrightness * SCAN_CFG.EDGE_MIN_RATIO;

  const topData  = _readCam(canvas, camGuide.x, camGuide.y,                            camGuide.w, edgeH);
  const botData  = _readCam(canvas, camGuide.x, camGuide.y + camGuide.h - edgeH,       camGuide.w, edgeH);
  const lefData  = _readCam(canvas, camGuide.x,                  camGuide.y,            edgeW,      camGuide.h);
  const rigData  = _readCam(canvas, camGuide.x + camGuide.w - edgeW, camGuide.y,        edgeW,      camGuide.h);

  const tl = _lum(topData, 4), bl = _lum(botData, 4);
  const ll = _lum(lefData, 4), rl = _lum(rigData, 4);

  if (tl < thresh) return { ok: false, reason: "Place the complete test strip inside the rectangular guide." };
  if (bl < thresh) return { ok: false, reason: "Place the complete test strip inside the rectangular guide." };
  if (ll < thresh) return { ok: false, reason: "Place the complete test strip inside the rectangular guide." };
  if (rl < thresh) return { ok: false, reason: "Place the complete test strip inside the rectangular guide." };
  return { ok: true };
}

// ─────────────────────────────────────────────────────────
//  VALIDATE ALL 4 CORNERS INSIDE ROI
// ─────────────────────────────────────────────────────────

function _checkCorners(canvas, guide, map, guideBrightness) {
  const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);
  const cW  = Math.round(camGuide.w * 0.14);
  const cH  = Math.round(camGuide.h * 0.09);
  const PAD = Math.round(camGuide.w * SCAN_CFG.CORNER_INSET_FRAC);
  const min = Math.max(25, guideBrightness * SCAN_CFG.CORNER_MIN_RATIO);

  const TLd = _readCam(canvas, camGuide.x + PAD,                       camGuide.y + PAD,                       cW, cH);
  const TRd = _readCam(canvas, camGuide.x + camGuide.w - cW - PAD,     camGuide.y + PAD,                       cW, cH);
  const BLd = _readCam(canvas, camGuide.x + PAD,                       camGuide.y + camGuide.h - cH - PAD,     cW, cH);
  const BRd = _readCam(canvas, camGuide.x + camGuide.w - cW - PAD,     camGuide.y + camGuide.h - cH - PAD,     cW, cH);

  const TL = _lum(TLd, 4), TR = _lum(TRd, 4), BL = _lum(BLd, 4), BR = _lum(BRd, 4);

  // Store corner positions and their measured luminances. The luminances feed
  // the content-based movement detector (positions are guide-derived and
  // constant for a static camera, so they alone can never detect motion).
  const corners = {
    TL: { x: camGuide.x + PAD + cW/2,                        y: camGuide.y + PAD + cH/2 },
    TR: { x: camGuide.x + camGuide.w - PAD - cW/2,           y: camGuide.y + PAD + cH/2 },
    BL: { x: camGuide.x + PAD + cW/2,                        y: camGuide.y + camGuide.h - PAD - cH/2 },
    BR: { x: camGuide.x + camGuide.w - PAD - cW/2,           y: camGuide.y + camGuide.h - PAD - cH/2 },
  };
  const lums = { TL, TR, BL, BR };

  if (TL < min) return { ok: false, reason: "Place the complete test strip inside the rectangular guide.",    corners };
  if (TR < min) return { ok: false, reason: "Place the complete test strip inside the rectangular guide.",   corners };
  if (BL < min) return { ok: false, reason: "Place the complete test strip inside the rectangular guide.", corners };
  if (BR < min) return { ok: false, reason: "Place the complete test strip inside the rectangular guide.", corners };
  return { ok: true, corners, lums };
}

// ─────────────────────────────────────────────────────────
//  VALIDATE ORIENTATION
// ─────────────────────────────────────────────────────────

function _checkOrientation(canvas, guide, map) {
  const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);

  // Upside down check: botHalf much brighter than topHalf
  const topData = _readCam(canvas, camGuide.x, camGuide.y,                        camGuide.w, Math.round(camGuide.h * 0.40));
  const botData = _readCam(canvas, camGuide.x, camGuide.y + Math.round(camGuide.h * 0.60), camGuide.w, Math.round(camGuide.h * 0.40));
  const topAvg  = _lum(topData, 8);
  const botAvg  = _lum(botData, 8);

  if (botAvg > topAvg * SCAN_CFG.ORIENTATION_INVERT_RATIO && botAvg > 60)
    return { ok: false, reason: "Incorrect strip orientation. Rotate the strip into the correct position." };

  // Sideways check: guide W > 60% of guide H means the strip is horizontal
  if (guide.w > guide.h * 0.6)
    return { ok: false, reason: "Incorrect strip orientation. Rotate the strip into the correct position." };

  return { ok: true };
}

// ─────────────────────────────────────────────────────────
//  VALIDATE C/R/T MARKINGS  v2.0
//
//  Detects printed C, R, T letters in the left label column.
//
//  ROOT CAUSE OF FALSE REJECTION (fixed here):
//  The previous code used fixed row fractions C=39%, R=45.5%, T=52% which
//  put R and T in the reading-window membrane region (high reflectance).
//  The membrane is brighter than paper → contrast = paper − membrane < 0
//  → every real cassette was falsely rejected as "CRT markings missing".
//
//  FIX:
//  1. Use correct fractions from pixel measurement of cassette_lh.png:
//       C=41.1%  R=49.3%  T=57.4%  (LH)
//       C=41.3%  R=49.1%  T=56.7%  (FSH)
//  2. Narrow line-sample height to 1.5% (was 3%) so only ink pixels
//     are averaged, not surrounding paper that dilutes the contrast.
//  3. Adaptive search: scan ±4.5% around each expected centre and
//     accept the row with the highest positive contrast. This tolerates
//     per-cassette layout variation and mobile scale differences.
//  4. Lower minimum contrast threshold to 1.5 (was 2.5); the T letter
//     on the reference image achieves 2.4 in perfect lab light; real
//     devices in variable lighting need headroom.
// ─────────────────────────────────────────────────────────

function _checkCRTMarkings(canvas, guide, map, testType) {
  const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);

  // Correct CRT fractions measured from actual cassette image
  const linePos = (testType === "FSH")
    ? SCAN_CFG.CRT_LINE_FRAC_FSH
    : SCAN_CFG.CRT_LINE_FRAC_LH;

  // Left column: x starts at 2% of guide width, width = 30%
  const colX = camGuide.x + Math.round(camGuide.w * SCAN_CFG.CRT_COL_X_FRAC);
  const colW = Math.round(camGuide.w * SCAN_CFG.CRT_COL_W_FRAC);

  // Narrow line strip: 1.5% of guide height (≈ single letter stroke width)
  const lineH = Math.max(2, Math.round(camGuide.h * SCAN_CFG.CRT_LINE_HEIGHT_FRAC));

  // Paper-sample height: 2× lineH above and below the best row
  const paperH = Math.max(2, lineH * 2);

  // Search radius: ±4.5% of guide height
  const searchR = Math.round(camGuide.h * SCAN_CFG.CRT_SEARCH_RADIUS_FRAC);
  // Minimum pixels to step during search (avoid re-reading same row)
  const searchStep = Math.max(1, Math.round(lineH / 2));

  const missing = [], unreadable = [];
  // Diagnostic data for diag panel
  const crtDiag = {};

  for (const [label, frac] of Object.entries(linePos)) {
    const centreY = camGuide.y + Math.round(frac * camGuide.h);
    const yMin    = centreY - searchR;
    const yMax    = centreY + searchR;

    let bestContrast = -999;
    let bestY        = centreY;
    let bestLineVal  = 128;
    let bestPaper    = 128;

    // Scan the search window to find the row with the highest positive contrast
    for (let y = yMin; y <= yMax; y += searchStep) {
      // Clamp to canvas bounds
      const lineTop  = Math.max(0, y - Math.round(lineH / 2));
      const aboveTop = Math.max(0, y - lineH * 3);
      const belowTop = Math.min(camGuide.y + camGuide.h - paperH, y + lineH);

      if (lineTop + lineH > canvas.height) continue;
      if (aboveTop + paperH > canvas.height) continue;

      const lineData  = _readCam(canvas, colX, lineTop,  colW, lineH);
      const aboveData = _readCam(canvas, colX, aboveTop, colW, paperH);
      const belowData = _readCam(canvas, colX, belowTop, colW, paperH);

      if (!lineData || !aboveData || !belowData) continue;

      const lineVal  = _lum(lineData,  2);
      const aboveVal = _lum(aboveData, 2);
      const belowVal = _lum(belowData, 2);
      const paper    = (aboveVal + belowVal) / 2;
      const contrast = paper - lineVal;

      if (contrast > bestContrast) {
        bestContrast = contrast;
        bestY        = y;
        bestLineVal  = lineVal;
        bestPaper    = paper;
      }
    }

    crtDiag[label] = {
      bestY, bestContrast: bestContrast.toFixed(2),
      frac: ((bestY - camGuide.y) / camGuide.h).toFixed(3),
      lineVal: bestLineVal.toFixed(1), paper: bestPaper.toFixed(1),
    };

    if (bestPaper < SCAN_CFG.CRT_PAPER_MIN || bestPaper > SCAN_CFG.CRT_PAPER_MAX) {
      unreadable.push(label);
    } else if (bestContrast < SCAN_CFG.CRT_MIN_CONTRAST) {
      missing.push(label);
    }
  }

  // Expose diag data
  window._crtDiag = crtDiag;
  console.log("[CRT]", JSON.stringify(crtDiag));

  // ── Right-side label check ────────────────────────────────────────────
  // The printed "LH Test" / "FSH Test" label sits in the right 20% of the
  // cassette, between 30%–68% of cassette height.
  const rColX  = camGuide.x + Math.round(camGuide.w * 0.78);
  const rColW  = Math.max(2, Math.round(camGuide.w * 0.18));
  const rRowY  = camGuide.y + Math.round(camGuide.h * 0.30);
  const rRowH  = Math.max(2, Math.round(camGuide.h * 0.38));
  const rightData = _readCam(canvas, rColX, rRowY, rColW, rRowH);
  let rightInk = 0;
  if (rightData) {
    let dark = 0, total = 0;
    // Sample every 4th pixel (step 16 bytes) for speed
    for (let i = 0; i < rightData.length; i += 16) {
      if ((rightData[i] + rightData[i+1] + rightData[i+2]) / 3 < 160) dark++;
      total++;
    }
    rightInk = total > 0 ? dark / total : 0;
  }

  window._rightInkDiag = rightInk;
  console.log("[CRT] rightInk=" + rightInk.toFixed(4) + " threshold=" + SCAN_CFG.CRT_RIGHT_INK_MIN);

  if (rightInk < SCAN_CFG.CRT_RIGHT_INK_MIN) {
    return {
      ok: false,
      C: !missing.includes("C"), R: !missing.includes("R"), T: !missing.includes("T"),
      reason: "Keep C, R and T on the left side and LH Test on the right.",
      diag: crtDiag, rightInk,
    };
  }

  if (unreadable.length > 0) {
    return {
      ok: false, C: false, R: false, T: false,
      reason: "Keep C, R and T on the left side and LH Test on the right.",
      diag: crtDiag, rightInk,
    };
  }

  if (missing.length > 0) {
    return {
      ok: false,
      C: !missing.includes("C"), R: !missing.includes("R"), T: !missing.includes("T"),
      reason: "Keep C, R and T on the left side and LH Test on the right.",
      diag: crtDiag, rightInk,
    };
  }

  return { ok: true, C: true, R: true, T: true, rightLabelInk: rightInk, diag: crtDiag };
}

// ─────────────────────────────────────────────────────────
//  VALIDATE CASSETTE MOVEMENT (stability)
// ─────────────────────────────────────────────────────────

// Reading-window local light check (glare / shadow / washout).
// Thresholds mirror the backend strict gate (strict_gate.py) so the live
// preview and the captured-frame revalidation enforce identical limits.
const WINDOW_LIGHT_CFG = {
  ROW_START: 0.33, ROW_END: 0.60,   // reading-window band of cassette height
  COL_START: 0.30, COL_END: 0.70,   // central band of cassette width
  LUM_MIN: 45, LUM_MAX: 245,
  GLARE_LUM: 248, GLARE_FRAC_MAX: 0.18,
  SHADOW_LUM: 60, SHADOW_FRAC_MAX: 0.25,
};

function _checkReadingWindowLight(canvas, guide, map) {
  const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);
  const x = camGuide.x + Math.round(camGuide.w * WINDOW_LIGHT_CFG.COL_START);
  const y = camGuide.y + Math.round(camGuide.h * WINDOW_LIGHT_CFG.ROW_START);
  const w = Math.max(1, Math.round(camGuide.w * (WINDOW_LIGHT_CFG.COL_END - WINDOW_LIGHT_CFG.COL_START)));
  const h = Math.max(1, Math.round(camGuide.h * (WINDOW_LIGHT_CFG.ROW_END - WINDOW_LIGHT_CFG.ROW_START)));
  const data = _readCam(canvas, x, y, w, h);
  if (!data) return { ok: false, reason: "Remove glare or shadow from the test strip.", event: "SHADOW_DETECTED" };

  let sum = 0, glare = 0, shadow = 0, n = 0;
  for (let i = 0; i < data.length; i += 32) {
    const lum = (data[i] + data[i+1] + data[i+2]) / 3;
    sum += lum;
    if (lum >= WINDOW_LIGHT_CFG.GLARE_LUM) glare++;
    if (lum <= WINDOW_LIGHT_CFG.SHADOW_LUM) shadow++;
    n++;
  }
  if (n === 0) return { ok: false, reason: "Remove glare or shadow from the test strip.", event: "SHADOW_DETECTED" };
  const mean = sum / n;
  if (mean < WINDOW_LIGHT_CFG.LUM_MIN)
    return { ok: false, reason: "Remove glare or shadow from the test strip.", event: "SHADOW_DETECTED", mean };
  if (mean > WINDOW_LIGHT_CFG.LUM_MAX)
    return { ok: false, reason: "Remove glare or shadow from the test strip.", event: "READING_WINDOW_NOT_VISIBLE", mean };
  if (glare / n > WINDOW_LIGHT_CFG.GLARE_FRAC_MAX)
    return { ok: false, reason: "Remove glare or shadow from the test strip.", event: "GLARE_DETECTED", glareFrac: glare / n };
  if (shadow / n > WINDOW_LIGHT_CFG.SHADOW_FRAC_MAX)
    return { ok: false, reason: "Remove glare or shadow from the test strip.", event: "SHADOW_DETECTED", shadowFrac: shadow / n };
  return { ok: true, mean };
}

function _checkMovement(newCorners, lums) {
  // Content-based motion: a large luminance change in any corner patch means
  // the cassette or camera moved between validated frames.
  if (lastCornerLum && lums) {
    for (const key of ["TL", "TR", "BL", "BR"]) {
      if (lastCornerLum[key] == null || lums[key] == null) continue;
      if (Math.abs(lums[key] - lastCornerLum[key]) > SCAN_CFG.CORNER_LUM_DELTA_RESET) {
        lastCornerLum = lums;
        lastCornerPos = newCorners;
        return { moved: true, lumDelta: Math.abs(lums[key] - lastCornerLum[key] || 0), key };
      }
    }
  }
  lastCornerLum = lums || lastCornerLum;
  lastCornerPos = newCorners;
  return { moved: false };
}

// ─────────────────────────────────────────────────────────
//  MAIN STRICT VALIDATION GATE
//  Called from the patched checkAlignment() every frame.
//  Returns { canCapture, state, reason, checks }
// ─────────────────────────────────────────────────────────

async function strictValidateFrame(canvas, videoEl, testType) {
  if (validationBusy) return { canCapture: false, state: scannerState, reason: "Validation in progress…", event: "STABILIZING" };
  validationBusy = true;

  try {
    const map = _getCoverMap(videoEl);
    if (!map) return _fail("Camera not ready", "CAMERA_INITIALIZING");

    const guide = _getGuideCss(map);

    // 1. Brightness + blur
    const bCheck = _checkBrightness(canvas, guide, map);
    frameChecks.brightness = bCheck.ok;
    frameChecks.blur       = bCheck.ok;
    if (!bCheck.ok) { resetToSearching(); return _fail(bCheck.reason); }

    const guideBrightness = bCheck.brightness;

    // 2. Cassette present
    const pCheck = _checkCassettePresence(canvas, guide, map, guideBrightness);
    frameChecks.cassettePresent = pCheck.ok;
    if (!pCheck.ok) {
      transitionTo(ScanState.ALIGNING);
      return _fail(pCheck.reason,
        pCheck.frac != null && pCheck.frac > SCAN_CFG.MIN_WHITE_FRACTION * 0.5
          ? "EXCESSIVE_BACKGROUND" : "NO_CASSETTE");
    }

    // 3. All 4 edges visible
    const eCheck = _checkEdges(canvas, guide, map, guideBrightness);
    frameChecks.edgesVisible = eCheck.ok;
    if (!eCheck.ok) { transitionTo(ScanState.ALIGNING); return _fail(eCheck.reason, "OUTSIDE_GUIDE"); }

    // 4. All 4 corners inside ROI
    const cCheck = _checkCorners(canvas, guide, map, guideBrightness);
    frameChecks.cornersInROI = cCheck.ok;
    if (!cCheck.ok) { transitionTo(ScanState.ALIGNING); return _fail(cCheck.reason, "INCOMPLETE_CASSETTE"); }

    // 5. Orientation
    const oCheck = _checkOrientation(canvas, guide, map);
    frameChecks.orientationOK = oCheck.ok;
    if (!oCheck.ok) { transitionTo(ScanState.ALIGNING); return _fail(oCheck.reason, "INVALID_ORIENTATION"); }

    // 6. CRT markings
    const crtCheck = _checkCRTMarkings(canvas, guide, map, testType);
    frameChecks.cVisible = crtCheck.C;
    frameChecks.rVisible = crtCheck.R;
    frameChecks.tVisible = crtCheck.T;
    if (!crtCheck.ok) { transitionTo(ScanState.VALIDATING); return _fail(crtCheck.reason, "CRT_NOT_VISIBLE"); }

    // 6b. Reading-window local light (glare / shadow / washout)
    const lightCheck = _checkReadingWindowLight(canvas, guide, map);
    if (!lightCheck.ok) { transitionTo(ScanState.VALIDATING); return _fail(lightCheck.reason, lightCheck.event || "GLARE_DETECTED"); }

    // 7. LH/FSH identification (uses NCC from validator.js if available)
    const idResult = await _checkTestType(canvas, guide, map, testType);
    frameChecks.lhConfirmed = idResult.lhConfirmed;
    frameChecks.fshDetected = idResult.fshDetected;
    if (!idResult.ok) { transitionTo(ScanState.VALIDATING); return _fail(idResult.reason, idResult.event || "UNKNOWN_TEST_TYPE"); }

    // ── All structural checks passed — check movement/stability ──
    const moveCheck = _checkMovement(cCheck.corners, cCheck.lums);
    if (moveCheck.moved) {
      stableFrames  = 0;
      stableStartMs = 0;
      transitionTo(ScanState.VALIDATING);
      return _fail(`Hold still — cassette moved ${moveCheck.dist}px`, "MOTION_BLUR");
    }

    // ── Accumulate stable frames ───────────────────────
    if (scannerState !== ScanState.STABILIZING) {
      transitionTo(ScanState.STABILIZING);
      stableFrames  = 0;
      stableStartMs = performance.now();
    }

    stableFrames++;
    const elapsedMs = performance.now() - stableStartMs;
    const framesOk  = stableFrames >= SCAN_CFG.REQUIRED_STABLE_FRAMES;
    const timeOk    = elapsedMs   >= SCAN_CFG.REQUIRED_STABLE_MS;
    const pct       = Math.min(100, Math.round(Math.min(
      stableFrames / SCAN_CFG.REQUIRED_STABLE_FRAMES,
      elapsedMs    / SCAN_CFG.REQUIRED_STABLE_MS
    ) * 100));

    if (!framesOk || !timeOk) {
      return {
        canCapture: false,
        state: ScanState.STABILIZING,
        reason: `Hold still… validating ${testType} strip (${pct}%)`,
        progress: pct,
        event: "STABILIZING",
      };
    }

    // ── READY TO CAPTURE ──────────────────────────────
    window.__cycleIQLastValidLum = guideBrightness;
    transitionTo(ScanState.CAPTURING);
    return { canCapture: true, state: ScanState.CAPTURING, reason: `${testType} strip validated — capturing`, progress: 100, event: "READY_TO_CAPTURE" };

  } finally {
    validationBusy = false;
  }
}

function _fail(reason, event) {
  return { canCapture: false, state: scannerState, reason, event: event || "NO_CASSETTE" };
}

// ─────────────────────────────────────────────────────────
//  LH/FSH TYPE IDENTIFICATION
//  Wraps the NCC logic in validator.js using the explicit template state.
//
//  STRICT LIVE-GATE POLICY:
//  The live scanning gate enforces the SAME strict rules as the captured-image
//  validator (validateCapturedImage in validator.js). There is no "pass to
//  backend" fallback for unverified cassettes.
//
//  While templates are LOADING:
//    → Capture disabled. Status: "Preparing strip identification. Please wait."
//
//  If templates FAILED:
//    → Capture disabled. Status: "Unable to load strip recognition. Please retry."
//    → UI must show a Retry button that calls retryTemplates().
//
//  If templates are READY but cassette is UNKNOWN or classification is low-confidence:
//    → Capture disabled. Instruct the user to reposition.
//
//  If templates are READY and confirmed wrong type:
//    → Capture disabled. Instruct the user to switch scanners.
//
//  If templates are READY and confirmed correct type:
//    → Proceed to stability accumulation.
//
//  The selected scanner mode is NEVER used as proof of cassette identity.
// ─────────────────────────────────────────────────────────

async function _checkTestType(canvas, guide, map, expectedType) {
  // ── Template state check ─────────────────────────────
  const tState = (typeof getTemplateState === "function")
    ? getTemplateState()
    : "NOT_STARTED";

  if (tState === "NOT_STARTED") {
    // Templates haven't been requested yet — trigger load, block this frame.
    if (typeof initTemplates === "function") initTemplates();
    return {
      ok: false,
      lhConfirmed: null, fshDetected: false,
      reason: "Preparing strip identification. Please wait.",
      event: "TEMPLATES_LOADING",
    };
  }

  if (tState === "LOADING") {
    return {
      ok: false,
      lhConfirmed: null, fshDetected: false,
      reason: "Preparing strip identification. Please wait.",
      event: "TEMPLATES_LOADING",
    };
  }

  if (tState === "FAILED") {
    return {
      ok: false,
      lhConfirmed: null, fshDetected: false,
      reason: "Unable to load strip recognition. Please retry.",
      event: "TEMPLATES_FAILED",
    };
  }

  // tState === "READY" — templates loaded. Run identification.
  if (typeof identifyTestType !== "function") {
    // validator.js loaded but function not found — programming error
    console.error("[StrictVal] identifyTestType not available after READY state");
    return {
      ok: false,
      lhConfirmed: null, fshDetected: false,
      reason: "Strip identification unavailable. Please reload the page.",
      event: "TEMPLATES_FAILED",
    };
  }

  let idResult = null;
  try {
    const camGuide = _cssRegionToCam(map, guide.x, guide.y, guide.w, guide.h);
    idResult = await identifyTestType(canvas, camGuide);
  } catch (e) {
    console.warn("[StrictVal] identifyTestType threw:", e.message);
    // Classification error — reject this frame; do not pass unknown to backend.
    return {
      ok: false,
      lhConfirmed: null, fshDetected: false,
      reason: "Strip identification error. Hold still and try again.",
      event: "UNKNOWN_TEST_TYPE",
    };
  }

  if (!idResult) {
    return {
      ok: false,
      lhConfirmed: null, fshDetected: false,
      reason: "Unknown test strip. Please use a CycleIQ LH or FSH cassette.",
      event: "UNKNOWN_TEST_TYPE",
    };
  }

  // idResult.templateState is set by identifyTestType v3.1
  // If templates became unloaded between the check above and here, treat as failed.
  if (idResult.templateState && idResult.templateState !== "READY") {
    return {
      ok: false,
      lhConfirmed: null, fshDetected: false,
      reason: "Preparing strip identification. Please wait.",
      event: "TEMPLATES_LOADING",
    };
  }

  // ── UNKNOWN or low confidence — strict rejection ──────
  if (idResult.detected === "UNKNOWN" || !idResult.confident) {
    const reason = idResult.detected === "UNKNOWN"
      ? "Unknown test strip. Please use a CycleIQ LH or FSH cassette."
      : "Strip type unclear. Reposition the cassette so the label is clearly visible.";
    return {
      ok: false,
      lhConfirmed: false, fshDetected: false,
      reason,
      event: "UNKNOWN_TEST_TYPE",
    };
  }

  // ── Confirmed wrong type ──────────────────────────────
  if (idResult.detected !== expectedType) {
    const isFsh = idResult.detected === "FSH";
    const msg = isFsh
      ? "FSH test strip detected. You are using the LH scanner. Please switch to the FSH scanner."
      : "LH test strip detected. You are using the FSH scanner. Please switch to the LH scanner.";
    return {
      ok: false,
      lhConfirmed: false,
      fshDetected: isFsh,
      reason: msg,
      event: isFsh ? "WRONG_TEST_TYPE_FSH" : "WRONG_TEST_TYPE_LH",
    };
  }

  // ── Confirmed correct type ────────────────────────────
  return {
    ok: true,
    lhConfirmed: idResult.detected === expectedType && idResult.confident,
    fshDetected: idResult.detected === "FSH" && idResult.confident,
  };
}

// ─────────────────────────────────────────────────────────
//  PATCH — Override the existing checkAlignment in app.js
//  We wait for DOM + app.js to load, then patch the global.
// ─────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", () => {
  // ── Wire up the template-state change callback ────────
  // validator.js calls this whenever template state changes.
  window._onTemplateStateChange = function(state) {
    console.log(`[StrictVal] Template state changed: ${state}`);

    if (state === "READY") {
      // Templates loaded — resume normal validation on the next frame.
      // If the camera is active the existing check loop will pick it up.
      console.log("[StrictVal] Templates READY — validation can proceed");
      return;
    }

    if (state === "FAILED") {
      _setCaptureButtonEnabled(false);
      window.__cycleIQCaptureAllowed = false;
      if (typeof setAligned === "function") {
        setAligned(false, "Unable to load strip recognition. Please retry.");
      }
      if (typeof updateScannerStatus === "function") {
        updateScannerStatus("TEMPLATES_FAILED");
      }
    }
  };

  // Poll until app.js has set up its globals
  const waitForApp = setInterval(() => {
    if (typeof checkAlignment !== "function" || typeof setAligned !== "function") return;
    clearInterval(waitForApp);
    _patchCheckAlignment();
  }, 50);
});

function mgrScanId() {
  return (typeof window !== "undefined" && window.__cycleIQActiveScanId) || null;
}

function _patchCheckAlignment() {
  // Save the original for reference
  const _originalCheckAlignment = checkAlignment;

  // Replace the global with our strict version
  window.checkAlignment = function strictCheckAlignment() {
    if (typeof photoBlob !== "undefined" && photoBlob !== null) {
      setAligned(true, "Photo loaded — tap camera to analyse");
      return;
    }

    const videoEl = document.getElementById("video");
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      setAligned(false, "Waiting for camera…");
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_INITIALIZING");
      return;
    }

    // Draw frame to overlay canvas (matches what app.js does)
    const overlayCanvas = document.getElementById("overlay-canvas");
    if (!overlayCanvas) return;
    if (overlayCanvas.width !== videoEl.videoWidth || overlayCanvas.height !== videoEl.videoHeight) {
      overlayCanvas.width  = videoEl.videoWidth;
      overlayCanvas.height = videoEl.videoHeight;
    }
    overlayCanvas.getContext("2d").drawImage(videoEl, 0, 0);

    const currentTestMode = typeof currentTest !== "undefined" ? currentTest : "LH";

    // Run strict async validation — but checkAlignment is called synchronously.
    // We use a non-blocking pattern: fire the async check and update state when done.
    // If a check is already running, the previous result remains.
    if (!validationBusy) {
      strictValidateFrame(overlayCanvas, videoEl, currentTestMode)
        .then(result => {
          if (typeof analysing !== "undefined" && analysing) return;  // don't update during capture
          if (typeof resultShowing !== "undefined" && resultShowing) return;

          _applyStrictResult(result, currentTestMode);
        })
        .catch(e => {
          console.warn("[StrictVal] Error:", e.message);
          setAligned(false, "Validation error — please try again");
        });
    }
  };

  console.log("[StrictVal] checkAlignment patched with strict LH validation");
}

function _applyStrictResult(result, testMode) {
  if (result.canCapture) {
    // Every mandatory condition passed AND the frame was stable.
    window.__cycleIQCaptureAllowed   = true;
    window.__cycleIQCaptureAllowedAt = performance.now();
    _setCaptureButtonEnabled(true);
    if (typeof updateScannerStatus === "function")
      updateScannerStatus("READY_TO_CAPTURE", { scanId: mgrScanId() });
  if (!captureTriggered) {
      captureTriggered = true;
      setAligned(true, "Perfect Alignment! Ready to capture.");
      // Capture is USER-INITIATED: the enabled capture icon (or the scan
      // sweep started by tapping it) owns the capture action. The gate only
      // arms permission and announces readiness — it never captures by itself.
    }
  } else {
    captureTriggered = false;
    window.__cycleIQCaptureAllowed = false;
    _setCaptureButtonEnabled(false);

    // Map state to UI
    const isAligning    = result.state === ScanState.STABILIZING;
    const progressStr   = result.progress != null ? ` (${result.progress}%)` : "";
    const displayReason = result.reason + (isAligning ? progressStr : "");

    setAligned(false, displayReason);

    // Centralized event-driven instruction (debounced; capture already off).
    if (typeof updateScannerStatus === "function") {
      const details = { message: isAligning ? displayReason : undefined };
      updateScannerStatus(result.event || "NO_CASSETTE", details);
    }

    // Update guide outline colour based on how far along validation is
    const guideEl = document.getElementById("guide-outline");
    if (guideEl) {
      const allStructural = frameChecks.brightness && frameChecks.cassettePresent
                         && frameChecks.cornersInROI && frameChecks.edgesVisible
                         && frameChecks.orientationOK;
      if (allStructural) {
        guideEl.style.borderColor = "#ffc446"; // amber = validating / stabilising
      } else {
        guideEl.style.borderColor = "#e0533d"; // red = mandatory rejection
      }
    }
  }

  // Update diag panel extras
  if (window.diag) {
    window.diag.scanState  = result.state;
    window.diag.stablePct  = result.progress || 0;
    window.diag.checks     = { ...frameChecks };
  }
}

// ─────────────────────────────────────────────────────────
//  CAPTURE BUTTON PROTECTION + STALE-VALIDATION WATCHDOG
// ─────────────────────────────────────────────────────────
function _setCaptureButtonEnabled(enabled) {
  try {
    const btn = (typeof shutterBtn !== "undefined" && shutterBtn)
      ? shutterBtn
      : document.getElementById("btn-capture");
    if (!btn) return;
    btn.disabled = !enabled;                       // interaction-level disable
    btn.setAttribute("aria-disabled", String(!enabled));
    btn.style.pointerEvents = enabled ? "" : "none"; // belt-and-braces
    btn.classList.toggle("capture-disabled", !enabled);
  } catch (e) { /* UI element optional in tests */ }
}

// Auto-disable capture whenever a passing validation goes stale (cassette
// moved, camera interrupted, validation loop stopped).
setInterval(() => {
  if (!window.__cycleIQCaptureAllowed) return;
  if (performance.now() - window.__cycleIQCaptureAllowedAt > CAPTURE_PERMISSION_TTL_MS) {
    window.__cycleIQCaptureAllowed = false;
    _setCaptureButtonEnabled(false);
  }
}, 200);

// ─────────────────────────────────────────────────────────
//  EXPOSE RESET for hideResult / switchTest
// ─────────────────────────────────────────────────────────
window.resetScannerState = function () {
  resetToSearching("reset requested");
  captureTriggered = false;
};

// Hook into existing hideResult if already defined
if (typeof hideResult === "function") {
  const _origHide = hideResult;
  window.hideResult = function () {
    resetScannerState();
    _origHide();
  };
}

// Capture starts DENIED on every page load.
_setCaptureButtonEnabled(false);
