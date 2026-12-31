/**
 * CYCLE IQ Web Scanner — v4.0
 *
 * COMPLETE REWRITE with:
 * - Correct coordinate mapping (scan-area origin, not video origin)
 * - Simplified corner detection (no corner checks for alignment - only brightness/blur/stability)
 * - Diagnostic panel for live debugging
 * - Robust capture pipeline with full readyState checks
 * - Separate LH/FSH workflows
 * - Backend error handling with specific messages
 *
 * KEY DESIGN DECISION:
 * Corner detection using pixel brightness comparison is fundamentally
 * unreliable on a live camera because:
 *   - Object-fit:cover crops differently on every device
 *   - Guide overlay CSS position ≠ camera pixel position on all devices
 *   - Background lighting varies too much
 *
 * SOLUTION: Remove corner pixel checks from live alignment.
 * Instead use: brightness + blur + stability (N consecutive frames).
 * The backend ml-service does the actual cassette extraction and validation.
 * This matches how the Python scanner.py works — it also just checks basic
 * quality and lets extract_cassette() on the backend do the real work.
 */

// ═══════════════════════════════════════════════════════
//  CONFIG
// ═══════════════════════════════════════════════════════
const API_BASE    = window.CYCLEIQ_API_URL || "https://cycleiq-ml-service-1.onrender.com";
const HOLD_FRAMES = 4;   // consecutive valid frames before "Perfect Alignment"
const CHECK_EVERY = 2;   // run checkAlignment every N animation frames

// ═══════════════════════════════════════════════════════
//  STATE
// ═══════════════════════════════════════════════════════
let currentTest      = "LH";
let flashOn          = false;
let aligned          = false;
let hits             = 0;
let frameCount       = 0;
let analysing        = false;
let resultShowing    = false;
let photoBlob        = null;
let stream           = null;
let animFrame        = null;
let toastTimer       = null;
let lastRejectReason = "Place the cassette inside the outline";
let scanning         = false;
let scanY            = 0;
let scanRAF          = null;
let scanLastTime     = 0;
const SCAN_DURATION_MS = 1800;

// ── STRICT CAPTURE PERMISSION ──────────────────────────────
// Capture is disabled by default. scanner-state.js only sets
// __cycleIQCaptureAllowed after EVERY mandatory validation condition has
// passed for the required stable-frame window. The permission carries a
// freshness timestamp; anything older than the TTL is treated as invalid
// (cassette moved, camera hiccup, validation loop stalled).
// CAPTURE_PERMISSION_TTL_MS is defined in scanner-state.js (which loads
// before this file). Declaring it here would cause a SyntaxError.

function capturePermissionFresh() {
  if (!window.__cycleIQCaptureAllowed) return false;
  const age = performance.now() - (window.__cycleIQCaptureAllowedAt || 0);
  // Read TTL from scanner-state.js global (600 ms); fall back to 600 if not set.
  const ttl = (typeof CAPTURE_PERMISSION_TTL_MS !== "undefined")
              ? CAPTURE_PERMISSION_TTL_MS : 600;
  return age <= ttl;
}

// Diagnostic state
let diag = {
  camW: 0, camH: 0,
  dispW: 0, dispH: 0,
  brightness: 0,
  blurScore: 0,
  hits: 0,
  aligned: false,
  capturing: false,
  blobSize: 0,
  apiStatus: "—",
  evalStatus: "—",
  lastError: "",
  scanState: "SEARCHING",
  stablePct: 0,
  checks: {},
};

// ═══════════════════════════════════════════════════════
//  DOM REFS
// ═══════════════════════════════════════════════════════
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
const scanLineWrap  = document.getElementById("scan-line-wrap");
const scanLineEl    = document.getElementById("scan-line");
const scanProgress  = document.getElementById("scan-progress");

// Analysing overlay
const analysingOverlay = document.createElement("div");
analysingOverlay.className = "analysing-overlay";
analysingOverlay.innerHTML = `<div class="spinner"></div><span id="analysing-label">Checking image…</span>`;
document.body.appendChild(analysingOverlay);
const analysingLabel = document.getElementById("analysing-label");

// ═══════════════════════════════════════════════════════
//  DIAGNOSTIC PANEL
// ═══════════════════════════════════════════════════════
const diagPanel = document.createElement("div");
diagPanel.id    = "diag-panel";
diagPanel.style.cssText = [
  "position:fixed", "top:0", "right:0",
  "background:rgba(0,0,0,0.82)", "color:#0f0",
  "font:11px/1.5 monospace", "padding:8px 10px",
  "z-index:9999", "min-width:220px",
  "border-left:2px solid #0f0", "border-bottom:2px solid #0f0",
  "border-radius:0 0 0 8px", "pointer-events:none",
  "display:none",
].join(";");
document.body.appendChild(diagPanel);

// Toggle with triple-tap on logo
let logoTaps = 0;
document.querySelector(".logo-wrap")?.addEventListener("click", () => {
  logoTaps++;
  if (logoTaps >= 3) {
    logoTaps = 0;
    diagPanel.style.display = diagPanel.style.display === "none" ? "block" : "none";
  }
  setTimeout(() => { logoTaps = 0; }, 1500);
});

