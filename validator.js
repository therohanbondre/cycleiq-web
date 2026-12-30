/**
 * CYCLE IQ — Image Validation Pipeline v1.0
 *
 * validateCapturedImage(canvas, expectedTestType)
 *
 * Runs ALL mandatory checks on a captured canvas frame BEFORE it is sent
 * to the backend. Returns a structured ValidationResult.
 *
 * Validation priority order (matches prompt requirement):
 *  1. Image existence and readability
 *  2. Cassette / strip detection
 *  3. Complete cassette visibility (all 4 edges present)
 *  4. Four-corner detection
 *  5. Correct cassette orientation
 *  6. Correct LH/FSH test identification
 *  7. Image sharpness / blur detection
 *  8. Lighting and exposure validation
 *  9. Background interference detection
 * 10. C/R/T region visibility
 * 11. Final image quality verification
 *
 * HOW CASSETTE DETECTION WORKS:
 * We work entirely in canvas pixel space (no CSS coordinates needed here
 * because the capture canvas is always drawn at video.videoWidth × videoHeight).
 *
 * HOW LH vs FSH IDENTIFICATION WORKS:
 * We load the reference cassette PNG assets (cassette_lh.png, cassette_fsh.png)
 * into offscreen canvases and compare the label region of the captured frame
 * against both references using normalised sum-of-absolute-differences (SAD).
 * This mirrors scanner.py's other_test_printed() which uses cv2.matchTemplate.
 *
 * IMPORTANT: This module has no side-effects and does not call the backend.
 * The caller is responsible for acting on the returned ValidationResult.
 */

// ─────────────────────────────────────────────────────────
//  CONFIGURATION CONSTANTS
// ─────────────────────────────────────────────────────────

const VAL_CFG = {
  // Brightness thresholds (0–255)
  MIN_BRIGHTNESS:   18,
  MAX_BRIGHTNESS:  245,

  // Blur: variance of Laplacian approximation on the guide region
  MIN_BLUR_SCORE:   12,

  // Cassette presence: at least this fraction of the guide area must be
  // "white-ish" (luminance > 100) for a cassette to be considered present.
  MIN_WHITE_FRACTION: 0.22,

  // Background: cassette must occupy at least this fraction of the guide area.
  // Below this = too much background.
  MIN_CASSETTE_COVERAGE: 0.25,

  // Corner detection: each corner region (12% w × 10% h of guide) must have
  // luminance > this fraction of the guide-region average.
  CORNER_MIN_RATIO: 0.30,

  // Orientation: top strip must NOT be significantly brighter than bottom strip.
  // If topAvg > ORIENTATION_RATIO * botAvg the strip may be upside-down.
  ORIENTATION_RATIO: 1.9,

  // Test-type identification: SAD score difference needed to confidently
  // identify LH vs FSH. If |LH_score - FSH_score| < this, type is ambiguous.
  TEST_TYPE_CONFIDENCE_THRESHOLD: 0.08,

  // Wrong-type rejection: if the wrong type scores this much BETTER than the
  // right type we reject. (Lower SAD = better match.)
  WRONG_TYPE_MARGIN: 0.05,
};

// ─────────────────────────────────────────────────────────
//  RESULT STRUCTURE
// ─────────────────────────────────────────────────────────

function makeResult(overrides) {
  return Object.assign({
    accepted:            false,
    detectedTestType:    null,     // "LH" | "FSH" | "UNKNOWN"
    expectedTestType:    null,
    cassetteDetected:    false,
    allCornersVisible:   false,
    cassetteComplete:    false,
    orientationValid:    false,
    blurStatus:          "UNKNOWN",   // "GOOD" | "POOR" | "UNKNOWN"
    brightnessStatus:    "UNKNOWN",   // "GOOD" | "DARK" | "BRIGHT" | "UNKNOWN"
    backgroundStatus:    "UNKNOWN",   // "GOOD" | "EXCESSIVE" | "UNKNOWN"
    crtRegionsVisible:   false,
    rejectionReason:     null,
    rejectionCode:       null,
    confidenceScore:     0,
  }, overrides);
}

// ─────────────────────────────────────────────────────────
//  REFERENCE TEMPLATE CACHE
//  Loaded once from assets on first call.
// ─────────────────────────────────────────────────────────

const _templateCache = {};

async function loadTemplate(name) {
  if (_templateCache[name]) return _templateCache[name];
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";

    // 10-second timeout — if assets aren't cached, don't block validation forever
    const timeout = setTimeout(() => {
      console.warn(`[Validator] Template load timed out: ${name}`);
      resolve(null);
    }, 10000);

    img.onload = () => {
      clearTimeout(timeout);
      const c = document.createElement("canvas");
      c.width  = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      _templateCache[name] = c;
      resolve(c);
    };
    img.onerror = () => {
      clearTimeout(timeout);
      console.warn(`[Validator] Could not load template: ${name}`);
      resolve(null);
    };
    img.src = `assets/${name}`;
  });
}

