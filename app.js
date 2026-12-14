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
const HOLD_FRAMES = 3;   // consecutive good frames before "Perfect Alignment"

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
//  PRE-CAPTURE VALIDATION (all run on the captured frame)
// ════════════════════════════════════════════════════════

/**
 * Run the full validation pipeline on a canvas.
 * Returns { ok: true } or { ok: false, reason: "..." }
 */
function validateFrame(canvas) {
  const w = canvas.width;
  const h = canvas.height;

  // Sample the centre 60% of the frame (guide region)
  const cx = Math.floor(w * 0.20);
  const cy = Math.floor(h * 0.20);
  const cw = Math.floor(w * 0.60);
  const ch = Math.floor(h * 0.60);

  // Guard — canvas too small
  if (cw < 10 || ch < 10) return { ok: false, reason: "Image too small to analyse" };

  const centreCtx = canvas.getContext("2d");
  let centre;
  try {
    centre = centreCtx.getImageData(cx, cy, cw, ch).data;
  } catch (e) {
    return { ok: false, reason: "Could not read image data — try again" };
  }

  const SAMPLE = 4;   // sample every 4th pixel for performance

  // ── 1. BRIGHTNESS CHECK ─────────────────────────────
  let totalBright = 0, nBright = 0;
  for (let i = 0; i < centre.length; i += 4 * SAMPLE) {
    totalBright += (centre[i] + centre[i+1] + centre[i+2]) / 3;
    nBright++;
  }
  const brightness = nBright > 0 ? totalBright / nBright : 128;

  if (brightness < 20)  return { ok: false, reason: "Image too dark — improve lighting or enable flash" };
  if (brightness > 248) return { ok: false, reason: "Image too bright — reduce lighting" };

  // ── 2. BLUR CHECK (approximate Laplacian variance) ──
  // For each sampled pixel compute |4p - N - S - E - W|
  const px = (r, c) => {
    const row = Math.min(Math.max(r, 0), ch - 1);
    const col = Math.min(Math.max(c, 0), cw - 1);
    const idx = (row * cw + col) * 4;
    return (centre[idx] + centre[idx+1] + centre[idx+2]) / 3;
  };

  let lapSum = 0, lapCount = 0;
  for (let r = SAMPLE; r < ch - SAMPLE; r += SAMPLE) {
    for (let c = SAMPLE; c < cw - SAMPLE; c += SAMPLE) {
      const lap = Math.abs(4 * px(r, c) - px(r-SAMPLE, c) - px(r+SAMPLE, c) - px(r, c-SAMPLE) - px(r, c+SAMPLE));
      lapSum += lap * lap;
      lapCount++;
    }
  }
  const lapVar = lapCount > 0 ? lapSum / lapCount : 999;
  if (lapVar < 25) return { ok: false, reason: "Image too blurry — hold the camera steady" };

  // ── 3. BACKGROUND CHECK ──────────────────────────────
  let whitePx = 0, totalPx = 0;
  for (let i = 0; i < centre.length; i += 4 * SAMPLE) {
    if ((centre[i] + centre[i+1] + centre[i+2]) / 3 > 160) whitePx++;
    totalPx++;
  }
  if (totalPx > 0 && whitePx / totalPx < 0.25) {
    return { ok: false, reason: "Too much background — move the cassette closer" };
  }

  // ── 4. CRT LINE VISIBILITY CHECK ─────────────────────
  const linePositions = currentTest === "FSH"
    ? { C: 0.388, R: 0.455, T: 0.517 }
    : { C: 0.390, R: 0.455, T: 0.520 };

  const colStart = Math.floor(cw * 0.30);
  const colEnd   = Math.floor(cw * 0.50);
  const colCount = colEnd - colStart;

  const rowAvg = (row) => {
    const r = Math.min(Math.max(row, 0), ch - 1);
    let s = 0;
    for (let c = colStart; c < colEnd; c++) {
      const idx = (r * cw + c) * 4;
      s += (centre[idx] + centre[idx+1] + centre[idx+2]) / 3;
    }
    return colCount > 0 ? s / colCount : 128;
  };

  const missing = [], unreadable = [];
  for (const [label, frac] of Object.entries(linePositions)) {
    const row     = Math.min(Math.max(Math.floor(frac * ch), 3), ch - 4);
    const lineVal = rowAvg(row);
    const paper   = (rowAvg(row - 3) + rowAvg(row + 3)) / 2;
    const contrast = paper - lineVal;

    if      (paper < 60)   unreadable.push(label);
    else if (paper > 248)  unreadable.push(label);
    else if (contrast < 3) missing.push(label);
  }

  if (unreadable.length > 0) return { ok: false, reason: `Lines unreadable (${unreadable.join(", ")}) — retake photo` };
  if (missing.length > 0)    return { ok: false, reason: `${missing.join(", ")} line(s) not visible — check the strip` };

  // ── 5. ALIGNMENT CHECK (cassette centred) ────────────
  let leftSum = 0, rightSum = 0, leftN = 0, rightN = 0;
  const midCol = Math.floor(cw / 2);
  for (let r = 0; r < ch; r += SAMPLE) {
    for (let c = 0; c < cw; c += SAMPLE) {
      const idx = (r * cw + c) * 4;
      const lum = (centre[idx] + centre[idx+1] + centre[idx+2]) / 3;
      if (c < midCol) { leftSum += lum; leftN++; }
      else            { rightSum += lum; rightN++; }
    }
  }
  const leftAvg   = leftN  > 0 ? leftSum  / leftN  : 128;
  const rightAvg  = rightN > 0 ? rightSum / rightN : 128;
  const imbalance = Math.abs(leftAvg - rightAvg) / Math.max(leftAvg, rightAvg, 1);
  if (imbalance > 0.35) return { ok: false, reason: "Centre the cassette in the outline" };

  // ── 6. WRONG TEST STRIP CHECK ────────────────────────
  const lcs = Math.floor(cw * 0.72);
  const lce = Math.floor(cw * 0.95);
  const lrs = Math.floor(ch * 0.30);
  const lre = Math.floor(ch * 0.70);

  let rSum = 0, gSum = 0, bSum = 0, labelN = 0;
  for (let r = lrs; r < lre; r += SAMPLE) {
    for (let c = lcs; c < lce; c += SAMPLE) {
      const idx = (r * cw + c) * 4;
      rSum += centre[idx];
      gSum += centre[idx + 1];
      bSum += centre[idx + 2];
      labelN++;
    }
  }

  if (labelN > 0) {
    const rAvg   = rSum / labelN;
    const gAvg   = gSum / labelN;
    const bAvg   = bSum / labelN;
    const warmth = (rAvg - bAvg) / Math.max(rAvg, bAvg, gAvg, 1);
    const THRESH = 0.12;

    if (currentTest === "LH"  && warmth < -THRESH) return { ok: false, reason: "Wrong test strip — you selected LH but this looks like an FSH strip" };
    if (currentTest === "FSH" && warmth >  THRESH) return { ok: false, reason: "Wrong test strip — you selected FSH but this looks like an LH strip" };
  }

  // ── ALL CHECKS PASSED ────────────────────────────────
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
//  LIVE ALIGNMENT CHECK (every 3rd frame, lightweight)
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

  overlayCanvas.width  = video.videoWidth;
  overlayCanvas.height = video.videoHeight;
  ctx.drawImage(video, 0, 0);

  const w = overlayCanvas.width, h = overlayCanvas.height;
  const sx = Math.floor(w * 0.30), sy = Math.floor(h * 0.20);
  const sw = Math.floor(w * 0.40), sh = Math.floor(h * 0.60);

  let data;
  try { data = ctx.getImageData(sx, sy, sw, sh).data; }
  catch (e) { setAligned(false, "Fit the whole cassette in the outline"); return; }

  // Brightness
  let total = 0, count = 0;
  const step = 4 * 8;
  for (let i = 0; i < data.length; i += step) {
    total += (data[i] + data[i+1] + data[i+2]) / 3;
    count++;
  }
  const brightness = count > 0 ? total / count : 0;

  if (brightness < 15) { setAligned(false, "Too dark — improve lighting or enable flash"); return; }
  if (brightness > 245) { setAligned(false, "Too bright — reduce lighting"); return; }

  // Blur (variance of luminance)
  let variance = 0;
  for (let i = 0; i < data.length; i += step) {
    const lum = (data[i] + data[i+1] + data[i+2]) / 3;
    variance += (lum - brightness) * (lum - brightness);
  }
  variance /= count;
  if (variance < 50) { setAligned(false, "Image too blurry — hold the camera steady"); return; }

  // Background check
  let whitePx = 0;
  for (let i = 0; i < data.length; i += step) {
    if ((data[i] + data[i+1] + data[i+2]) / 3 > 160) whitePx++;
  }
  if (whitePx / count < 0.25) { setAligned(false, "Too much background — move closer"); return; }

  hits++;
  if (hits >= HOLD_FRAMES) {
    setAligned(true, "Ready to capture");
  } else {
    setAligned(false, "Hold still…");
  }
}