function updateDiagPanel() {
  if (diagPanel.style.display === "none") return;
  const checks = diag.checks || {};
  const state  = diag.scanState || scannerState || "—";
  diagPanel.innerHTML = `
<b>── CYCLE IQ DIAG v5.0 ──</b>
<b>Camera</b>
  Native:  ${diag.camW} × ${diag.camH}
  Display: ${diag.dispW} × ${diag.dispH}
  State:   ${video.readyState} (need ≥2)
  Stream:  ${stream ? "✓ active" : "✗ none"}

<b>Scanner State</b>: ${state}
  Stable: ${diag.stablePct || 0}%

<b>Checks</b>
  Brightness:  ${checks.brightness   ? "✓" : "✗"}
  Blur:        ${checks.blur          ? "✓" : "✗"}
  Cassette:    ${checks.cassettePresent ? "✓" : "✗"}
  Edges:       ${checks.edgesVisible  ? "✓" : "✗"}
  Corners:     ${checks.cornersInROI  ? "✓" : "✗"}
  Orientation: ${checks.orientationOK ? "✓" : "✗"}
  LH confirmed:${checks.lhConfirmed   ? "✓" : (checks.lhConfirmed === false ? "✗" : "?")}
  C visible:   ${checks.cVisible      ? "✓" : "✗"}
  R visible:   ${checks.rVisible      ? "✓" : "✗"}
  T visible:   ${checks.tVisible      ? "✓" : "✗"}

<b>CRT Detail</b>
${(() => {
  const d = window._crtDiag || {};
  const ri = window._rightInkDiag;
  const fmt = (l) => d[l] ? `  ${l}: contrast=${d[l].bestContrast} @ ${(d[l].frac*100).toFixed(1)}%` : `  ${l}: ?`;
  return [fmt('C'), fmt('R'), fmt('T'), `  RightInk: ${ri != null ? ri.toFixed(4) : '?'}`].join('\n');
})()}

<b>Capture Pipeline</b>
  Status: ${diag.apiStatus}
  Result: ${diag.evalStatus}
  Blob:   ${diag.blobSize > 0 ? (diag.blobSize/1024).toFixed(1)+"KB" : "—"}
  ${diag.lastError ? "⚠ "+diag.lastError.substring(0,30) : ""}

<b>Test Mode</b>: ${currentTest}
<small>D key / triple-tap logo to toggle</small>`;
}

// ═══════════════════════════════════════════════════════
//  IMAGE UTILITIES
// ═══════════════════════════════════════════════════════

/** Average luminance of raw RGBA data */
function avgLum(data, step) {
  if (!data || data.length === 0) return 128;
  const s = step * 4 || 32;
  let sum = 0, n = 0;
  for (let i = 0; i < data.length; i += s) {
    sum += (data[i] + data[i+1] + data[i+2]) / 3;
    n++;
  }
  return n > 0 ? sum / n : 128;
}

/** Luminance variance of raw RGBA data */
function lumVar(data, mean, step) {
  if (!data || data.length === 0) return 999;
  const s = step * 4 || 32;
  let sum = 0, n = 0;
  for (let i = 0; i < data.length; i += s) {
    const lum = (data[i] + data[i+1] + data[i+2]) / 3;
    sum += (lum - mean) * (lum - mean);
    n++;
  }
  return n > 0 ? sum / n : 999;
}

/**
 * Read a region from the overlayCanvas.
 * x, y, w, h are in CAMERA pixel coordinates
 * (overlayCanvas is always drawn at video.videoWidth x video.videoHeight).
 */
function readRegion(x, y, w, h) {
  const cx = Math.max(0, Math.round(x));
  const cy = Math.max(0, Math.round(y));
  const cw = Math.max(1, Math.round(w));
  const ch = Math.max(1, Math.round(h));
  if (cx + cw > overlayCanvas.width || cy + ch > overlayCanvas.height) return null;
  try {
    return overlayCanvas.getContext("2d").getImageData(cx, cy, cw, ch).data;
  } catch (e) {
    return null;
  }
}

/**
 * Map scan-area CSS coordinates to camera pixel coordinates.
 *
 * The scan-area element and the video element are co-located (video fills scan-area).
 * video uses object-fit:cover, which scales/crops the camera stream.
 *
 * Camera pixels visible in the display:
 *   scale = max(scanAreaW / camW, scanAreaH / camH)
 *   visibleCamW = scanAreaW / scale
 *   visibleCamH = scanAreaH / scale
 *   offsetX = (camW - visibleCamW) / 2  ← pixels cropped from left
 *   offsetY = (camH - visibleCamH) / 2  ← pixels cropped from top
 *
 * To convert scan-area CSS pixel (px, py) to camera pixel (cx, cy):
 *   cx = offsetX + px / scale
 *   cy = offsetY + py / scale
 */
function getCoverMap() {
  const area  = document.getElementById("scan-area");
  const dispW = area.offsetWidth;
  const dispH = area.offsetHeight;
  const camW  = video.videoWidth;
  const camH  = video.videoHeight;

  if (!camW || !camH || !dispW || !dispH) return null;

  const scale    = Math.max(dispW / camW, dispH / camH);
  const offsetX  = (camW - dispW / scale) / 2;
  const offsetY  = (camH - dispH / scale) / 2;

  return { scale, offsetX, offsetY, dispW, dispH, camW, camH };
}

function cssToCam(map, px, py) {
  return {
    x: Math.max(0, Math.min(map.camW - 1, Math.round(map.offsetX + px / map.scale))),
    y: Math.max(0, Math.min(map.camH - 1, Math.round(map.offsetY + py / map.scale))),
  };
}

function cssRegionToCam(map, px, py, pw, ph) {
  const tl = cssToCam(map, px,      py);
  const br = cssToCam(map, px + pw, py + ph);
  return {
    x: tl.x, y: tl.y,
    w: Math.max(1, br.x - tl.x),
    h: Math.max(1, br.y - tl.y),
  };
}

// ═══════════════════════════════════════════════════════
//  CAMERA
// ═══════════════════════════════════════════════════════

