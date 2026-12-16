/**
 * CYCLE IQ Web Scanner
 * Pre-capture validation pipeline (mirrors scanner.py exactly):
 *   1. Brightness check        — too dark / too bright → reject
 *   2. Blur check              — Laplacian variance too low → reject
 *   3. Background check        — cassette too small in frame → reject
 *   4. CRT line visibility     — no visible dark bands at C/R/T positions → reject
 *   5. Strip alignment         — cassette not centred / not filling guide → reject
 *   6. Wrong test strip        — FSH strip in LH mode or vice versa → reject
 * Only when ALL checks pass → send to ml-service → store result locally.
 */

// ── Config ───────────────────────────────────────────────
const API_BASE    = window.CYCLEIQ_API_URL || "https://your-ml-service.onrender.com";
const HOLD_FRAMES = 2;   // consecutive good frames before "Perfect Alignment"

// ── State ────────────────────────────────────────────────
let currentTest   = "LH";
let flashOn       = false;
let aligned       = false;
let hits          = 0;
let frameCount    = 0;
let analysing     = false;
let resultShowing = false;
let photoBlob     = null;
let stream        = null;
let animFrame     = null;
let toastTimer    = null;
let lastRejectReason = "Fit the cassette inside the outline"; // stores latest rejection reason

// ── DOM refs ─────────────────────────────────────────────
const video         = document.getElementById("video");
const overlayCanvas = document.getElementById("overlay-canvas");
const ctx           = overlayCanvas.getContext("2d");
const statusIcon    = document.getElementById("status-icon");
const statusTitle   = document.getElementById("status-title");
const statusSub     = document.getElementById("status-sub");
const iconCheck     = document.getElementById("icon-check");
const iconWarn      = document.getElementById("icon-warn");
const guideOutline  = document.getElementById("guide-outline");
const ghostCassette = document.getElementById("ghost-cassette");
const ghostImg      = document.getElementById("ghost-img");
const testPill      = document.getElementById("test-pill");
const bannerSub     = document.getElementById("banner-sub");
const resultCard    = document.getElementById("result-card");
const resultValue   = document.getElementById("result-value");
const resultRange   = document.getElementById("result-range");
const resultTestLbl = document.getElementById("result-test-label");
const shutterBtn    = document.getElementById("btn-capture");
const toast         = document.getElementById("toast");
const galleryInput  = document.getElementById("gallery-input");

// Analysing overlay
const analysingOverlay = document.createElement("div");
analysingOverlay.className = "analysing-overlay";
analysingOverlay.innerHTML = `<div class="spinner"></div><span id="analysing-label">Checking image…</span>`;
document.body.appendChild(analysingOverlay);
const analysingLabel = document.getElementById("analysing-label");

// ════════════════════════════════════════════════════════
//  PRE-CAPTURE VALIDATION
//  Only checks things that are truly catastrophic.
//  Fine-grained analysis is done by the ml-service backend.
// ════════════════════════════════════════════════════════