// ─────────────────────────────────────────────────────────
//  PIXEL UTILITIES
// ─────────────────────────────────────────────────────────

/** Average luminance of a region from a canvas */
function regionLum(canvas, x, y, w, h) {
  if (w < 1 || h < 1) return 128;
  x = Math.max(0, Math.min(canvas.width  - 1, Math.round(x)));
  y = Math.max(0, Math.min(canvas.height - 1, Math.round(y)));
  w = Math.max(1, Math.min(canvas.width  - x, Math.round(w)));
  h = Math.max(1, Math.min(canvas.height - y, Math.round(h)));
  try {
    const d = canvas.getContext("2d").getImageData(x, y, w, h).data;
    let s = 0, n = 0;
    for (let i = 0; i < d.length; i += 16) { s += (d[i]+d[i+1]+d[i+2])/3; n++; }
    return n > 0 ? s / n : 128;
  } catch (e) { return 128; }
}

/** Luminance variance (blur estimate) of a region */
function regionVar(canvas, x, y, w, h, mean) {
  if (w < 1 || h < 1) return 999;
  x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
  w = Math.max(1, Math.min(canvas.width  - x, Math.round(w)));
  h = Math.max(1, Math.min(canvas.height - y, Math.round(h)));
  try {
    const d = canvas.getContext("2d").getImageData(x, y, w, h).data;
    let s = 0, n = 0;
    for (let i = 0; i < d.length; i += 16) {
      const lum = (d[i]+d[i+1]+d[i+2])/3;
      s += (lum - mean) * (lum - mean);
      n++;
    }
    return n > 0 ? s / n : 999;
  } catch (e) { return 999; }
}

/**
 * Approximate Laplacian variance on a region — better blur metric than
 * simple luminance variance because it measures edge sharpness specifically.
 */
function laplacianVar(canvas, x, y, w, h) {
  if (w < 4 || h < 4) return 999;
  x = Math.max(1, Math.round(x)); y = Math.max(1, Math.round(y));
  w = Math.max(4, Math.min(canvas.width  - x - 1, Math.round(w)));
  h = Math.max(4, Math.min(canvas.height - y - 1, Math.round(h)));
  try {
    const ctx2 = canvas.getContext("2d");
    const full = ctx2.getImageData(x - 1, y - 1, w + 2, h + 2).data;
    const W2 = w + 2;
    const lum = (row, col) => {
      const idx = (row * W2 + col) * 4;
      return (full[idx] + full[idx+1] + full[idx+2]) / 3;
    };
    let sum = 0, sumSq = 0, n = 0;
    const step = 3;
    for (let r = 1; r <= h; r += step) {
      for (let c = 1; c <= w; c += step) {
        const lap = Math.abs(
          4 * lum(r, c) - lum(r-1, c) - lum(r+1, c) - lum(r, c-1) - lum(r, c+1)
        );
        sum   += lap;
        sumSq += lap * lap;
        n++;
      }
    }
    if (n === 0) return 999;
    const mean = sum / n;
    return sumSq / n - mean * mean;   // variance of Laplacian
  } catch (e) { return 999; }
}

/** Fraction of pixels in a region brighter than threshold */
function brightFraction(canvas, x, y, w, h, threshold) {
  if (w < 1 || h < 1) return 0;
  x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
  w = Math.max(1, Math.min(canvas.width  - x, Math.round(w)));
  h = Math.max(1, Math.min(canvas.height - y, Math.round(h)));
  try {
    const d = canvas.getContext("2d").getImageData(x, y, w, h).data;
    let bright = 0, n = 0;
    for (let i = 0; i < d.length; i += 16) {
      if ((d[i]+d[i+1]+d[i+2])/3 > threshold) bright++;
      n++;
    }
    return n > 0 ? bright / n : 0;
  } catch (e) { return 0; }
}

// ─────────────────────────────────────────────────────────
//  GUIDE REGION HELPER
//
//  Returns the guide rectangle in CANVAS (camera) pixel coordinates.
//  The canvas is always drawn at video.videoWidth × videoHeight.
//  The guide CSS overlay is 42% wide × 80% tall, centred in scan-area.
//  We replicate that geometry in camera pixels using the cover transform.
// ─────────────────────────────────────────────────────────