async function startCamera() {
  notify("Starting camera…", 2);
  if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_INITIALIZING");

  // Pre-warm: ping backend health AND pre-load validator templates in parallel.
  // Both are fire-and-forget — capture will not wait for them.
  // Templates load independently of the camera; camera runs while templates load.
  Promise.all([
    fetch(`${API_BASE}/health`, { method: "GET" })
      .then(r => console.log(`[WakeUp] Backend: ${r.status}`))
      .catch(e => console.log(`[WakeUp] Backend not ready: ${e.message}`)),
    // Trigger explicit template state machine (not just loadTemplate).
    typeof initTemplates === "function"
      ? initTemplates()
          .then(state => console.log(`[WakeUp] Templates: ${state}`))
          .catch(() => {})
      : Promise.resolve(),
  ]);

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" },
        width:  { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    video.srcObject = stream;
    video.onloadedmetadata = () => {
      video.play().then(() => {
        diag.camW  = video.videoWidth;
        diag.camH  = video.videoHeight;
        diag.dispW = document.getElementById("scan-area").offsetWidth;
        diag.dispH = document.getElementById("scan-area").offsetHeight;
        console.log(`[Camera] ✓ ${diag.camW}x${diag.camH} → display ${diag.dispW}x${diag.dispH}`);
        const m = getCoverMap();
        if (m) console.log(`[Camera] Cover: scale=${m.scale.toFixed(3)} offsetX=${m.offsetX.toFixed(1)} offsetY=${m.offsetY.toFixed(1)}`);
        notify("Camera ready", 1.5);
        if (typeof updateScannerStatus === "function") updateScannerStatus("NO_CASSETTE");
        tick();
      }).catch(err => {
        console.error("[Camera] play() failed:", err);
        notify("Camera play failed — try refreshing", 4);
        if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_UNAVAILABLE");
      });
    };
    video.onerror = (e) => {
      console.error("[Camera] video error:", e);
      notify("Camera error — please refresh", 4);
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_UNAVAILABLE");
    };
  } catch (e) {
    console.error("[Camera] getUserMedia error:", e.name, e.message);
    if (e.name === "NotAllowedError" || e.name === "PermissionDeniedError") {
      notify("Camera permission denied — tap the camera icon in your browser bar", 6);
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_PERMISSION_DENIED");
    } else if (e.name === "NotFoundError" || e.name === "DevicesNotFoundError") {
      notify("No camera found on this device — use Gallery instead", 5);
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_UNAVAILABLE");
    } else if (e.name === "NotReadableError") {
      notify("Camera is in use by another app — close it and try again", 5);
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_UNAVAILABLE");
    } else {
      notify("Camera unavailable — use Gallery to load a photo", 4);
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAMERA_UNAVAILABLE");
    }
  }
}

// ═══════════════════════════════════════════════════════
//  MAIN LOOP
// ═══════════════════════════════════════════════════════

function tick() {
  animFrame = requestAnimationFrame(tick);
  if (resultShowing || analysing) return;
  if (photoBlob === null && frameCount % CHECK_EVERY === 0) {
    checkAlignment();
  }
  frameCount++;
  updateDiagPanel();
}

// ═══════════════════════════════════════════════════════
//  ALIGNMENT CHECK
//
//  Simplified approach matching scanner.py philosophy:
//  Only check basic image quality (brightness + blur + stability).
//  The backend ml-service handles cassette extraction and validation.
//
//  Corner pixel detection is removed because it is unreliable across
//  devices due to object-fit:cover coordinate mapping differences.
// ═══════════════════════════════════════════════════════

function checkAlignment() {
  if (photoBlob !== null) {
    setAligned(true, "Photo loaded — tap camera to analyse");
    return;
  }

  // ── 1. Camera ready ─────────────────────────────────
  if (!stream || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    setAligned(false, "Waiting for camera…");
    return;
  }

  // ── 2. Draw frame at native resolution ──────────────
  if (overlayCanvas.width !== video.videoWidth || overlayCanvas.height !== video.videoHeight) {
    overlayCanvas.width  = video.videoWidth;
    overlayCanvas.height = video.videoHeight;
  }
  ctx.drawImage(video, 0, 0);

  const map = getCoverMap();
  if (!map) { setAligned(false, "Place the cassette inside the outline"); return; }

  // ── 3. Sample the guide region (centre 60% of display) ──
  const dispW = map.dispW;
  const dispH = map.dispH;

  // Guide in CSS = 42% wide, 80% tall, centred in scan-area
  const gCssX = dispW * 0.29;
  const gCssY = dispH * 0.10;
  const gCssW = dispW * 0.42;
  const gCssH = dispH * 0.80;

  // Convert to camera pixels
  const gCam = cssRegionToCam(map, gCssX, gCssY, gCssW, gCssH);

  // Sample centre 60% of guide
  const cX = gCam.x + Math.round(gCam.w * 0.20);
  const cY = gCam.y + Math.round(gCam.h * 0.20);
  const cW = Math.round(gCam.w * 0.60);
  const cH = Math.round(gCam.h * 0.60);

  const centreData = readRegion(cX, cY, cW, cH);
  if (!centreData) {
    setAligned(false, "Place the cassette inside the outline");
    return;
  }

  const brightness = avgLum(centreData, 8);
  const blur       = lumVar(centreData, brightness, 8);

  diag.brightness = brightness;
  diag.blurScore  = blur;
  diag.hits       = hits;

  console.log(`[Check] bright=${brightness.toFixed(0)} blur=${blur.toFixed(0)} hits=${hits}/${HOLD_FRAMES}`);

  // ── 4. Brightness ───────────────────────────────────
  if (brightness < 15) {
    hits = Math.max(0, hits - 1);
    setAligned(false, "Too dark — improve lighting or enable flash");
    return;
  }
  if (brightness > 248) {
    hits = Math.max(0, hits - 1);
    setAligned(false, "Too bright — reduce direct lighting");
    return;
  }

  // ── 5. Blur ─────────────────────────────────────────
  if (blur < 10) {
    hits = Math.max(0, hits - 1);
    setAligned(false, "Too blurry — hold the camera steady");
    return;
  }

  // ── 6. Object present (not just empty background) ───
  // Check that the guide region has meaningful content —
  // at least 20% of pixels brighter than 50 (not all dark background)
  let brightCount = 0, totalCount = 0;
  for (let i = 0; i < centreData.length; i += 32) {
    if ((centreData[i] + centreData[i+1] + centreData[i+2]) / 3 > 50) brightCount++;
    totalCount++;
  }
  if (totalCount > 0 && brightCount / totalCount < 0.20) {
    hits = Math.max(0, hits - 1);
    setAligned(false, "No cassette detected — place it inside the outline");
    return;
  }

  // ── 7. Stability ─────────────────────────────────────
  hits = Math.min(hits + 1, HOLD_FRAMES + 2);
  if (hits >= HOLD_FRAMES) {
    setAligned(true, "Ready to capture");
  } else {
    setAligned(false, `Hold still… (${hits}/${HOLD_FRAMES})`);
  }
}

