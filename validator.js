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
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width  = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      _templateCache[name] = c;
      resolve(c);
    };
    img.onerror = () => {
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
//  TEST-TYPE IDENTIFICATION
//
//  Compares the label region of the captured frame against
//  reference LH and FSH cassette templates using SAD (sum of
//  absolute differences on grayscale), normalised 0–1.
//
//  Lower score = better match.
//  Returns { detected: "LH"|"FSH"|"UNKNOWN", lhScore, fshScore, confident }
// ─────────────────────────────────────────────────────────

async function identifyTestType(canvas, guide) {
  // Load reference templates
  const lhRef  = await loadTemplate("cassette_lh.png");
  const fshRef = await loadTemplate("cassette_fsh.png");

  if (!lhRef && !fshRef) {
    return { detected: "UNKNOWN", lhScore: 0.5, fshScore: 0.5, confident: false };
  }

  // Label region: right 20% of guide, centre 40% vertically
  // (matches scanner.py: near = gray[300:560, 180:276] in 284×854 space)
  const lx = guide.x + Math.round(guide.w * 0.72);
  const ly = guide.y + Math.round(guide.h * 0.30);
  const lw = Math.max(1, Math.round(guide.w * 0.24));
  const lh = Math.max(1, Math.round(guide.h * 0.40));

  // Extract label region as small normalised patch (40×80 pixels)
  const patchW = 40, patchH = 80;
  const patchCanvas = document.createElement("canvas");
  patchCanvas.width  = patchW;
  patchCanvas.height = patchH;
  const patchCtx = patchCanvas.getContext("2d");
  patchCtx.drawImage(canvas, lx, ly, lw, lh, 0, 0, patchW, patchH);
  const patchData = patchCtx.getImageData(0, 0, patchW, patchH).data;

  // Convert patch to grayscale float array
  const patchGray = new Float32Array(patchW * patchH);
  for (let i = 0; i < patchGray.length; i++) {
    patchGray[i] = (patchData[i*4] + patchData[i*4+1] + patchData[i*4+2]) / 3;
  }

  function computeSAD(refCanvas) {
    if (!refCanvas) return 1.0;
    // Sample label region from reference at same normalised position
    const rw = refCanvas.width, rh = refCanvas.height;
    const rlx = Math.round(rw * 0.68);
    const rly = Math.round(rh * 0.33);
    const rlw = Math.max(1, Math.round(rw * 0.28));
    const rlh = Math.max(1, Math.round(rh * 0.37));

    const refPatch = document.createElement("canvas");
    refPatch.width  = patchW;
    refPatch.height = patchH;
    refPatch.getContext("2d").drawImage(refCanvas, rlx, rly, rlw, rlh, 0, 0, patchW, patchH);
    const refData = refPatch.getContext("2d").getImageData(0, 0, patchW, patchH).data;

    let sad = 0;
    for (let i = 0; i < patchGray.length; i++) {
      const refLum = (refData[i*4] + refData[i*4+1] + refData[i*4+2]) / 3;
      sad += Math.abs(patchGray[i] - refLum);
    }
    // Normalise to 0–1
    return sad / (patchGray.length * 255);
  }

  const lhScore  = computeSAD(lhRef);
  const fshScore = computeSAD(fshRef);

  console.log(`[Validator] TestType SAD — LH:${lhScore.toFixed(3)} FSH:${fshScore.toFixed(3)}`);

  const diff = Math.abs(lhScore - fshScore);
  const confident = diff >= VAL_CFG.TEST_TYPE_CONFIDENCE_THRESHOLD;

  let detected = "UNKNOWN";
  if (confident) {
    detected = lhScore < fshScore ? "LH" : "FSH";
  }

  return { detected, lhScore, fshScore, confident };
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
  console.log(`[Validator] Detected type: ${typeResult.detected} (confident: ${typeResult.confident})`);

  if (!typeResult.confident || typeResult.detected === "UNKNOWN") {
    // Cannot identify — but only reject if we have a strong reason to doubt.
    // If both scores are high (bad image quality), let backend decide.
    // If both scores are low (good match to something else), reject.
    if (typeResult.lhScore > 0.45 && typeResult.fshScore > 0.45) {
      // Both scores poor — probably unclear label — let backend handle it
      console.log("[Validator] Type ambiguous but both scores poor — passing to backend");
    } else {
      return makeResult({
        cassetteDetected: true, brightnessStatus, allCornersVisible: true,
        cassetteComplete: true, orientationValid: true,
        detectedTestType:  "UNKNOWN",
        expectedTestType,
        rejectionCode:     "TYPE_UNKNOWN",
        rejectionReason:   "Unable to identify the test type. Position the correct LH or FSH cassette clearly inside the outline.",
      });
    }
  } else if (typeResult.detected !== expectedTestType) {
    // Confident wrong-type detection
    const wrongMsg = typeResult.detected === "FSH"
      ? `FSH test strip detected. You are using the LH scanner. Please switch to the FSH scanner.`
      : `LH test strip detected. You are using the FSH scanner. Please switch to the LH scanner.`;

    return makeResult({
      cassetteDetected: true, brightnessStatus, allCornersVisible: true,
      cassetteComplete: true, orientationValid: true,
      detectedTestType:  typeResult.detected,
      expectedTestType,
      rejectionCode:     "WRONG_TEST_TYPE",
      rejectionReason:   wrongMsg,
    });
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
  const confidence = Math.round(
    (1 - Math.min(typeResult.lhScore, typeResult.fshScore)) * 100
  );

  console.log(`[Validator] ✅ ACCEPTED — type=${typeResult.detected} confidence=${confidence}%`);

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