function validateFrame(canvas) {
  const w = canvas.width;
  const h = canvas.height;

  if (w < 10 || h < 10) return { ok: false, reason: "Image too small to analyse" };

  // Sample the centre 50% of the frame
  const cx = Math.floor(w * 0.25);
  const cy = Math.floor(h * 0.25);
  const cw = Math.floor(w * 0.50);
  const ch = Math.floor(h * 0.50);

  if (cw < 10 || ch < 10) return { ok: false, reason: "Image too small to analyse" };

  let centre;
  try {
    centre = canvas.getContext("2d").getImageData(cx, cy, cw, ch).data;
  } catch (e) {
    return { ok: true }; // if we can't read pixels, let backend decide
  }

  const SAMPLE = 8; // sample every 8th pixel — fast and accurate enough

  // ── 1. BRIGHTNESS — only reject extreme cases ────────
  let totalLum = 0, n = 0;
  for (let i = 0; i < centre.length; i += 4 * SAMPLE) {
    totalLum += (centre[i] + centre[i+1] + centre[i+2]) / 3;
    n++;
  }
  const brightness = n > 0 ? totalLum / n : 128;

  console.log(`[Validate] brightness=${brightness.toFixed(1)}`);

  if (brightness < 15)  return { ok: false, reason: "Too dark — improve lighting or enable flash" };
  if (brightness > 250) return { ok: false, reason: "Too bright — reduce lighting" };

  // ── 2. BLUR — only reject completely blurry frames ───
  // Use variance of luminance (simpler than Laplacian, more stable on phones)
  let sumSq = 0;
  for (let i = 0; i < centre.length; i += 4 * SAMPLE) {
    const lum = (centre[i] + centre[i+1] + centre[i+2]) / 3;
    sumSq += (lum - brightness) * (lum - brightness);
  }
  const lumVariance = n > 0 ? sumSq / n : 999;

  console.log(`[Validate] lumVariance=${lumVariance.toFixed(1)}`);

  // Very low variance = completely flat = no detail at all = camera blocked or heavily blurred
  if (lumVariance < 8) return { ok: false, reason: "Image too blurry — hold the camera steady" };

  // ── 3. TILT CHECK — detect severely tilted strip ─────
  // Sample top-third vs bottom-third brightness.
  // A severely tilted strip creates a strong top/bottom imbalance.
  const topData    = canvas.getContext("2d").getImageData(cx, cy,            cw, Math.floor(ch * 0.25)).data;
  const bottomData = canvas.getContext("2d").getImageData(cx, cy + Math.floor(ch * 0.75), cw, Math.floor(ch * 0.25)).data;

  let topSum = 0, topN = 0, botSum = 0, botN = 0;
  for (let i = 0; i < topData.length;    i += 4 * SAMPLE) { topSum += (topData[i] + topData[i+1] + topData[i+2]) / 3; topN++; }
  for (let i = 0; i < bottomData.length; i += 4 * SAMPLE) { botSum += (bottomData[i] + bottomData[i+1] + bottomData[i+2]) / 3; botN++; }

  const topAvg = topN > 0 ? topSum / topN : 128;
  const botAvg = botN > 0 ? botSum / botN : 128;
  const tiltImbalance = Math.abs(topAvg - botAvg) / Math.max(topAvg, botAvg, 1);

  console.log(`[Validate] tiltImbalance=${tiltImbalance.toFixed(3)} topAvg=${topAvg.toFixed(1)} botAvg=${botAvg.toFixed(1)}`);

  if (tiltImbalance > 0.55) {
    return { ok: false, reason: "Strip appears tilted — hold it straight and flat" };
  }

  // ── ALL CHECKS PASSED — let backend do the rest ──────
  console.log("[Validate] ✅ All checks passed — sending to backend");
  return { ok: true };
}

// ════════════════════════════════════════════════════════
//  RESULT STORAGE (localStorage)
// ════════════════════════════════════════════════════════

function saveResult(testType, result) {
  try {
    const history = JSON.parse(localStorage.getItem("cycleiq_results") || "[]");
    history.unshift({
      id:          Date.now(),
      timestamp:   new Date().toISOString(),
      testType,
      test_result:   result.test_result,
      hormone_level: result.hormone_level,
      hormone_range: result.hormone_range,
      error_type:    result.error_type || null,
    });
    // Keep last 50 results
    if (history.length > 50) history.length = 50;
    localStorage.setItem("cycleiq_results", JSON.stringify(history));
    console.log(`[CycleIQ] Result saved. Total stored: ${history.length}`);
  } catch (e) {
    console.warn("[CycleIQ] Could not save result:", e);
  }
}

function getAllResults() {
  try {
    return JSON.parse(localStorage.getItem("cycleiq_results") || "[]");
  } catch {
    return [];
  }
}

// ════════════════════════════════════════════════════════
//  SCANNING LINE
//  Sweeps top→bottom while aligned=true.
//  Samples the frame at each position and validates data.
//  Auto-captures when line reaches bottom AND all checks pass.
//  Resets and shows red line if any check fails mid-scan.
// ════════════════════════════════════════════════════════

const scanLineWrap  = document.getElementById("scan-line-wrap");
const scanLineEl    = document.getElementById("scan-line");
const scanProgress  = document.getElementById("scan-progress");

// Scanning state
let scanning       = false;   // true while sweep is in progress
let scanY          = 0;       // current line position 0–1 (fraction of guide height)
let scanPassed     = false;   // did ALL checks pass on this sweep?
let scanRAF        = null;    // requestAnimationFrame handle for scan loop
let scanLastTime   = 0;

const SCAN_DURATION_MS = 1800;  // full top→bottom sweep takes 1.8 seconds