function setAligned(ok, hint) {
  if (!ok && scanning) stopScanLine(false);
  if (!ok && hint)     lastRejectReason = hint;

  diag.aligned = ok;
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

// ═══════════════════════════════════════════════════════
//  SCANNING LINE
// ═══════════════════════════════════════════════════════

function startScanLine() {
  if (scanning || analysing || resultShowing) return;
  scanning     = true;
  scanY        = 0;
  scanLastTime = performance.now();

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

  const areaH = document.getElementById("scan-area").offsetHeight;
  scanLineEl.style.top = `${Math.floor(scanY * areaH)}px`;

  if (scanY >= 1.0) {
    // Quick sanity check at capture moment — only brightness/blur
    if (!video.videoWidth || video.readyState < 2) {
      stopScanLine(false);
      notify("Camera lost — please try again", 3);
      return;
    }
    stopScanLine(true);
    executeCaptureAndAnalyse();
    return;
  }

  scanRAF = requestAnimationFrame(scanStep);
}

// ═══════════════════════════════════════════════════════
//  CAPTURE BUTTON
// ═══════════════════════════════════════════════════════

async function capture() {
  if (resultShowing || analysing) return;

  // STRICT GATE — camera captures require a fresh all-conditions-pass frame.
  // Gallery submissions are handled separately and run their own validation.
  if (photoBlob === null && !capturePermissionFresh()) {
    notify("⚠ " + lastRejectReason, 4);
    return;
  }

  // Gallery path
  if (photoBlob !== null) {
    await analyseGalleryPhoto();
    return;
  }

  // Camera not ready
  if (!stream) {
    notify("Camera not started — please allow camera access", 4);
    return;
  }
  if (video.readyState < 2) {
    notify("Camera is still loading — please wait", 3);
    return;
  }
  if (!video.videoWidth || !video.videoHeight) {
    notify("Camera not ready — please wait a moment", 3);
    return;
  }

  // Not aligned — show exact reason from latest check
  if (!aligned) {
    notify("⚠ " + lastRejectReason, 4);
    return;
  }

  // Aligned — start or restart scan line
  if (scanning) {
    stopScanLine(false);
    setTimeout(() => startScanLine(), 200);
  } else {
    startScanLine();
  }
}

// ═══════════════════════════════════════════════════════
//  EXECUTE CAPTURE AND ANALYSE
//  Validation gate: validateCapturedImage() MUST pass before
//  sendToBackend() is ever called.
// ═══════════════════════════════════════════════════════

// Max upload dimensions — the backend resizes to 100×400 internally.
// Sending at >800px wide only wastes bandwidth; lines are still readable at 800px.
const MAX_UPLOAD_PX = 800;

// ── ANALYSIS PROGRESS, CANCEL / RETRY / RETAKE SUPPORT ──────────────────────
// Elapsed-time thresholds are provisional UX values, not processing claims.
const ANALYSIS_WAIT_THRESHOLDS_MS = { first: 5000, second: 15000, third: 30000 };
let activeAnalysisController = null;
let analysisProgressTimer    = null;
let analysisStageReached      = 0;
let analysisStartedAt         = 0;

function ensureAnalysisChrome() {
  if (!document.getElementById("analysis-elapsed")) {
    const elapsed = document.createElement("div");
    elapsed.id = "analysis-elapsed";
    elapsed.className = "analysis-elapsed";
    elapsed.setAttribute("aria-live", "off");
    analysingOverlay.appendChild(elapsed);
  }
  if (!document.getElementById("btn-analysis-cancel")) {
    const cancel = document.createElement("button");
    cancel.id = "btn-analysis-cancel";
    cancel.className = "analysis-cancel-btn";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => cancelAnalysis());
    analysingOverlay.appendChild(cancel);
  }
}

function startAnalysisProgress(scanId) {
  analysisStageReached = 0;
  analysisStartedAt = Date.now();
  ensureAnalysisChrome();
  const elapsedEl = document.getElementById("analysis-elapsed");
  if (analysisProgressTimer) clearInterval(analysisProgressTimer);
  analysisProgressTimer = setInterval(() => {
    if (!analysing) { stopAnalysisProgress(); return; }
    const secs = Math.floor((Date.now() - analysisStartedAt) / 1000);
    if (elapsedEl) elapsedEl.textContent = `${secs}s`;
    if (analysisStageReached < 1 && secs * 1000 >= ANALYSIS_WAIT_THRESHOLDS_MS.first) {
      analysisStageReached = 1;
      if (typeof updateScannerStatus === "function") updateScannerStatus("ANALYSIS_WAIT_5S", { scanId });
    } else if (analysisStageReached < 2 && secs * 1000 >= ANALYSIS_WAIT_THRESHOLDS_MS.second) {
      analysisStageReached = 2;
      if (typeof updateScannerStatus === "function") updateScannerStatus("ANALYSIS_WAIT_15S", { scanId });
    } else if (analysisStageReached < 3 && secs * 1000 >= ANALYSIS_WAIT_THRESHOLDS_MS.third) {
      analysisStageReached = 3;
      if (typeof updateScannerStatus === "function") updateScannerStatus("ANALYSIS_WAIT_30S", { scanId });
    }
  }, 1000);
}

function stopAnalysisProgress() {
  if (analysisProgressTimer) { clearInterval(analysisProgressTimer); analysisProgressTimer = null; }
  const elapsedEl = document.getElementById("analysis-elapsed");
  if (elapsedEl) elapsedEl.textContent = "";
}

function cancelAnalysis() {
  if (!analysing) return;
  if (activeAnalysisController) { try { activeAnalysisController.abort(); } catch (e) {} }
  stopAnalysisProgress();
  analysing        = false;
  diag.capturing   = false;
  diag.apiStatus   = "cancelled";
  analysingOverlay.classList.remove("show");
  setShutterLoading(false);
  window.__cycleIQActiveScanId = null;
  if (typeof updateScannerStatus === "function") updateScannerStatus("ANALYSIS_CANCELLED");
  notify("Analysis cancelled", 3);
}

async function retryAnalysis() {
  const blob = window.__cycleIQLastValidatedBlob;
  if (!blob) {
    notify("No captured image to retry — please retake the photo", 4);
    return;
  }
  if (analysing) return;                    // duplicate request prevention
  const scanId = Math.random().toString(36).slice(2, 8).toUpperCase();
  window.__cycleIQActiveScanId = scanId;
  analysing = true;
  analysingOverlay.classList.add("show");
  setShutterLoading(true);
  if (typeof updateScannerStatus === "function") updateScannerStatus("UPLOADING", { scanId });
  startAnalysisProgress(scanId);
  try {
    const result = await sendToBackend(blob, currentTest, scanId);
    if (result && result.__stale) return;    // late response from a cancelled scan
    saveResult(currentTest, result);
    showResult(result);
    if (typeof updateScannerStatus === "function") updateScannerStatus("RESULT_READY", { scanId });
  } catch (e) {
    handleApiError(e);
  } finally {
    analysing = false;
    analysingOverlay.classList.remove("show");
    setShutterLoading(false);
    stopAnalysisProgress();
  }
}