function getGuideInCanvas(canvas) {
  const area  = document.getElementById("scan-area");
  const dispW = area ? area.offsetWidth  : canvas.width;
  const dispH = area ? area.offsetHeight : canvas.height;
  const camW  = canvas.width;
  const camH  = canvas.height;

  // object-fit:cover scale factor
  const scale   = Math.max(dispW / camW, dispH / camH);
  const offsetX = (camW - dispW / scale) / 2;
  const offsetY = (camH - dispH / scale) / 2;

  // Guide in CSS coords (42% × 80%, centred)
  const gCssX = dispW * 0.29;
  const gCssY = dispH * 0.10;
  const gCssW = dispW * 0.42;
  const gCssH = dispH * 0.80;

  // Convert to camera pixels
  const toX = (px) => Math.max(0, Math.min(camW - 1, Math.round(offsetX + px / scale)));
  const toY = (py) => Math.max(0, Math.min(camH - 1, Math.round(offsetY + py / scale)));

  const gx = toX(gCssX);
  const gy = toY(gCssY);
  const gx2 = toX(gCssX + gCssW);
  const gy2 = toY(gCssY + gCssH);

  return {
    x: gx, y: gy,
    w: Math.max(1, gx2 - gx),
    h: Math.max(1, gy2 - gy),
  };
}

// ─────────────────────────────────────────────────────────
//  TEST-TYPE IDENTIFICATION  v3.0  — ROOT CAUSE FIX
//
//  ROOT CAUSE OF FALSE FSH DETECTION:
//  The previous SAD approach compared patches from the live camera frame
//  (which includes background and is at camera scale) against reference
//  images (which are cropped cassette-only at 284×854). These are
//  fundamentally different coordinate spaces — small lighting or scale
//  differences flipped the classification arbitrarily.
//
//  CORRECT APPROACH:
//  The only reliable visual difference between LH and FSH cassettes is
//  the printed label on the right side:
//    LH:  "LH Test"  = 7 characters including space
//    FSH: "FSH Test" = 8 characters including space
//  BUT more importantly: the first word "FSH" has 3 chars vs "LH" 2 chars.
//  This means the FSH label occupies MORE VERTICAL PIXELS in the right column.
//
//  We measure this by sampling MULTIPLE HORIZONTAL SLICES across the
//  right-side label column and counting dark pixels (ink) in each slice.
//  FSH produces a longer run of ink-containing rows than LH.
//
//  We also compare the raw pixel column against BOTH reference images
//  using NCC (normalised cross-correlation) rather than SAD — NCC is
//  invariant to brightness offset and contrast scaling.
//
//  CONSERVATIVE POLICY:
//  If neither method produces a confident answer, we return PASS
//  (let backend decide) rather than rejecting. The backend ml-service
//  cassette_extractor.py does proper strip validation server-side.
//  We only hard-reject when we are VERY confident the wrong strip is used.
// ─────────────────────────────────────────────────────────

// Label column in normalised cassette coordinates (measured from actual 284×854 images)
// Right side: x 76%–96%, y 33%–68%
const LABEL_COL = { xStart: 0.76, xEnd: 0.96, yStart: 0.33, yEnd: 0.68 };

// NCC patch size
const NCC_W = 48, NCC_H = 108;

/** Extract right-side label region from canvas into an NCC_W×NCC_H patch */
function extractLabelPatch(canvas, guide) {
  const lx = guide.x + Math.round(guide.w * LABEL_COL.xStart);
  const ly = guide.y + Math.round(guide.h * LABEL_COL.yStart);
  const lw = Math.max(1, Math.round(guide.w * (LABEL_COL.xEnd - LABEL_COL.xStart)));
  const lh = Math.max(1, Math.round(guide.h * (LABEL_COL.yEnd - LABEL_COL.yStart)));

  const patch = document.createElement("canvas");
  patch.width  = NCC_W;
  patch.height = NCC_H;
  patch.getContext("2d").drawImage(canvas, lx, ly, lw, lh, 0, 0, NCC_W, NCC_H);
  return { patch, lx, ly, lw, lh };
}

/** Convert canvas to grayscale Float32Array */
function canvasToGray(canvas) {
  const d = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
  const g = new Float32Array(canvas.width * canvas.height);
  for (let i = 0; i < g.length; i++) g[i] = (d[i*4] + d[i*4+1] + d[i*4+2]) / 3;
  return g;
}

/**
 * Normalised Cross-Correlation between two equal-length Float32Arrays.
 * Returns value in [-1, 1]. Higher = better match.
 * NCC is invariant to brightness offset and linear contrast scaling.
 */
function computeNCC(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sumA = 0, sumB = 0;
  for (let i = 0; i < a.length; i++) { sumA += a[i]; sumB += b[i]; }
  const meanA = sumA / a.length, meanB = sumB / b.length;
  let num = 0, varA = 0, varB = 0;
  for (let i = 0; i < a.length; i++) {
    const da = a[i] - meanA, db = b[i] - meanB;
    num  += da * db;
    varA += da * da;
    varB += db * db;
  }
  const denom = Math.sqrt(varA * varB);
  return denom < 1e-6 ? 0 : num / denom;
}

/**
 * Measure ink density: fraction of pixels darker than threshold.
 * FSH label ("FSH Test") has ~25% more ink than LH label ("LH Test").
 */
function inkDensity(gray, threshold) {
  const t = threshold || 160;
  let dark = 0;
  for (let i = 0; i < gray.length; i++) { if (gray[i] < t) dark++; }
  return dark / gray.length;
}