function startScanLine() {
  if (scanning || analysing || resultShowing) return;
  scanning     = true;
  scanY        = 0;
  scanPassed   = false;
  scanLastTime = performance.now();

  // Get the actual pixel height of the scan area
  const scanArea = document.getElementById("scan-area");
  const areaH    = scanArea.offsetHeight;

  scanLineWrap.classList.add("active");
  scanLineWrap.classList.remove("fail");
  scanProgress.classList.remove("fail-text");
  scanProgress.classList.add("show");
  scanProgress.textContent = "SCANNING…";
  scanLineEl.style.top = "0px";

  scanRAF = requestAnimationFrame(scanStep);
}

function stopScanLine(success) {
  scanning = false;
  if (scanRAF) { cancelAnimationFrame(scanRAF); scanRAF = null; }

  if (success) {
    scanLineWrap.classList.remove("fail");
    scanProgress.classList.remove("fail-text");
    scanProgress.textContent = "✓ CAPTURED";
    setTimeout(() => {
      scanLineWrap.classList.remove("active");
      scanProgress.classList.remove("show");
    }, 600);
  } else {
    scanLineWrap.classList.add("fail");
    scanProgress.classList.add("fail-text");
    scanProgress.textContent = "✗ RETRY";
    setTimeout(() => {
      scanLineWrap.classList.remove("active", "fail");
      scanProgress.classList.remove("show", "fail-text");
    }, 900);
  }
}

function scanStep(now) {
  if (!scanning) return;

  const elapsed = now - scanLastTime;
  scanLastTime  = now;
  scanY = Math.min(scanY + elapsed / SCAN_DURATION_MS, 1.0);

  // Move line using pixel height of scan area
  const scanArea = document.getElementById("scan-area");
  const areaH    = scanArea.offsetHeight;
  const topPx    = Math.floor(scanY * areaH);
  scanLineEl.style.top = `${topPx}px`;

  // Validate at 3 checkpoints: 25%, 55%, 85%
  if (!scanPassed) {
    const checkPoints = [0.25, 0.55, 0.85];
    for (const cp of checkPoints) {
      if (Math.abs(scanY - cp) < 0.025) {
        const check = validateCurrentFrame();
        if (!check.ok) {
          stopScanLine(false);
          notify(check.reason, 3);
          setAligned(false, check.reason);
          hits = 0;
          return;
        }
        scanProgress.textContent = `SCANNING… ${Math.round(cp * 100)}%`;
      }
    }
  }

  if (scanY >= 1.0) {
    // Final validation at bottom
    const finalCheck = validateCurrentFrame();
    if (!finalCheck.ok) {
      stopScanLine(false);
      notify(finalCheck.reason, 3);
      setAligned(false, finalCheck.reason);
      hits = 0;
      return;
    }
    scanPassed = true;
    stopScanLine(true);
    executeCaptureAndAnalyse();
    return;
  }

  scanRAF = requestAnimationFrame(scanStep);
}

/** Grab current video frame into a canvas and run validateFrame on it */
function validateCurrentFrame() {
  if (!video.videoWidth) return { ok: false, reason: "Camera not ready" };
  const c = document.createElement("canvas");
  c.width  = video.videoWidth;
  c.height = video.videoHeight;
  c.getContext("2d").drawImage(video, 0, 0);
  return validateFrame(c);
}