function retakeCapture() {
  hideResult();
  clearGalleryPreview();
  window.__cycleIQLastValidatedBlob = null;
  window.__cycleIQActiveScanId = null;
  if (typeof resetScannerState === "function") resetScannerState();
  if (typeof updateScannerStatus === "function") updateScannerStatus("NO_CASSETTE");
}

// Suggested-action bridge used by the event manager's contextual buttons.
window.__cycleiqActions = {
  retry:           retryAnalysis,
  retake:          retakeCapture,
  cancel:          cancelAnalysis,
  help:            showHelp,
  retryCamera:     startCamera,
  toggleFlash:     toggleFlash,
  viewResult:      () => {},
  retryTemplates:  () => {
    if (typeof retryTemplates === "function") {
      retryTemplates().then(state => {
        console.log(`[App] Template retry result: ${state}`);
        if (typeof updateScannerStatus === "function") {
          updateScannerStatus(state === "READY" ? "NO_CASSETTE" : "TEMPLATES_FAILED");
        }
      });
    }
  },
};

async function executeCaptureAndAnalyse() {
  if (analysing) return;

  // STRICT GATE — even programmatic invocations must pass the permission
  // freshness check; CSS/button state alone is never trusted.
  if (photoBlob === null && !capturePermissionFresh()) {
    notify("⚠ " + lastRejectReason, 4);
    return;
  }

  if (!stream || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    notify("Camera lost — please restart", 3);
    return;
  }

  // Unique scan ID for log correlation with backend
  const scanId = Math.random().toString(36).slice(2, 8).toUpperCase();
  window.__cycleIQActiveScanId = scanId;

  if (typeof updateScannerStatus === "function") updateScannerStatus("CAPTURING", { scanId });
  startAnalysisProgress(scanId);

  analysing       = true;
  diag.capturing  = true;
  diag.blobSize   = 0;
  diag.apiStatus  = "capturing…";
  diag.evalStatus = "—";
  diag.lastError  = "";

  analysingOverlay.classList.add("show");
  analysingLabel.textContent = "Capturing image…";
  setShutterLoading(true);

  const t0 = performance.now();

  try {
    // ── STEP 1: Freeze frame ───────────────────────────
    const W = video.videoWidth;
    const H = video.videoHeight;

    const captureCanvas = document.createElement("canvas");
    captureCanvas.width  = W;
    captureCanvas.height = H;
    captureCanvas.getContext("2d").drawImage(video, 0, 0, W, H);

    const t1 = performance.now();
    console.log(`[${scanId}] CAPTURE  frame=${W}x${H}  t=${Math.round(t1-t0)}ms`);
    if (typeof updateScannerStatus === "function") updateScannerStatus("IMAGE_CAPTURED", { scanId });

    // ── STEP 2: Verify frame is not empty ──────────────
    const sampleData = captureCanvas.getContext("2d").getImageData(
      Math.floor(W * 0.3), Math.floor(H * 0.3),
      Math.floor(W * 0.4), Math.floor(H * 0.4)
    ).data;
    const frameBrightness = avgLum(sampleData, 8);

    // STRICT GATE — captured frame must match the validated preview frame.
    // A large luminance delta means the scene changed between validation and
    // capture (movement, lighting change, cassette removed).
    const lastValidLum = window.__cycleIQLastValidLum;
    if (typeof lastValidLum === "number"
        && Math.abs(frameBrightness - lastValidLum) > 40) {
      analysingOverlay.classList.remove("show");
      stopAnalysisProgress();
      notify("Cassette moved — validation no longer valid. Hold still and try again.", 4);
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAPTURE_VALIDATION_FAILED", { scanId });
      return;
    }

    if (frameBrightness < 5) {
      analysingOverlay.classList.remove("show");
      stopAnalysisProgress();
      if (typeof updateScannerStatus === "function") updateScannerStatus("CAPTURE_FAILED", { scanId });
      notify("Captured frame is black — please try again", 3);
      return;
    }

    // ── STEP 3: Validation gate ────────────────────────
    analysingLabel.textContent = "Validating image…";
    diag.apiStatus = "validating…";
    if (typeof updateScannerStatus === "function") updateScannerStatus("CAPTURE_VALIDATING", { scanId });

    const validation = await validateCapturedImage(captureCanvas, currentTest);
    const t3 = performance.now();
    console.log(`[${scanId}] VALIDATE accepted=${validation.accepted} code=${validation.rejectionCode} t=${Math.round(t3-t1)}ms`);
    diag.apiStatus = validation.accepted ? "validation ✓" : `rejected: ${validation.rejectionCode}`;

    if (!validation.accepted) {
      analysingOverlay.classList.remove("show");
      stopAnalysisProgress();
      window.__cycleIQActiveScanId = null;
      notify(validation.rejectionReason, 5);
      hits = 0;
      setAligned(false, validation.rejectionReason);
      if (typeof updateScannerStatus === "function")
        updateScannerStatus("CAPTURE_VALIDATION_FAILED",
          { scanId, message: `${validation.rejectionReason}` });
      return;
    }

    // ── STEP 4: Resize and encode to JPEG ──────────────
    // Downscale to MAX_UPLOAD_PX on the longest side before encoding.
    // The backend resizes to 100×400 immediately — sending 1280px wastes bandwidth.
    analysingLabel.textContent = "Image captured ✓  Preparing analysis…";
    diag.apiStatus = "encoding…";
    if (typeof updateScannerStatus === "function") updateScannerStatus("IMAGE_PREPROCESSING", { scanId });

    const uploadCanvas = (() => {
      const scale = Math.min(1.0, MAX_UPLOAD_PX / Math.max(W, H));
      if (scale >= 1.0) return captureCanvas;   // already small enough
      const uc = document.createElement("canvas");
      uc.width  = Math.round(W * scale);
      uc.height = Math.round(H * scale);
      uc.getContext("2d").drawImage(captureCanvas, 0, 0, uc.width, uc.height);
      return uc;
    })();

    const blob = await new Promise((resolve, reject) => {
      uploadCanvas.toBlob(b => {
        if (!b)                reject(new Error("toBlob returned null"));
        else if (b.size < 500) reject(new Error(`Blob too small: ${b.size} bytes`));
        else                   resolve(b);
      }, "image/jpeg", 0.88);   // 0.88 quality — still crisp for line reading
    });

    diag.blobSize = blob.size;
    window.__cycleIQLastValidatedBlob = blob;   // enables Retry without recapture
    const t4 = performance.now();
    console.log(`[${scanId}] ENCODE  ${uploadCanvas.width}x${uploadCanvas.height}  ${(blob.size/1024).toFixed(0)}KB  t=${Math.round(t4-t3)}ms`);

    // ── STEP 5: Send to backend ─────────────────────────
    analysingLabel.textContent = `Analysing ${currentTest} test…`;
    diag.apiStatus = "sending…";
    if (typeof updateScannerStatus === "function") updateScannerStatus("UPLOADING", { scanId });

    await new Promise(r => setTimeout(r, 40));   // let UI repaint

    // Single backend response: show the honest general "Analysing" stage only.
    if (typeof updateScannerStatus === "function") updateScannerStatus("BACKEND_PROCESSING", { scanId });

    const result = await sendToBackend(blob, currentTest, scanId);
    if (result && result.__stale) return;   // late response from a cancelled/newer scan
    const t5 = performance.now();
    console.log(`[${scanId}] BACKEND  result=${result.test_result}  level=${result.hormone_level}  t=${Math.round(t5-t4)}ms  total=${Math.round(t5-t0)}ms`);

    diag.apiStatus  = "✓ received";
    diag.evalStatus = result.test_result || "?";

    // ── STEP 6: Store and display ──────────────────────
    saveResult(currentTest, result);
    analysingOverlay.classList.remove("show");
    showResult(result);

    console.log(`[${scanId}] RENDER  total=${Math.round(performance.now()-t0)}ms`);

  } catch (e) {
    console.error(`[${scanId}] ERROR  ${e.message}`);
    diag.lastError  = e.message;
    diag.apiStatus  = "✗ error";
    diag.evalStatus = "✗";
    handleApiError(e);
  } finally {
    analysing       = false;
    diag.capturing  = false;
    analysingOverlay.classList.remove("show");
    setShutterLoading(false);
    stopAnalysisProgress();
    window.__cycleIQActiveScanId = null;
  }
}