/**
 * Measure the vertical EXTENT of ink in the label column.
 * Scan row by row; count rows that contain at least minDarkPixels dark pixels.
 * FSH label fills more rows than LH label.
 */
function inkRowExtent(gray, width, height, minDarkPixels, threshold) {
  const t  = threshold      || 160;
  const md = minDarkPixels  || 3;
  let filledRows = 0;
  for (let r = 0; r < height; r++) {
    let dark = 0;
    for (let c = 0; c < width; c++) {
      if (gray[r * width + c] < t) dark++;
    }
    if (dark >= md) filledRows++;
  }
  return filledRows / height;   // normalised 0–1
}

/**
 * identifyTestType v3.0
 *
 * Returns:
 *   { detected, confident, nccLH, nccFSH, densityLive,
 *     extentLive, extentLH, extentFSH, patchX, patchY, patchW, patchH }
 *
 * CONSERVATIVE: only sets confident=true when BOTH NCC and density/extent
 * agree AND the margin is large enough. Otherwise returns UNKNOWN+confident=false
 * which causes the validator to PASS to backend rather than hard-reject.
 */
async function identifyTestType(canvas, guide) {
  // ── Load reference templates ─────────────────────────
  const lhRef  = await loadTemplate("cassette_lh.png");
  const fshRef = await loadTemplate("cassette_fsh.png");

  // ── Build reference patches using the FULL reference image as guide ──
  // Reference images ARE the cassette (no background), so guide = whole image.
  const lhGuide  = lhRef  ? { x:0, y:0, w:lhRef.width,  h:lhRef.height  } : null;
  const fshGuide = fshRef ? { x:0, y:0, w:fshRef.width, h:fshRef.height } : null;

  let lhGray = null, fshGray = null;
  let lhExtent = 0, fshExtent = 0, lhDensity = 0, fshDensity = 0;

  if (lhRef && lhGuide) {
    const { patch } = extractLabelPatch(lhRef, lhGuide);
    lhGray    = canvasToGray(patch);
    lhExtent  = inkRowExtent(lhGray, NCC_W, NCC_H);
    lhDensity = inkDensity(lhGray);
  }
  if (fshRef && fshGuide) {
    const { patch } = extractLabelPatch(fshRef, fshGuide);
    fshGray    = canvasToGray(patch);
    fshExtent  = inkRowExtent(fshGray, NCC_W, NCC_H);
    fshDensity = inkDensity(fshGray);
  }

  // ── Extract live frame label patch ───────────────────
  const { patch: livePatch, lx, ly, lw, lh } = extractLabelPatch(canvas, guide);
  const liveGray   = canvasToGray(livePatch);
  const liveExtent  = inkRowExtent(liveGray, NCC_W, NCC_H);
  const liveDensity = inkDensity(liveGray);

  console.log(`[TestID] Label ROI: x=${lx} y=${ly} w=${lw} h=${lh}`);
  console.log(`[TestID] Live — density:${liveDensity.toFixed(3)} extent:${liveExtent.toFixed(3)}`);
  console.log(`[TestID] LH ref — density:${lhDensity.toFixed(3)} extent:${lhExtent.toFixed(3)}`);
  console.log(`[TestID] FSH ref — density:${fshDensity.toFixed(3)} extent:${fshExtent.toFixed(3)}`);

  // ── Method 1: NCC against both references ────────────
  const nccLH  = lhGray  ? computeNCC(liveGray, lhGray)  : 0;
  const nccFSH = fshGray ? computeNCC(liveGray, fshGray) : 0;
  const nccDiff = nccLH - nccFSH;   // positive = LH wins (higher NCC)

  console.log(`[TestID] NCC — LH:${nccLH.toFixed(4)} FSH:${nccFSH.toFixed(4)} diff:${nccDiff.toFixed(4)}`);

  // ── Method 2: Distance to reference ink extent ───────
  const extDistLH  = Math.abs(liveExtent  - lhExtent);
  const extDistFSH = Math.abs(liveExtent  - fshExtent);
  const densDistLH  = Math.abs(liveDensity - lhDensity);
  const densDistFSH = Math.abs(liveDensity - fshDensity);

  // ── Vote tally ────────────────────────────────────────
  // NCC vote (primary, weight 2)
  let lhVotes = 0, fshVotes = 0;
  if (Math.abs(nccDiff) >= 0.02) {
    if (nccLH > nccFSH) lhVotes  += 2;
    else                fshVotes += 2;
  }

  // Extent vote (secondary, weight 1)
  if (Math.abs(extDistLH - extDistFSH) >= 0.01) {
    if (extDistLH < extDistFSH) lhVotes  += 1;
    else                        fshVotes += 1;
  }

  // Density vote (secondary, weight 1)
  if (Math.abs(densDistLH - densDistFSH) >= 0.005) {
    if (densDistLH < densDistFSH) lhVotes  += 1;
    else                          fshVotes += 1;
  }

  console.log(`[TestID] Votes — LH:${lhVotes} FSH:${fshVotes}`);

  // ── Determine confidence ──────────────────────────────
  // We require a clear winning margin AND meaningful NCC difference.
  // If confidence is low, we return UNKNOWN — the validator will PASS
  // to backend rather than hard-reject.
  let detected  = "UNKNOWN";
  let confident = false;

  if (lhVotes > fshVotes) {
    detected  = "LH";
    // Confident only if NCC margin is clear AND votes are unambiguous
    confident = Math.abs(nccDiff) >= 0.04 && lhVotes > fshVotes + 1;
  } else if (fshVotes > lhVotes) {
    detected  = "FSH";
    confident = Math.abs(nccDiff) >= 0.04 && fshVotes > lhVotes + 1;
  }

  // ── If no templates loaded, cannot identify ───────────
  if (!lhRef && !fshRef) {
    return {
      detected: "UNKNOWN", confident: false,
      nccLH: 0, nccFSH: 0,
      patchX: lx, patchY: ly, patchW: lw, patchH: lh,
    };
  }

  console.log(`[TestID] → ${detected} confident=${confident}`);

  return {
    detected, confident,
    nccLH, nccFSH,
    densityLive: liveDensity, densityLH: lhDensity, densityFSH: fshDensity,
    extentLive:  liveExtent,  extentLH:  lhExtent,  extentFSH:  fshExtent,
    lhVotes, fshVotes,
    patchX: lx, patchY: ly, patchW: lw, patchH: lh,
  };
}

