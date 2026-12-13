/**
 * CYCLE IQ Web Scanner
 * Replicates scanner.py behaviour in the browser.
 * Connects to the existing FastAPI ml-service for analysis.
 *
 * All scanner.py logic (alignment hints, rejection messages,
 * result display) is preserved exactly.
 */

// ── Config ──────────────────────────────────────────────
// Set this to your deployed ml-service URL (Render / Railway / etc.)
// For local testing use: http://localhost:8000
const API_BASE = window.CYCLEIQ_API_URL || "https://your-ml-service.onrender.com";

const HOLD_FRAMES = 3;   // good frames before "Perfect Alignment"

// ── State ───────────────────────────────────────────────
let currentTest   = "LH";
let flashOn       = false;
let aligned       = false;
let hits          = 0;
let frameCount    = 0;
let analysing     = false;
let resultShowing = false;
let photoBlob     = null;   // gallery photo
let stream        = null;
let animFrame     = null;
let toastTimer    = null;

// ── DOM refs ────────────────────────────────────────────
const video          = document.getElementById("video");
const overlayCanvas  = document.getElementById("overlay-canvas");
const ctx            = overlayCanvas.getContext("2d");
const statusIcon     = document.getElementById("status-icon");
const statusTitle    = document.getElementById("status-title");
const statusSub      = document.getElementById("status-sub");
const iconCheck      = document.getElementById("icon-check");
const iconWarn       = document.getElementById("icon-warn");
const guideOutline   = document.getElementById("guide-outline");
const ghostCassette  = document.getElementById("ghost-cassette");
const ghostImg       = document.getElementById("ghost-img");
const testPill       = document.getElementById("test-pill");
const bannerSub      = document.getElementById("banner-sub");
const resultCard     = document.getElementById("result-card");
const resultValue    = document.getElementById("result-value");
const resultRange    = document.getElementById("result-range");
const resultTestLbl  = document.getElementById("result-test-label");
const shutterBtn     = document.getElementById("btn-capture");
const toast          = document.getElementById("toast");
const galleryInput   = document.getElementById("gallery-input");

// Analysing overlay (created dynamically)
const analysingOverlay = document.createElement("div");
analysingOverlay.className = "analysing-overlay";
analysingOverlay.innerHTML = `<div class="spinner"></div><span>Analysing…</span>`;
document.body.appendChild(analysingOverlay);

// ── Camera ──────────────────────────────────────────────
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

// ── Main loop ────────────────────────────────────────────
function tick() {
  animFrame = requestAnimationFrame(tick);
  if (resultShowing || analysing) return;

  // Run alignment check every 3rd frame (matches scanner.py behaviour)
  if (photoBlob === null && frameCount % 3 === 0) {
    checkAlignment();
  }
  frameCount++;
}

// ── Alignment check (mirrors scanner.py check_alignment logic) ──
function checkAlignment() {
  if (photoBlob !== null) {
    // gallery photo — always aligned
    setAligned(true, "Photo loaded: tap camera to analyse");
    return;
  }

  if (!stream || !video.videoWidth) {
    setAligned(false, "Fit the whole cassette in the outline");
    return;
  }

  // Grab a frame and do basic checks in the browser.
  // Full ML alignment (cassette extraction) runs server-side on capture.
  // Here we do the lightweight checks scanner.py runs every 3rd frame:
  //   • video is live
  //   • frame is not all-black (camera not ready)
  //   • frame is not over-exposed

  overlayCanvas.width  = video.videoWidth;
  overlayCanvas.height = video.videoHeight;
  ctx.drawImage(video, 0, 0);

  const w = overlayCanvas.width, h = overlayCanvas.height;

  // Sample the guide region centre (middle 40 % of frame)
  const sx = Math.floor(w * 0.30), sy = Math.floor(h * 0.20);
  const sw = Math.floor(w * 0.40), sh = Math.floor(h * 0.60);
  let data;
  try { data = ctx.getImageData(sx, sy, sw, sh).data; }
  catch (e) { setAligned(false, "Fit the whole cassette in the outline"); return; }

  let total = 0;
  const step = 4 * 8; // sample every 8th pixel
  let count  = 0;
  for (let i = 0; i < data.length; i += step) {
    total += (data[i] + data[i+1] + data[i+2]) / 3;
    count++;
  }
  const brightness = count > 0 ? total / count : 0;

  if (brightness < 15) {
    setAligned(false, "Too dark — improve lighting or enable flash");
    return;
  }
  if (brightness > 245) {
    setAligned(false, "Too bright — reduce lighting");
    return;
  }

  // Blur estimate via variance of luminance
  let mean = brightness, variance = 0;
  for (let i = 0; i < data.length; i += step) {
    const lum = (data[i] + data[i+1] + data[i+2]) / 3;
    variance += (lum - mean) * (lum - mean);
  }
  variance /= count;
  if (variance < 50) {
    setAligned(false, "Image too blurry — hold the camera steady");
    return;
  }

  // Passed all lightweight checks → increment hits
  hits++;
  if (hits >= HOLD_FRAMES) {
    setAligned(true, "Ready to capture");
  } else {
    setAligned(false, "Hold still…");
  }
}