async function analyseGalleryPhoto() {
  analysing       = true;
  diag.capturing  = true;
  diag.apiStatus  = "validating…";
  diag.evalStatus = "—";

  analysingOverlay.classList.add("show");
  analysingLabel.textContent = "Checking photo…";
  setShutterLoading(true);

  try {
    // Draw gallery image to a canvas for validation
    const img = document.getElementById("gallery-preview");
    let galleryCanvas = null;

    if (img && img.complete && img.naturalWidth > 0) {
      galleryCanvas = document.createElement("canvas");
      galleryCanvas.width  = img.naturalWidth;
      galleryCanvas.height = img.naturalHeight;
      galleryCanvas.getContext("2d").drawImage(img, 0, 0);
    } else if (img && !img.complete) {
      // BUG-015 FIX: Image not yet loaded — wait for it before continuing.
      await new Promise((resolve, reject) => {
        const tid = setTimeout(() => reject(new Error("Gallery image load timeout")), 8000);
        img.onload = () => { clearTimeout(tid); resolve(); };
        img.onerror = () => { clearTimeout(tid); reject(new Error("Gallery image failed to load")); };
      });
      if (img.naturalWidth > 0) {
        galleryCanvas = document.createElement("canvas");
        galleryCanvas.width  = img.naturalWidth;
        galleryCanvas.height = img.naturalHeight;
        galleryCanvas.getContext("2d").drawImage(img, 0, 0);
      }
    }

    // BUG-015 FIX: Require a valid canvas before proceeding. Without one the
    // image cannot be validated and must NOT be sent to the backend.
    if (!galleryCanvas) {
      notify("Gallery image could not be read. Please try another photo.", 5);
      if (typeof updateScannerStatus === "function")
        updateScannerStatus("CAPTURE_FAILED");
      return;
    }

    // Run validation gate on gallery image
    analysingLabel.textContent = "Validating image…";
    const validation = await validateCapturedImage(galleryCanvas, currentTest);

    console.log(`[Gallery] Validation: accepted=${validation.accepted} code=${validation.rejectionCode}`);
    diag.apiStatus = validation.accepted ? "validation ✓" : `rejected: ${validation.rejectionCode}`;

    if (!validation.accepted) {
      notify(validation.rejectionReason, 5);
      if (typeof updateScannerStatus === "function")
        updateScannerStatus("CAPTURE_VALIDATION_FAILED",
          { message: validation.rejectionReason });
      return;
    }

    analysingLabel.textContent = "Analysing…";
    diag.apiStatus = "sending…";
    const result = await sendToBackend(photoBlob, currentTest);
    diag.blobSize   = photoBlob.size;
    diag.apiStatus  = "✓ received";
    diag.evalStatus = result.test_result;
    saveResult(currentTest, result);
    showResult(result);
  } catch (e) {
    diag.lastError = e.message;
    diag.apiStatus = "✗ error";
    handleApiError(e);
  } finally {
    analysing       = false;
    diag.capturing  = false;
    analysingOverlay.classList.remove("show");
    setShutterLoading(false);
  }
}

// ═══════════════════════════════════════════════════════
//  BACKEND
// ═══════════════════════════════════════════════════════