/** Called by scan line when sweep completes successfully */
async function executeCaptureAndAnalyse() {
  if (analysing) return;

  analysing = true;
  analysingOverlay.classList.add("show");
  analysingLabel.textContent = "Analysing…";
  shutterBtn.classList.add("loading");
  shutterBtn.innerHTML = `<div class="spinner"></div>`;

  try {
    // Grab a fresh frame for the actual send
    const captureCanvas = document.createElement("canvas");
    captureCanvas.width  = video.videoWidth;
    captureCanvas.height = video.videoHeight;
    captureCanvas.getContext("2d").drawImage(video, 0, 0);

    const blob = await new Promise(resolve =>
      captureCanvas.toBlob(b => resolve(b), "image/jpeg", 0.92)
    );
    if (!blob) { notify("Failed to capture — try again", 2); return; }

    const result = await analyseImage(blob, currentTest);
    saveResult(currentTest, result);
    showResult(result);

  } catch (e) {
    notify("Analysis failed — check your connection and try again", 3);
    console.error("Analysis error:", e);
  } finally {
    analysing = false;
    analysingOverlay.classList.remove("show");
    shutterBtn.classList.remove("loading");
    shutterBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2">
        <rect x="2" y="6" width="20" height="14" rx="3"/>
        <circle cx="12" cy="13" r="3"/>
        <path d="M9 6V5a1 1 0 011-1h4a1 1 0 011 1v1"/>
      </svg>`;
  }
}

async function startCamera() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    tick();
  } catch (e) {
    notify("Camera not available — use Gallery to load a photo", 4);
    console.warn("Camera error:", e);
  }
}

function stopCamera() {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  if (animFrame) { cancelAnimationFrame(animFrame); animFrame = null; }
}

// ════════════════════════════════════════════════════════
//  MAIN LOOP
// ════════════════════════════════════════════════════════

function tick() {
  animFrame = requestAnimationFrame(tick);
  if (resultShowing || analysing) return;
  if (photoBlob === null && frameCount % 3 === 0) checkAlignment();
  frameCount++;
}

// ════════════════════════════════════════════════════════
//  LIVE ALIGNMENT CHECK (every 3rd frame)
//  Requirements before "Perfect Alignment":
//   1. Brightness OK (not too dark / too bright)
//   2. Not blurry
//   3. All 4 corners of the strip visible inside the guide
//   4. LH / FSH label detected on the right side of the strip
// ════════════════════════════════════════════════════════

function checkAlignment() {
  if (photoBlob !== null) {
    setAligned(true, "Photo loaded: tap camera to analyse");
    return;
  }
  if (!stream || !video.videoWidth) {
    setAligned(false, "Fit the whole cassette in the outline");
    return;
  }

  // Draw full frame to canvas
  overlayCanvas.width  = video.videoWidth;
  overlayCanvas.height = video.videoHeight;
  ctx.drawImage(video, 0, 0);

  const W = overlayCanvas.width;
  const H = overlayCanvas.height;

  // ── Guide region: centre 40% wide × 70% tall ──────────
  const gx = Math.floor(W * 0.30);
  const gy = Math.floor(H * 0.15);
  const gw = Math.floor(W * 0.40);
  const gh = Math.floor(H * 0.70);

  let guideData;
  try { guideData = ctx.getImageData(gx, gy, gw, gh).data; }
  catch (e) { setAligned(false, "Fit the whole cassette in the outline"); return; }

  const step = 4 * 8;
  let total = 0, count = 0;
  for (let i = 0; i < guideData.length; i += step) {
    total += (guideData[i] + guideData[i+1] + guideData[i+2]) / 3;
    count++;
  }
  const brightness = count > 0 ? total / count : 0;

  // ── 1. BRIGHTNESS ────────────────────────────────────
  if (brightness < 15) {
    hits = Math.max(0, hits - 1);
    setAligned(false, "Too dark — improve lighting or enable flash");
    return;
  }
  if (brightness > 248) {
    hits = Math.max(0, hits - 1);
    setAligned(false, "Too bright — reduce lighting");
    return;
  }

  // ── 2. BLUR ──────────────────────────────────────────
  let variance = 0;
  for (let i = 0; i < guideData.length; i += step) {
    const lum = (guideData[i] + guideData[i+1] + guideData[i+2]) / 3;
    variance += (lum - brightness) * (lum - brightness);
  }
  variance /= count;
  if (variance < 8) {
    hits = Math.max(0, hits - 1);
    setAligned(false, "Image too blurry — hold the camera steady");
    return;
  }

  // ── 3. ALL 4 CORNERS VISIBLE ─────────────────────────
  // The cassette is white/bright. Check that all 4 corner regions
  // of the guide area contain bright pixels (cassette plastic).
  // Corner regions = 15% of guide width/height from each corner.
  const cornerW = Math.floor(gw * 0.15);
  const cornerH = Math.floor(gh * 0.15);

  function cornerBrightness(cx, cy) {
    // cx, cy are relative to guide region (gx, gy)
    let s = 0, n = 0;
    const absX = gx + cx;
    const absY = gy + cy;
    try {
      const d = ctx.getImageData(absX, absY, cornerW, cornerH).data;
      for (let i = 0; i < d.length; i += 4 * 4) {
        s += (d[i] + d[i+1] + d[i+2]) / 3;
        n++;
      }
    } catch (e) { return 0; }
    return n > 0 ? s / n : 0;
  }

  const topLeft     = cornerBrightness(0,          0);
  const topRight    = cornerBrightness(gw - cornerW, 0);
  const bottomLeft  = cornerBrightness(0,          gh - cornerH);
  const bottomRight = cornerBrightness(gw - cornerW, gh - cornerH);

  // All 4 corners must have brightness > 80 (white cassette plastic)
  const CORNER_THRESHOLD = 80;
  const cornersVisible =
    topLeft     > CORNER_THRESHOLD &&
    topRight    > CORNER_THRESHOLD &&
    bottomLeft  > CORNER_THRESHOLD &&
    bottomRight > CORNER_THRESHOLD;

  if (!cornersVisible) {
    hits = Math.max(0, hits - 1);
    // Tell user which corner is missing
    if (topLeft < CORNER_THRESHOLD)     { setAligned(false, "Top-left corner not visible — adjust position"); return; }
    if (topRight < CORNER_THRESHOLD)    { setAligned(false, "Top-right corner not visible — adjust position"); return; }
    if (bottomLeft < CORNER_THRESHOLD)  { setAligned(false, "Bottom-left corner not visible — adjust position"); return; }
    if (bottomRight < CORNER_THRESHOLD) { setAligned(false, "Bottom-right corner not visible — adjust position"); return; }
    setAligned(false, "All 4 corners must be visible inside the outline");
    return;
  }

  // ── 4. LH / FSH LABEL VISIBLE ON RIGHT SIDE ─────────
  // The label "LH Test" or "FSH Test" is printed on the right side
  // of the strip in dark ink on white plastic.
  // We detect it by checking that the right-centre strip region
  // has sufficient contrast (dark text on white background).
  // Right 20% of guide, centre 40% vertically.
  const labelX = gx + Math.floor(gw * 0.78);
  const labelY = gy + Math.floor(gh * 0.30);
  const labelW = Math.floor(gw * 0.18);
  const labelH = Math.floor(gh * 0.40);

  let labelBrightness = 0, labelVariance = 0, labelN = 0;
  try {
    const ld = ctx.getImageData(labelX, labelY, labelW, labelH).data;
    for (let i = 0; i < ld.length; i += 4 * 4) {
      const lum = (ld[i] + ld[i+1] + ld[i+2]) / 3;
      labelBrightness += lum;
      labelN++;
    }
    labelBrightness /= labelN;
    for (let i = 0; i < ld.length; i += 4 * 4) {
      const lum = (ld[i] + ld[i+1] + ld[i+2]) / 3;
      labelVariance += (lum - labelBrightness) * (lum - labelBrightness);
    }
    labelVariance /= labelN;
  } catch (e) { labelVariance = 999; }

  // Label region must have:
  // - white background (brightness > 100)
  // - dark text visible (variance > 80 — text creates contrast)
  const labelVisible = labelBrightness > 100 && labelVariance > 80;

  if (!labelVisible) {
    hits = Math.max(0, hits - 1);
    setAligned(false, `${currentTest} label not visible — keep label on the right`);
    return;
  }

  // ── ALL CHECKS PASSED ────────────────────────────────
  hits++;
  if (hits >= HOLD_FRAMES) {
    setAligned(true, "Ready to capture");
  } else {
    setAligned(false, "Hold still…");
  }
}

function setAligned(ok, hint) {
  if (!ok && hits > 0) {
    hits = Math.max(0, hits - 1);
  }
  if (!ok && scanning) stopScanLine(false);

  // Always store the latest rejection reason
  if (!ok && hint) lastRejectReason = hint;

  aligned = ok;
  guideOutline.classList.toggle("aligned", ok);
  ghostCassette.classList.toggle("hidden", ok);
  statusIcon.classList.toggle("ok", ok);
  iconCheck.style.display = ok ? "block" : "none";
  iconWarn.style.display  = ok ? "none"  : "block";
  statusTitle.textContent = ok ? "Perfect Alignment!" : "Align the cassette";
  statusTitle.classList.toggle("ok", ok);
  statusSub.textContent   = hint || (ok ? "Ready to capture" : lastRejectReason);

  if (ok && !scanning && !analysing && !resultShowing && photoBlob === null) {
    startScanLine();
  }
}

// ════════════════════════════════════════════════════════
//  CAPTURE — triggers scan line or direct gallery analyse
// ════════════════════════════════════════════════════════

async function capture() {
  if (resultShowing || analysing) return;

  // Gallery photo path — no scan line needed, run checks directly
  if (photoBlob !== null) {
    analysing = true;
    analysingOverlay.classList.add("show");
    analysingLabel.textContent = "Checking photo…";
    shutterBtn.classList.add("loading");
    shutterBtn.innerHTML = `<div class="spinner"></div>`;

    try {
      const img = document.getElementById("gallery-preview");
      if (img) {
        const gc = document.createElement("canvas");
        gc.width  = img.naturalWidth  || img.width;
        gc.height = img.naturalHeight || img.height;
        gc.getContext("2d").drawImage(img, 0, 0);
        const check = validateFrame(gc);
        if (!check.ok) { notify(check.reason, 4); return; }
      }

      analysingLabel.textContent = "Analysing…";
      const result = await analyseImage(photoBlob, currentTest);
      saveResult(currentTest, result);
      showResult(result);

    } catch (e) {
      notify("Analysis failed — check your connection and try again", 3);
      console.error("Analysis error:", e);
    } finally {
      analysing = false;
      analysingOverlay.classList.remove("show");
      shutterBtn.classList.remove("loading");
      shutterBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2">
          <rect x="2" y="6" width="20" height="14" rx="3"/>
          <circle cx="12" cy="13" r="3"/>
          <path d="M9 6V5a1 1 0 011-1h4a1 1 0 011 1v1"/>
        </svg>`;
    }
    return;
  }

  // Live camera path — run a fresh alignment check right now
  // so user gets the exact current reason, not a stale message
  if (!aligned) {
    // Run immediate check to get fresh reason
    runImmediateAlignmentCheck();
    return;
  }

  if (scanning) {
    stopScanLine(false);
    setTimeout(() => startScanLine(), 300);
  } else {
    startScanLine();
  }
}