function setAligned(ok, hint) {
  if (!ok) {
    hits = 0;
    // Stop any active scan if alignment is lost
    if (scanning) stopScanLine(false);
  }
  aligned = ok;
  guideOutline.classList.toggle("aligned", ok);
  ghostCassette.classList.toggle("hidden", ok);
  statusIcon.classList.toggle("ok", ok);
  iconCheck.style.display = ok ? "block" : "none";
  iconWarn.style.display  = ok ? "none"  : "block";
  statusTitle.textContent = ok ? "Perfect Alignment!" : "Align the cassette";
  statusTitle.classList.toggle("ok", ok);
  statusSub.textContent   = hint || (ok ? "Ready to capture" : "Fit it inside the outline");

  // Auto-start scan line when alignment is first achieved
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

  // Live camera path — start / restart the scan line
  if (!aligned) {
    notify("Align the cassette first");
    return;
  }

  if (scanning) {
    // Already scanning — tap again restarts
    stopScanLine(false);
    setTimeout(() => startScanLine(), 300);
  } else {
    startScanLine();
  }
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
      "NO_CONTROL_LINE":             "No control line found",
      "LINES_UNREADABLE":            "Lines could not be read",
      "THREE_LINE_DETECTION_FAILED": "Could not detect all C, R, T lines",
    };
    resultRange.textContent = messages[result.error_type] || "The photo could not be analysed";
  } else {
    resultValue.className = "result-value";
    const level = result.hormone_level;
    if (level === null || level === undefined) {
      resultValue.textContent = "Not Detected";
      resultRange.textContent = "";
    } else {
      const shown = (result.hormone_range === ">80" && level >= 80)
        ? "> 80"
        : level.toFixed(1).replace(/\.0$/, "");
      resultValue.textContent = `${shown} mIU/mL`;
      resultRange.textContent = result.hormone_range
        ? `Nearest colour band: ${result.hormone_range}`
        : "";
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

// Expose history for debugging in browser console
window.getCycleIQResults = getAllResults;