// ─────────────────────────────────────────────────────────
//  MAIN VALIDATION FUNCTION
// ─────────────────────────────────────────────────────────

/**
 * Validate a captured image canvas before sending to backend.
 *
 * @param {HTMLCanvasElement} canvas  - Full-resolution camera frame
 * @param {string} expectedTestType  - "LH" or "FSH"
 * @returns {Promise<ValidationResult>}
 */
async function validateCapturedImage(canvas, expectedTestType) {
  console.log(`[Validator] Starting validation — expected: ${expectedTestType}`);

  // ── PRIORITY 1: Image existence ─────────────────────
  if (!canvas || canvas.width < 10 || canvas.height < 10) {
    return makeResult({
      rejectionCode:   "EMPTY_IMAGE",
      rejectionReason: "No image captured. Please try again.",
    });
  }

  let imageData;
  try {
    imageData = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    if (!imageData || imageData.data.length === 0) throw new Error("empty");
  } catch (e) {
    return makeResult({
      rejectionCode:   "IMAGE_UNREADABLE",
      rejectionReason: "Could not read image data. Please try again.",
    });
  }

  // Check image is not all black (empty canvas)
  const fullLum = (() => {
    const d = imageData.data; let s = 0, n = 0;
    for (let i = 0; i < d.length; i += 64) { s += (d[i]+d[i+1]+d[i+2])/3; n++; }
    return n > 0 ? s/n : 0;
  })();

  if (fullLum < 3) {
    return makeResult({
      rejectionCode:   "EMPTY_IMAGE",
      rejectionReason: "Captured image is blank. Please try again.",
    });
  }

  // ── Compute guide region ─────────────────────────────
  const guide = getGuideInCanvas(canvas);
  console.log(`[Validator] Guide in canvas: x=${guide.x} y=${guide.y} w=${guide.w} h=${guide.h}`);

  // ── PRIORITY 2: Cassette detection ──────────────────
  // Check that the guide region contains a bright (white plastic) object.
  const guideLum   = regionLum(canvas, guide.x, guide.y, guide.w, guide.h);
  const whiteFrac  = brightFraction(canvas, guide.x, guide.y, guide.w, guide.h, 100);

  console.log(`[Validator] Guide lum=${guideLum.toFixed(0)} whiteFrac=${whiteFrac.toFixed(2)}`);

  if (whiteFrac < VAL_CFG.MIN_WHITE_FRACTION) {
    return makeResult({
      rejectionCode:    "NO_CASSETTE",
      rejectionReason:  "No test strip detected. Place the entire cassette inside the scanner outline.",
      brightnessStatus: guideLum < 50 ? "DARK" : "GOOD",
    });
  }

  // ── PRIORITY 8: Lighting check (before geometry) ────
  // We check brightness early because geometry checks are meaningless in extreme lighting.
  const brightnessStatus = guideLum < VAL_CFG.MIN_BRIGHTNESS ? "DARK"
    : guideLum > VAL_CFG.MAX_BRIGHTNESS ? "BRIGHT" : "GOOD";

  if (brightnessStatus === "DARK") {
    return makeResult({
      cassetteDetected: true,
      brightnessStatus,
      rejectionCode:    "TOO_DARK",
      rejectionReason:  "Image too dark. Improve the lighting and capture again.",
    });
  }
  if (brightnessStatus === "BRIGHT") {
    return makeResult({
      cassetteDetected: true,
      brightnessStatus,
      rejectionCode:    "TOO_BRIGHT",
      rejectionReason:  "Image too bright. Reduce direct lighting and capture again.",
    });
  }

  // ── PRIORITY 3: Complete cassette visibility ─────────
  // Check all 4 edges: each edge strip must have enough brightness.
  const edgeW = Math.round(guide.w * 0.08);
  const edgeH = Math.round(guide.h * 0.08);
  const edgeThresh = guideLum * 0.32;

  const topEdge    = regionLum(canvas, guide.x,                  guide.y,                        guide.w,  edgeH);
  const botEdge    = regionLum(canvas, guide.x,                  guide.y + guide.h - edgeH,      guide.w,  edgeH);
  const leftEdge   = regionLum(canvas, guide.x,                  guide.y,                        edgeW,    guide.h);
  const rightEdge  = regionLum(canvas, guide.x + guide.w - edgeW, guide.y,                       edgeW,    guide.h);

  console.log(`[Validator] Edges: top=${topEdge.toFixed(0)} bot=${botEdge.toFixed(0)} left=${leftEdge.toFixed(0)} right=${rightEdge.toFixed(0)} thresh=${edgeThresh.toFixed(0)}`);

  if (topEdge < edgeThresh) {
    return makeResult({
      cassetteDetected: true,
      brightnessStatus,
      rejectionCode:    "EDGE_MISSING_TOP",
      rejectionReason:  "Top edge is missing. Adjust the cassette downward.",
    });
  }
  if (botEdge < edgeThresh) {
    return makeResult({
      cassetteDetected: true,
      brightnessStatus,
      rejectionCode:    "EDGE_MISSING_BOTTOM",
      rejectionReason:  "Bottom edge is missing. Adjust the cassette upward.",
    });
  }
  if (leftEdge < edgeThresh) {
    return makeResult({
      cassetteDetected: true,
      brightnessStatus,
      rejectionCode:    "EDGE_MISSING_LEFT",
      rejectionReason:  "Left edge is missing. Move the cassette to the right.",
    });
  }
  if (rightEdge < edgeThresh) {
    return makeResult({
      cassetteDetected: true,
      brightnessStatus,
      rejectionCode:    "EDGE_MISSING_RIGHT",
      rejectionReason:  "Right edge is missing. Move the cassette to the left.",
    });
  }

  // ── PRIORITY 4: Four-corner detection ───────────────
  const cW = Math.round(guide.w * 0.14);
  const cH = Math.round(guide.h * 0.10);
  const PAD = Math.round(guide.w * 0.01);
  const minCorner = Math.max(25, guideLum * VAL_CFG.CORNER_MIN_RATIO);

  const TL = regionLum(canvas, guide.x + PAD,                     guide.y + PAD,                     cW, cH);
  const TR = regionLum(canvas, guide.x + guide.w - cW - PAD,      guide.y + PAD,                     cW, cH);
  const BL = regionLum(canvas, guide.x + PAD,                     guide.y + guide.h - cH - PAD,      cW, cH);
  const BR = regionLum(canvas, guide.x + guide.w - cW - PAD,      guide.y + guide.h - cH - PAD,      cW, cH);

  console.log(`[Validator] Corners TL=${TL.toFixed(0)} TR=${TR.toFixed(0)} BL=${BL.toFixed(0)} BR=${BR.toFixed(0)} min=${minCorner.toFixed(0)}`);

  if (TL < minCorner) {
    return makeResult({ cassetteDetected: true, brightnessStatus,
      rejectionCode: "CORNER_MISSING_TL",
      rejectionReason: "Complete strip not visible. Top-left corner is outside the scanner outline.",
    });
  }
  if (TR < minCorner) {
    return makeResult({ cassetteDetected: true, brightnessStatus,
      rejectionCode: "CORNER_MISSING_TR",
      rejectionReason: "Complete strip not visible. Top-right corner is outside the scanner outline.",
    });
  }
  if (BL < minCorner) {
    return makeResult({ cassetteDetected: true, brightnessStatus,
      rejectionCode: "CORNER_MISSING_BL",
      rejectionReason: "Complete strip not visible. Bottom-left corner is outside the scanner outline.",
    });
  }
  if (BR < minCorner) {
    return makeResult({ cassetteDetected: true, brightnessStatus,
      rejectionCode: "CORNER_MISSING_BR",
      rejectionReason: "Complete strip not visible. Bottom-right corner is outside the scanner outline.",
    });
  }

  // ── PRIORITY 5: Orientation check ───────────────────
  // The cassette has printed bars and control line in the top half,
  // and the sample well (S) in the bottom half.
  // Top should NOT be significantly brighter than bottom (inverted cassette).
  // Also check the cassette is in portrait orientation (taller than wide).
  const topHalf = regionLum(canvas, guide.x, guide.y,                        guide.w, guide.h * 0.40);
  const botHalf = regionLum(canvas, guide.x, guide.y + guide.h * 0.60,       guide.w, guide.h * 0.40);

  console.log(`[Validator] Orientation halves: top=${topHalf.toFixed(0)} bot=${botHalf.toFixed(0)}`);

  // Upside down: ink is at top in a correctly oriented cassette.
  // If bottom is MUCH brighter than top → sample well area is at top → inverted.
  if (botHalf > topHalf * VAL_CFG.ORIENTATION_RATIO && topHalf > 0 && botHalf > 60) {
    return makeResult({ cassetteDetected: true, brightnessStatus, allCornersVisible: true,
      rejectionCode:   "WRONG_ORIENTATION",
      rejectionReason: "Incorrect strip orientation. Rotate the cassette — the S well should be at the bottom.",
    });
  }

  // Check guide aspect ratio vs cassette aspect ratio.
  // Cassette is ~3.4–3.6× taller than wide. If the detected cassette region
  // is wider than tall, it's sideways.
  if (guide.w > guide.h * 0.6) {
    return makeResult({ cassetteDetected: true, brightnessStatus, allCornersVisible: true,
      rejectionCode:   "SIDEWAYS_CASSETTE",
      rejectionReason: "Incorrect strip orientation. Rotate the cassette — it should be upright (portrait).",
    });
  }

  // ── PRIORITY 6: LH / FSH test type identification ───
  const typeResult = await identifyTestType(canvas, guide);
  console.log(`[Validator] Detected type: ${typeResult.detected} (confident: ${typeResult.confident}) NCC: LH=${typeResult.nccLH?.toFixed(3)} FSH=${typeResult.nccFSH?.toFixed(3)}`);

  if (!typeResult.confident || typeResult.detected === "UNKNOWN") {
    // Conservative: reject UNKNOWN or low-confidence at capture time.
    // The live frame gate (scanner-state.js) already blocks UNKNOWN cassettes
    // before the user can tap capture; this check is the second layer for
    // gallery uploads and any path that bypasses the live gate.
    console.log(`[Validator] Type uncertain (detected=${typeResult.detected}, confident=${typeResult.confident}) — rejecting capture`);
    return makeResult({
      cassetteDetected: true, brightnessStatus, allCornersVisible: true,
      cassetteComplete: true, orientationValid: true,
      detectedTestType:  typeResult.detected || "UNKNOWN",
      expectedTestType,
      rejectionCode:     "UNKNOWN_TEST_TYPE",
      rejectionReason:   "Unknown test strip. Please use a CycleIQ LH or FSH cassette.",
    });
  } else if (typeResult.detected !== expectedTestType) {
    // Confident wrong-type detection
    // Extra guard: only reject if margin is very clear (nccDiff > 0.06)
    const nccMargin = Math.abs((typeResult.nccLH || 0) - (typeResult.nccFSH || 0));
    if ((nccMargin >= 0.06 && typeResult.lhVotes >= 2 && typeResult.fshVotes <= 1)
        || (nccMargin >= 0.06 && typeResult.fshVotes >= 2 && typeResult.lhVotes <= 1)) {
      const wrongMsg = typeResult.detected === "FSH"
        ? "FSH test detected. Please open the FSH scanner."
        : "LH test detected. Please open the LH scanner.";

      return makeResult({
        cassetteDetected: true, brightnessStatus, allCornersVisible: true,
        cassetteComplete: true, orientationValid: true,
        detectedTestType:  typeResult.detected,
        expectedTestType,
        rejectionCode:     "WRONG_TEST_TYPE",
        rejectionReason:   wrongMsg,
      });
    } else {
      console.log(`[Validator] Wrong type suspected but margin too small (${nccMargin.toFixed(3)}) — passing to backend`);
    }
  }

  // ── PRIORITY 7: Blur / sharpness ────────────────────
  // Use Laplacian variance on the READING REGION (centre of cassette, 25–70% height)
  // This matches scanner.py which checks sharpness before analysis.
  const readX = guide.x + Math.round(guide.w * 0.20);
  const readY = guide.y + Math.round(guide.h * 0.25);
  const readW = Math.round(guide.w * 0.60);
  const readH = Math.round(guide.h * 0.45);

  const lapScore = laplacianVar(canvas, readX, readY, readW, readH);
  const lumScore = regionVar(canvas, readX, readY, readW, readH, guideLum);
  // Use max of both — if either metric says it's sharp, it probably is
  const blurScore = Math.max(lapScore, lumScore);

  console.log(`[Validator] Blur: Laplacian=${lapScore.toFixed(1)} lumVar=${lumScore.toFixed(1)}`);

  const blurStatus = blurScore >= VAL_CFG.MIN_BLUR_SCORE ? "GOOD" : "POOR";

  if (blurStatus === "POOR") {
    return makeResult({
      cassetteDetected: true, brightnessStatus, allCornersVisible: true,
      cassetteComplete: true, orientationValid: true,
      blurStatus,
      detectedTestType: typeResult.detected,
      expectedTestType,
      rejectionCode:    "TOO_BLURRY",
      rejectionReason:  "Image too blurry. Hold your phone steady and capture again.",
    });
  }

  // ── PRIORITY 9: Background check ────────────────────
  // The cassette must occupy a meaningful fraction of the guide area.
  // We measure the fraction of "white-ish" pixels in the guide region.
  const backgroundStatus = whiteFrac >= VAL_CFG.MIN_CASSETTE_COVERAGE ? "GOOD" : "EXCESSIVE";

  if (backgroundStatus === "EXCESSIVE") {
    return makeResult({
      cassetteDetected: true, brightnessStatus, blurStatus, allCornersVisible: true,
      cassetteComplete: true, orientationValid: true,
      backgroundStatus,
      detectedTestType: typeResult.detected,
      expectedTestType,
      rejectionCode:    "EXCESSIVE_BACKGROUND",
      rejectionReason:  "Too much background detected. Move the cassette closer and position it inside the scanning outline.",
    });
  }

  // ── PRIORITY 10: C/R/T region visibility ────────────
  // The CRT reading region is in the upper-centre of the cassette.
  // We check that this region has variation (lines present) and is not
  // blocked/dark/over-exposed.
  // LH:  C@39%, R@45.5%, T@52% of guide height
  // FSH: C@38.8%, R@45.5%, T@51.7% of guide height
  const linePos = expectedTestType === "FSH"
    ? { C: 0.388, R: 0.455, T: 0.517 }
    : { C: 0.390, R: 0.455, T: 0.520 };

  const lineColStart = guide.x + Math.round(guide.w * 0.28);
  const lineColW     = Math.round(guide.w * 0.44);
  const lineRowH     = Math.max(2, Math.round(guide.h * 0.025));

  const missingLines   = [];
  const unreadableLines = [];

  for (const [label, frac] of Object.entries(linePos)) {
    const rowY  = guide.y + Math.round(frac * guide.h);
    const paperAbove = regionLum(canvas, lineColStart, rowY - lineRowH * 2, lineColW, lineRowH);
    const lineRegion = regionLum(canvas, lineColStart, rowY - lineRowH / 2, lineColW, lineRowH);
    const paperBelow = regionLum(canvas, lineColStart, rowY + lineRowH,     lineColW, lineRowH);
    const paper    = (paperAbove + paperBelow) / 2;
    const contrast = paper - lineRegion;   // positive = line is darker than paper

    console.log(`[Validator] Line ${label}: paper=${paper.toFixed(0)} line=${lineRegion.toFixed(0)} contrast=${contrast.toFixed(1)}`);

    if (paper < 40 || paper > 252) {
      unreadableLines.push(label);
    } else if (contrast < 2 && paper > 80) {
      // No visible dark band — line might be missing or test not yet done
      missingLines.push(label);
    }
  }

  const crtRegionsVisible = unreadableLines.length === 0;

  if (unreadableLines.length > 0) {
    return makeResult({
      cassetteDetected: true, brightnessStatus, blurStatus, backgroundStatus,
      allCornersVisible: true, cassetteComplete: true, orientationValid: true,
      detectedTestType: typeResult.detected, expectedTestType,
      crtRegionsVisible: false,
      rejectionCode:    "CRT_UNREADABLE",
      rejectionReason:  `C/R/T reading region is unreadable (${unreadableLines.join(",")}). Retake the photo in better lighting.`,
    });
  }

  // Note: missing lines (low contrast) are NOT rejected here — a valid negative
  // test has a faint T line. The backend algorithm handles line interpretation.
  // We only reject if the region itself is unreadable (too dark/bright).

  // ── PRIORITY 11: Final acceptance ───────────────────
  const nccBest = Math.max(typeResult.nccLH || 0, typeResult.nccFSH || 0);
  const confidence = Math.round(Math.max(0, Math.min(100, nccBest * 100)));

  console.log(`[Validator] ✅ ACCEPTED — type=${typeResult.detected || expectedTestType} confidence=${confidence}%`);

  return makeResult({
    accepted:          true,
    detectedTestType:  typeResult.detected || expectedTestType,
    expectedTestType,
    cassetteDetected:  true,
    allCornersVisible: true,
    cassetteComplete:  true,
    orientationValid:  true,
    blurStatus:        "GOOD",
    brightnessStatus:  "GOOD",
    backgroundStatus:  "GOOD",
    crtRegionsVisible: true,
    rejectionReason:   null,
    confidenceScore:   confidence,
  });
}

// Export for use in app.js
window.validateCapturedImage = validateCapturedImage;
window.VAL_CFG = VAL_CFG;