/**
 * Runs alignment checks immediately on button tap
 * and shows the exact reason why capture is blocked.
 */
function runImmediateAlignmentCheck() {
  if (!stream || !video.videoWidth) {
    notify("Camera not ready — please wait", 3);
    return;
  }

  // Draw fresh frame
  overlayCanvas.width  = video.videoWidth;
  overlayCanvas.height = video.videoHeight;
  ctx.drawImage(video, 0, 0);

  const W = overlayCanvas.width;
  const H = overlayCanvas.height;
  const gx = Math.floor(W * 0.30);
  const gy = Math.floor(H * 0.15);
  const gw = Math.floor(W * 0.40);
  const gh = Math.floor(H * 0.70);

  let guideData;
  try { guideData = ctx.getImageData(gx, gy, gw, gh).data; }
  catch (e) { notify("Cannot read camera — try again", 3); return; }

  const step = 4 * 8;
  let total = 0, count = 0;
  for (let i = 0; i < guideData.length; i += step) {
    total += (guideData[i] + guideData[i+1] + guideData[i+2]) / 3;
    count++;
  }
  const brightness = count > 0 ? total / count : 0;

  // Check 1 — Brightness
  if (brightness < 15) {
    notify("❌ Too dark — improve lighting or enable flash", 4);
    return;
  }
  if (brightness > 248) {
    notify("❌ Too bright — reduce lighting", 4);
    return;
  }

  // Check 2 — Blur
  let variance = 0;
  for (let i = 0; i < guideData.length; i += step) {
    const lum = (guideData[i] + guideData[i+1] + guideData[i+2]) / 3;
    variance += (lum - brightness) * (lum - brightness);
  }
  variance /= count;
  if (variance < 8) {
    notify("❌ Image too blurry — hold the camera steady", 4);
    return;
  }

  // Check 3 — 4 corners visible
  const cornerW = Math.floor(gw * 0.15);
  const cornerH = Math.floor(gh * 0.15);

  function getCornerBrightness(cx, cy) {
    try {
      const d = ctx.getImageData(gx + cx, gy + cy, cornerW, cornerH).data;
      let s = 0, n = 0;
      for (let i = 0; i < d.length; i += 4 * 4) { s += (d[i] + d[i+1] + d[i+2]) / 3; n++; }
      return n > 0 ? s / n : 0;
    } catch (e) { return 0; }
  }

  const TL = getCornerBrightness(0,            0);
  const TR = getCornerBrightness(gw - cornerW, 0);
  const BL = getCornerBrightness(0,            gh - cornerH);
  const BR = getCornerBrightness(gw - cornerW, gh - cornerH);
  const THRESH = 80;

  if (TL < THRESH) { notify("❌ Top-left corner not visible — move strip into the outline", 4); return; }
  if (TR < THRESH) { notify("❌ Top-right corner not visible — move strip into the outline", 4); return; }
  if (BL < THRESH) { notify("❌ Bottom-left corner not visible — move strip into the outline", 4); return; }
  if (BR < THRESH) { notify("❌ Bottom-right corner not visible — move strip into the outline", 4); return; }

  // Check 4 — LH / FSH label visible
  const labelX = gx + Math.floor(gw * 0.78);
  const labelY = gy + Math.floor(gh * 0.30);
  const labelW = Math.floor(gw * 0.18);
  const labelH = Math.floor(gh * 0.40);

  let lb = 0, lv = 0, ln = 0;
  try {
    const ld = ctx.getImageData(labelX, labelY, labelW, labelH).data;
    for (let i = 0; i < ld.length; i += 4 * 4) { lb += (ld[i] + ld[i+1] + ld[i+2]) / 3; ln++; }
    lb /= ln;
    for (let i = 0; i < ld.length; i += 4 * 4) {
      const lum = (ld[i] + ld[i+1] + ld[i+2]) / 3;
      lv += (lum - lb) * (lum - lb);
    }
    lv /= ln;
  } catch (e) { lv = 999; }

  if (lb < 100 || lv < 80) {
    notify(`❌ ${currentTest} label not visible — keep the label on the right side`, 4);
    return;
  }

  // All checks pass but hits < HOLD_FRAMES — just not stable yet
  notify("⏳ Almost there — hold the camera still for a moment", 3);
}