async function sendToBackend(blob, hormoneType, scanId) {
  console.log(`[API] POST ${API_BASE}/analyze  type=${hormoneType}  size=${blob.size}B`);

  const form = new FormData();
  form.append("file", blob, `scan_${hormoneType.toLowerCase()}.jpg`);
  form.append("hormone_type", hormoneType);

  // ── Timeout wrapper — Render free tier cold-starts take up to 50s ──
  const TIMEOUT_MS = 60000; // 60 seconds
  const controller = new AbortController();
  activeAnalysisController = controller;
  const timeoutId  = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${API_BASE}/analyze`, {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === "AbortError") {
      console.error("[API] Request timed out after", TIMEOUT_MS / 1000, "s");
      throw new Error("TIMEOUT");
    }
    console.error("[API] Network error:", err);
    throw new Error("NETWORK_ERROR");
  }
  clearTimeout(timeoutId);

  console.log(`[API] Response: ${res.status} ${res.statusText}`);

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    console.error("[API] Error body:", body);
    throw new Error(`HTTP_${res.status}`);
  }

  const data = await res.json();
  console.log("[API] Data:", JSON.stringify(data).substring(0, 200));

  // Stale-response guard: a response that arrives after cancellation or a
  // newer scan must never render a result.
  if (scanId && window.__cycleIQActiveScanId && window.__cycleIQActiveScanId !== scanId) {
    console.warn(`[API] Ignoring stale response for scan ${scanId}`);
    return { __stale: true };
  }
  return data;
}

function handleApiError(e) {
  // Always hide overlay and stop progress first so guidance is visible.
  analysingOverlay.classList.remove("show");
  stopAnalysisProgress();
  window.__cycleIQActiveScanId = null;

  const emit = (code) => { if (typeof updateScannerStatus === "function") updateScannerStatus(code); };
  const msg  = (e && e.message) || "";

  if (msg === "TIMEOUT") {
    emit("API_TIMEOUT");
    notify("Analysis timed out — check your connection and try again. Retry uses your captured image.", 7);
  } else if (msg === "NETWORK_ERROR") {
    emit("NETWORK_OFFLINE");
    notify("No internet connection — reconnect and retry your analysis.", 6);
  } else if (msg === "HTTP_503") {
    emit("BACKEND_UNAVAILABLE");
    notify("Service temporarily unavailable — please try again shortly.", 6);
  } else if (msg.startsWith("HTTP_5")) {
    emit("BACKEND_UNAVAILABLE");
    notify(`Service error — please try again (${msg})`, 5);
  } else if (msg === "HTTP_413") {
    emit("CAPTURE_FAILED");
    notify("Captured image was too large — please retake closer to the strip.", 5);
  } else if (msg.startsWith("HTTP_4")) {
    emit("INVALID_API_RESPONSE");
    notify(`Request error — retry the analysis (${msg})`, 5);
  } else if (msg.includes("toBlob")) {
    emit("CAPTURE_FAILED");
    notify("Image capture failed — please try again.", 4);
  } else if (msg.includes("small") || msg.includes("null")) {
    emit("CAPTURE_FAILED");
    notify("Captured image was empty — please try again.", 4);
  } else {
    emit("INVALID_API_RESPONSE");
    notify("Analysis failed — retry to resubmit your captured image.", 4);
  }
}

// ═══════════════════════════════════════════════════════
//  RESULT CARD
// ═══════════════════════════════════════════════════════

function showResult(result) {
  resultShowing = true;
  resultTestLbl.textContent = `${currentTest} test result`;

  const interpretEl = document.getElementById("result-interpret");
  if (interpretEl) { interpretEl.textContent = ""; interpretEl.style.color = ""; }

  const qualityEl = document.getElementById("result-quality");
  if (qualityEl) {
    const q = result.image_quality_flag || "UNKNOWN";
    qualityEl.textContent = `Image quality: ${q}`;
    qualityEl.style.color = q === "GOOD" ? "#69f596" : "#ffc446";
  }

  // Event-driven result guidance: invalid analyses map to their true cause and
  // never render as a successful hormone reading. Wrong-type rejections map to
  // the scanner-specific message via the centralized resolver.
  const evMap = window.CYCLEIQ_BACKEND_ERROR_TO_EVENT || {};
  const resolveEvent = window.backendErrorToEvent
    ? (et) => window.backendErrorToEvent(et, currentTest)
    : (et) => evMap[et] || "INVALID_API_RESPONSE";
  if (result.test_result !== "VALID") {
    if (typeof updateScannerStatus === "function")
      updateScannerStatus(resolveEvent(result.error_type));
  } else {
    if (typeof updateScannerStatus === "function")
      updateScannerStatus("RESULT_READY");
  }

  if (result.test_result !== "VALID") {
    resultValue.textContent = "Invalid — please retake";
    resultValue.className   = "result-value invalid";
    resultValue.style.color = "";
    const msgs = {
      "IMAGE_QUALITY_FAILED":        "Image too dark, bright or blurry",
      "NO_CONTROL_LINE":             "No control line found — check the strip",
      "LINES_UNREADABLE":            "Lines could not be read — retake in better light",
      "THREE_LINE_DETECTION_FAILED": "Could not detect C, R, T lines — hold strip flat",
      "WRONG_TEST_TYPE":             "Wrong test strip for this scanner — switch scanners or use the matching strip",
      "ANALYSIS_FAILED":             "Analysis failed — please try again",
    };
    resultRange.textContent = msgs[result.error_type] || "The photo could not be analysed";
    return;
  }

  resultValue.className   = "result-value";
  resultValue.style.color = "white";
  const level = result.hormone_level;

  if (level === null || level === undefined) {
    resultValue.textContent = "Not Detected";
    resultRange.textContent = currentTest === "LH"
      ? "LH level too low to measure"
      : "FSH level too low to measure";
  } else {
    const shown = (result.hormone_range === ">80" && level >= 80)
      ? "> 80"
      : level.toFixed(1).replace(/\.0$/, "");
    resultValue.textContent = `${shown} mIU/mL`;
    resultRange.textContent = result.hormone_range
      ? `Colour band: ${result.hormone_range} mIU/mL`
      : "";

    if (interpretEl) {
      if (currentTest === "LH") {
        if      (level >= 25 && level <= 40) { interpretEl.textContent = "⚡ LH Surge — ovulation likely in 24–36 hrs"; interpretEl.style.color = "#69f596"; }
        else if (level > 40)                 { interpretEl.textContent = "⚡ High LH — ovulation may have occurred";    interpretEl.style.color = "#ffc446"; }
        else if (level >= 10)                { interpretEl.textContent = "LH rising — monitor daily";                  interpretEl.style.color = "#ffc446"; }
        else                                 { interpretEl.textContent = "LH baseline — no surge detected";            interpretEl.style.color = "rgba(255,255,255,0.6)"; }
      } else {
        if (level > 25) { interpretEl.textContent = "FSH elevated — discuss with your doctor"; interpretEl.style.color = "#ffc446"; }
        else            { interpretEl.textContent = "FSH within normal range";                 interpretEl.style.color = "rgba(255,255,255,0.6)"; }
      }
    }
  }

  resultCard.style.display = "flex";
}

function hideResult() {
  resultShowing   = false;
  resultCard.style.display = "none";
  photoBlob       = null;
  hits            = 0;
  frameCount      = 0;
  scanning        = false;
  diag.evalStatus = "—";
  if (scanRAF) { cancelAnimationFrame(scanRAF); scanRAF = null; }
  scanLineWrap.classList.remove("active", "fail");
  scanProgress.classList.remove("show", "fail-text");
  setAligned(false, "Place the cassette inside the outline");
}

// ═══════════════════════════════════════════════════════
//  RESULT STORAGE
// ═══════════════════════════════════════════════════════

function saveResult(testType, result) {
  try {
    const history = JSON.parse(localStorage.getItem("cycleiq_results") || "[]");
    history.unshift({
      id:            Date.now(),
      timestamp:     new Date().toISOString(),
      testType,
      test_result:   result.test_result,
      hormone_level: result.hormone_level,
      hormone_range: result.hormone_range,
      error_type:    result.error_type || null,
    });
    if (history.length > 50) history.length = 50;
    localStorage.setItem("cycleiq_results", JSON.stringify(history));
  } catch (e) { console.warn("[Store] Failed:", e); }
}

function getAllResults() {
  try { return JSON.parse(localStorage.getItem("cycleiq_results") || "[]"); }
  catch { return []; }
}

// ═══════════════════════════════════════════════════════
//  GALLERY
// ═══════════════════════════════════════════════════════

function openGallery() {
  if (photoBlob !== null) { hideResult(); clearGalleryPreview(); return; }
  galleryInput.click();
}

galleryInput.addEventListener("change", e => {
  const file = e.target.files[0];
  if (!file) return;
  hideResult();
  photoBlob = file;
  diag.blobSize = file.size;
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
  setAligned(true, "Photo loaded — tap camera to analyse");
  galleryInput.value = "";
});

function clearGalleryPreview() {
  const p = document.getElementById("gallery-preview");
  if (p) p.style.display = "none";
  video.style.display = "block";
  if (stream && video.paused) video.play().catch(() => {});
}

// ═══════════════════════════════════════════════════════
//  TORCH
// ═══════════════════════════════════════════════════════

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

// ═══════════════════════════════════════════════════════
//  UI HELPERS
// ═══════════════════════════════════════════════════════

function setShutterLoading(loading) {
  if (loading) {
    shutterBtn.classList.add("loading");
    shutterBtn.innerHTML = `<div class="spinner"></div>`;
  } else {
    shutterBtn.classList.remove("loading");
    shutterBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2">
        <rect x="2" y="6" width="20" height="14" rx="3"/>
        <circle cx="12" cy="13" r="3"/>
        <path d="M9 6V5a1 1 0 011-1h4a1 1 0 011 1v1"/>
      </svg>`;
  }
}