function setAligned(ok, hint) {
  if (!ok) hits = 0;
  aligned = ok;

  guideOutline.classList.toggle("aligned", ok);
  ghostCassette.classList.toggle("hidden", ok);

  statusIcon.classList.toggle("ok", ok);
  iconCheck.style.display  = ok ? "block" : "none";
  iconWarn.style.display   = ok ? "none"  : "block";

  statusTitle.textContent = ok ? "Perfect Alignment!" : "Align the cassette";
  statusTitle.classList.toggle("ok", ok);
  statusSub.textContent   = hint || (ok ? "Ready to capture" : "Fit it inside the outline");
}

// ── Capture ─────────────────────────────────────────────
async function capture() {
  if (resultShowing || analysing) return;

  // If neither aligned nor gallery photo
  if (!aligned && photoBlob === null) {
    notify("Align the cassette first");
    return;
  }

  let blob;
  if (photoBlob !== null) {
    blob = photoBlob;
  } else {
    blob = await frameToBlob();
  }

  analysing = true;
  analysingOverlay.classList.add("show");
  shutterBtn.classList.add("loading");
  shutterBtn.innerHTML = `<div class="spinner"></div>`;

  try {
    const result = await analyseImage(blob, currentTest);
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

function frameToBlob() {
  return new Promise(resolve => {
    const c = document.createElement("canvas");
    c.width  = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext("2d").drawImage(video, 0, 0);
    c.toBlob(resolve, "image/jpeg", 0.92);
  });
}

// ── API call to ml-service ───────────────────────────────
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

// ── Show result (mirrors scanner.py result_card) ─────────
function showResult(result) {
  resultShowing = true;
  resultTestLbl.textContent = `${currentTest} test result`;

  if (result.test_result !== "VALID") {
    // INVALID path
    resultValue.textContent = "Invalid — please retake";
    resultValue.className   = "result-value invalid";

    const messages = {
      "IMAGE_QUALITY_FAILED": "Image too dark, bright or blurry",
      "NO_CONTROL_LINE":      "No control line found",
      "LINES_UNREADABLE":     "Lines could not be read",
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
      const shown = (result.hormone_range === ">80" && level >= 80) ? "> 80" : level.toFixed(1).replace(/\.0$/, "");
      resultValue.textContent = `${shown} mIU/mL`;
      resultRange.textContent = result.hormone_range ? `Nearest colour band: ${result.hormone_range}` : "";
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
  setAligned(false, "Fit it inside the outline");
}

// ── Gallery ──────────────────────────────────────────────
function openGallery() {
  if (photoBlob !== null) { hideResult(); return; }
  galleryInput.click();
}

galleryInput.addEventListener("change", e => {
  const file = e.target.files[0];
  if (!file) return;
  hideResult();
  photoBlob = file;
  // Show photo in video area
  const url = URL.createObjectURL(file);
  video.pause();
  video.style.display = "none";
  // Use an img element to display the photo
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

// ── Toast ────────────────────────────────────────────────
function notify(text, seconds = 2.5) {
  toast.textContent = text;
  toast.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), seconds * 1000);
}

// ── UI state helpers ─────────────────────────────────────
function updateTestUI() {
  testPill.textContent = `${currentTest} Test`;
  bannerSub.textContent = currentTest === "LH"
    ? "Keep C, R, T on the left and LH Test on the right"
    : "Keep C, R, T on the left and FSH Test on the right";
  ghostImg.src = `assets/cassette_${currentTest.toLowerCase()}.png`;
}

function toggleFlash() {
  // Browsers don't expose torch on most devices via getUserMedia constraints
  // We simulate flash by boosting the video brightness via CSS filter
  flashOn = !flashOn;
  document.getElementById("btn-flash").classList.toggle("flash-on", flashOn);
  video.style.filter = flashOn ? "brightness(1.3) contrast(1.1)" : "";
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
    // go to home / close — navigate back if possible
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

// ── Event listeners ──────────────────────────────────────
document.getElementById("btn-back").addEventListener("click", goBack);
document.getElementById("btn-flash").addEventListener("click", toggleFlash);
document.getElementById("btn-capture").addEventListener("click", capture);
document.getElementById("btn-gallery").addEventListener("click", openGallery);
document.getElementById("btn-help").addEventListener("click", showHelp);
document.getElementById("btn-help-back").addEventListener("click", hideHelp);
document.getElementById("btn-switch").addEventListener("click", switchTest);

// Tap result card to reset
resultCard.addEventListener("click", () => {
  hideResult();
  clearGalleryPreview();
});

// Keyboard shortcuts (matches scanner.py)
document.addEventListener("keydown", e => {
  if (e.code === "Space")  { e.preventDefault(); capture(); }
  if (e.key  === "t" || e.key === "T") switchTest();
  if (e.key  === "Escape") goBack();
});

// ── Init ─────────────────────────────────────────────────
updateTestUI();
startCamera();