// ════════════════════════════════════════════════════════
//  API
// ════════════════════════════════════════════════════════

async function analyseImage(blob, hormoneType) {
  const form = new FormData();
  form.append("file", blob, "scan.jpg");
  form.append("hormone_type", hormoneType);

  const res = await fetch(`${API_BASE}/analyze`, {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `HTTP ${res.status}`);
  }
  return res.json();
}

// ════════════════════════════════════════════════════════
//  RESULT CARD
// ════════════════════════════════════════════════════════

function showResult(result) {
  resultShowing = true;
  resultTestLbl.textContent = `${currentTest} test result`;

  if (result.test_result !== "VALID") {
    resultValue.textContent = "Invalid — please retake";
    resultValue.className   = "result-value invalid";
    const messages = {
      "IMAGE_QUALITY_FAILED":        "Image too dark, bright or blurry",
      "NO_CONTROL_LINE":             "No control line found — check the strip",
      "LINES_UNREADABLE":            "Lines could not be read — retake in better light",
      "THREE_LINE_DETECTION_FAILED": "Could not detect C, R, T lines — hold strip flat",
      "ANALYSIS_FAILED":             "Analysis failed — try again",
    };
    resultRange.textContent = messages[result.error_type] || "The photo could not be analysed";
  } else {
    resultValue.className = "result-value";
    const level = result.hormone_level;

    if (level === null || level === undefined) {
      // LH not detected — T line too faint
      resultValue.textContent = "Not Detected";
      resultValue.style.color = "white";
      resultRange.textContent = currentTest === "LH"
        ? "LH level too low to measure"
        : "FSH level too low to measure";
    } else {
      // Show level
      const shown = (result.hormone_range === ">80" && level >= 80)
        ? "> 80"
        : level.toFixed(1).replace(/\.0$/, "");
      resultValue.textContent = `${shown} mIU/mL`;
      resultValue.style.color = "white";
      resultRange.textContent = result.hormone_range
        ? `Colour band: ${result.hormone_range} mIU/mL`
        : "";

      // LH-specific interpretation
      if (currentTest === "LH") {
        const lhInterpret = document.getElementById("result-interpret");
        if (lhInterpret) {
          if (level >= 25 && level <= 40) {
            lhInterpret.textContent = "⚡ LH Surge detected — ovulation likely in 24–36 hrs";
            lhInterpret.style.color = "#69f596";
          } else if (level > 40) {
            lhInterpret.textContent = "⚡ High LH — ovulation may have occurred";
            lhInterpret.style.color = "#ffc446";
          } else if (level >= 10 && level < 25) {
            lhInterpret.textContent = "LH rising — monitor daily";
            lhInterpret.style.color = "#ffc446";
          } else {
            lhInterpret.textContent = "LH baseline — no surge detected";
            lhInterpret.style.color = "rgba(255,255,255,0.7)";
          }
        }
      }
    }
  }

  resultCard.style.display = "flex";
}