function notify(text, seconds) {
  toast.textContent = text;
  toast.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), (seconds || 2.5) * 1000);
}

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
  if (typeof resetScannerState === "function") resetScannerState();
  console.log(`[Test] Switched to ${currentTest}`);
}

function goBack() {
  if (resultShowing || photoBlob !== null) { hideResult(); clearGalleryPreview(); }
  else if (history.length > 1) history.back();
}

function showHelp() {
  document.getElementById("screen-scanner").classList.remove("active");
  document.getElementById("screen-help").classList.add("active");
}

function hideHelp() {
  document.getElementById("screen-help").classList.remove("active");
  document.getElementById("screen-scanner").classList.add("active");
}

// ═══════════════════════════════════════════════════════
//  EVENT LISTENERS
// ═══════════════════════════════════════════════════════

document.getElementById("btn-back").addEventListener("click", goBack);
document.getElementById("btn-flash").addEventListener("click", toggleFlash);
document.getElementById("btn-capture").addEventListener("click", capture);
document.getElementById("btn-gallery").addEventListener("click", openGallery);
document.getElementById("btn-help").addEventListener("click", showHelp);
document.getElementById("btn-help-back").addEventListener("click", hideHelp);
document.getElementById("btn-switch").addEventListener("click", switchTest);

resultCard.addEventListener("click", () => { retakeCapture(); });

// Result card action buttons
document.getElementById("btn-result-retake")?.addEventListener("click", (e) => {
  e.stopPropagation();
  hideResult();
  clearGalleryPreview();
});
document.getElementById("btn-result-back")?.addEventListener("click", (e) => {
  e.stopPropagation();
  hideResult();
  clearGalleryPreview();
});

document.addEventListener("keydown", e => {
  if (e.code === "Space")             { e.preventDefault(); capture(); }
  if (e.key === "t" || e.key === "T") switchTest();
  if (e.key === "Escape")             goBack();
  if (e.key === "d" || e.key === "D") {
    // D key toggles diagnostic panel
    diagPanel.style.display = diagPanel.style.display === "none" ? "block" : "none";
  }
});

window.addEventListener("resize", () => {
  const m = getCoverMap();
  if (m) console.log(`[Resize] scale=${m.scale.toFixed(3)} offsetX=${m.offsetX.toFixed(1)} offsetY=${m.offsetY.toFixed(1)}`);
});

// ═══════════════════════════════════════════════════════
//  INIT
// ═══════════════════════════════════════════════════════

updateTestUI();
startCamera();

console.log(`[CycleIQ] v4.0 started. API=${API_BASE} Test=${currentTest}`);
console.log("[CycleIQ] Press D to toggle diagnostic panel, or triple-tap the logo.");

// Public API for console debugging
window.getCycleIQResults = getAllResults;
window.getCoverMap       = getCoverMap;
window.cycleiqDiag       = () => { diagPanel.style.display = "block"; return diag; };
window.cycleiqCapture    = () => capture();
window.cycleiqSwitch     = () => switchTest();