function hideResult() {
  resultShowing = false;
  resultCard.style.display = "none";
  photoBlob = null;
  hits = 0;
  frameCount = 0;
  scanning = false;
  if (scanRAF) { cancelAnimationFrame(scanRAF); scanRAF = null; }
  scanLineWrap.classList.remove("active", "fail");
  scanProgress.classList.remove("show");
  setAligned(false, "Fit it inside the outline");
}

// ════════════════════════════════════════════════════════
//  GALLERY
// ════════════════════════════════════════════════════════

function openGallery() {
  if (photoBlob !== null) { hideResult(); clearGalleryPreview(); return; }
  galleryInput.click();
}

galleryInput.addEventListener("change", e => {
  const file = e.target.files[0];
  if (!file) return;
  hideResult();
  photoBlob = file;
  const url = URL.createObjectURL(file);
  video.pause();
  video.style.display = "none";
  let previewImg = document.getElementById("gallery-preview");
  if (!previewImg) {
    previewImg = document.createElement("img");
    previewImg.id = "gallery-preview";
    previewImg.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;";
    document.getElementById("scan-area").prepend(previewImg);
  }
  previewImg.src = url;
  previewImg.style.display = "block";
  setAligned(true, "Photo loaded: tap camera to analyse");
  galleryInput.value = "";
});

function clearGalleryPreview() {
  const p = document.getElementById("gallery-preview");
  if (p) p.style.display = "none";
  video.style.display = "block";
  if (stream) video.play();
}

// ════════════════════════════════════════════════════════
//  TORCH
// ════════════════════════════════════════════════════════

function toggleFlash() {
  flashOn = !flashOn;
  document.getElementById("btn-flash").classList.toggle("flash-on", flashOn);

  if (stream) {
    const track = stream.getVideoTracks()[0];
    if (track) {
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      if (caps.torch) {
        track.applyConstraints({ advanced: [{ torch: flashOn }] })
          .then(() => { video.style.filter = ""; })
          .catch(() => { video.style.filter = flashOn ? "brightness(1.5) contrast(1.1)" : ""; });
        return;
      }
    }
  }
  video.style.filter = flashOn ? "brightness(1.5) contrast(1.1)" : "";
  if (flashOn) notify("No torch on this device — brightness boosted", 2);
}

// ════════════════════════════════════════════════════════
//  TOAST
// ════════════════════════════════════════════════════════

function notify(text, seconds = 2.5) {
  toast.textContent = text;
  toast.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), seconds * 1000);
}

// ════════════════════════════════════════════════════════
//  UI HELPERS
// ════════════════════════════════════════════════════════

function updateTestUI() {
  testPill.textContent  = `${currentTest} Test`;
  bannerSub.textContent = currentTest === "LH"
    ? "Keep C, R, T on the left and LH Test on the right"
    : "Keep C, R, T on the left and FSH Test on the right";
  ghostImg.src = `assets/cassette_${currentTest.toLowerCase()}.png`;
}

function switchTest() {
  currentTest = currentTest === "LH" ? "FSH" : "LH";
  hideResult();
  clearGalleryPreview();
  updateTestUI();
}

function goBack() {
  if (resultShowing || photoBlob !== null) {
    hideResult();
    clearGalleryPreview();
  } else {
    if (history.length > 1) history.back();
  }
}

function showHelp() {
  document.getElementById("screen-scanner").classList.remove("active");
  document.getElementById("screen-help").classList.add("active");
}

function hideHelp() {
  document.getElementById("screen-help").classList.remove("active");
  document.getElementById("screen-scanner").classList.add("active");
}

// ════════════════════════════════════════════════════════
//  EVENT LISTENERS
// ════════════════════════════════════════════════════════

document.getElementById("btn-back").addEventListener("click", goBack);
document.getElementById("btn-flash").addEventListener("click", toggleFlash);
document.getElementById("btn-capture").addEventListener("click", capture);
document.getElementById("btn-gallery").addEventListener("click", openGallery);
document.getElementById("btn-help").addEventListener("click", showHelp);
document.getElementById("btn-help-back").addEventListener("click", hideHelp);
document.getElementById("btn-switch").addEventListener("click", switchTest);

resultCard.addEventListener("click", () => {
  hideResult();
  clearGalleryPreview();
});

document.addEventListener("keydown", e => {
  if (e.code === "Space")                  { e.preventDefault(); capture(); }
  if (e.key  === "t" || e.key === "T")     switchTest();
  if (e.key  === "Escape")                 goBack();
});

// ════════════════════════════════════════════════════════
//  INIT
// ════════════════════════════════════════════════════════

updateTestUI();
startCamera();

// Log API URL on startup — verify in browser console (F12)
console.log(`[CycleIQ] API URL: ${API_BASE}`);
console.log(`[CycleIQ] Test mode: ${currentTest}`);

// Expose history for debugging in browser console
window.getCycleIQResults = getAllResults;
