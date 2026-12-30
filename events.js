/**
 * CYCLE IQ — Centralized Scanner Event & Message Manager  v1.0
 *
 * Single source of truth for every user-visible scanner instruction.
 * All guide colours, status icon/title/subtitle, action buttons, processing
 * labels and capture-button state flow through updateScannerStatus().
 *
 * Hard rules implemented here:
 *  - Event definitions carry the full mandated structure:
 *    eventCode, title, message, severity, icon, borderColor, captureAllowed,
 *    calculationAllowed, suggestedAction, processingState, scanId.
 *  - captureAllowed=true exists ONLY on READY_TO_CAPTURE. The strict
 *    validation gate still owns the real permission flag; this manager never
 *    enables capture on its own and immediately disables the button for any
 *    failing event (UI debouncing never delays the capture safety gate).
 *  - Message priority (Task 9) resolves simultaneous failures to the single
 *    most actionable instruction; all failures stay stored for debugging.
 *  - Duplicate messages and repeated toasts are suppressed; live-frame
 *    flicker is debounced (default 400 ms) except for immediate-severity
 *    events (camera failures, processing, red rejections).
 *  - Colours are never the only signal — every state also sets icon + text.
 */

// ── Priority order (lower rank = shown first) ──────────────────────────────
const EVENT_PRIORITY = [
  "CAMERA_PERMISSION_DENIED", "CAMERA_UNAVAILABLE",       // 1
  "NO_CASSETTE",                                          // 2
  "INCOMPLETE_CASSETTE", "OUTSIDE_GUIDE",                  // 3
  "INVALID_ORIENTATION", "CRT_WRONG_SIDE",                 // 4
  "CASSETTE_OBSTRUCTED",                                   // 5
  "CRT_NOT_VISIBLE", "TEST_LABEL_UNREADABLE",              // 6 — label validity first
  "WRONG_TEST_TYPE_FSH", "WRONG_TEST_TYPE_LH",             // 7 — wrong type outranks quality
  "REQUIRED_CONTROL_FAILED", "ASSAY_SIGNALS_UNREADABLE",
  "READING_WINDOW_NOT_VISIBLE",                            // 8
  "IMAGE_TOO_BRIGHT", "IMAGE_TOO_DARK", "GLARE_DETECTED", "SHADOW_DETECTED", // 9
  "IMAGE_BLURRY", "MOTION_BLUR", "READING_WINDOW_BLURRY",  // 10
  "EXCESSIVE_TILT", "CASSETTE_TOO_CLOSE", "CASSETTE_TOO_FAR",
  "LOW_CONTRAST", "EXCESSIVE_BACKGROUND", "MULTIPLE_CASSETTES",
  "CRT_WRONG_ORDER", "CLASSIFICATION_CONFLICT", "UNKNOWN_TEST_TYPE", // minor
  "CAMERA_INITIALIZING", "TEMPLATES_LOADING", "TEMPLATES_FAILED",   // grey/red init
  "STABILIZING",                                           // orange
  "CAPTURING", "IMAGE_CAPTURED", "CAPTURE_VALIDATING",
  "IMAGE_PREPROCESSING", "UPLOADING", "BACKEND_PROCESSING",
  "ANALYSIS_WAIT_5S", "ANALYSIS_WAIT_15S", "ANALYSIS_WAIT_30S",
  "ANALYSIS_CANCELLED", "RESULT_READY",                    // purple/green
  "NETWORK_OFFLINE", "API_TIMEOUT", "BACKEND_UNAVAILABLE",
  "CAPTURE_FAILED", "CAPTURE_VALIDATION_FAILED",
  "SIGNAL_MEASUREMENT_FAILED", "CALIBRATION_UNAVAILABLE",
  "INVALID_API_RESPONSE",                                   // red failures
  "READY_TO_CAPTURE",                                       // green success
];

const EVENT_DEFS = {
  // ── Camera lifecycle ──────────────────────────────────────────────────
  CAMERA_INITIALIZING:      { title: "Starting camera...",  message: "Please wait while we prepare your camera.", severity: "grey",   icon: "⏳", color: "#8a8a8a", captureAllowed: false, calculationAllowed: false, suggestedAction: null,      processingState: "CAMERA_INITIALIZING" },
  CAMERA_PERMISSION_DENIED: { title: "Camera access required", message: "Allow camera access in your browser settings to scan your test strip.", severity: "red", icon: "🚫", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "help", processingState: "CAMERA_INITIALIZING" },
  CAMERA_UNAVAILABLE:       { title: "Camera unavailable", message: "Make sure your camera is connected and not being used by another application.", severity: "red", icon: "📷", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retryCamera", processingState: "CAMERA_INITIALIZING" },

  // ── Live alignment events ─────────────────────────────────────────────
  NO_CASSETTE:          { title: "Position your test strip", message: "Place the complete test strip inside the rectangular guide.", severity: "grey", icon: "🔲", color: "#8a8a8a", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "CASSETTE_DETECTED" },
  INCOMPLETE_CASSETTE:  { title: "Strip not fully visible",  message: "Move the camera back until the entire strip fits inside the guide.", severity: "orange", icon: "🔲", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ALIGNMENT_VALIDATED" },
  OUTSIDE_GUIDE:        { title: "Incorrect alignment",      message: "Place all four corners of the strip inside the rectangular guide.", severity: "orange", icon: "📐", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ALIGNMENT_VALIDATED" },
  CASSETTE_TOO_CLOSE:   { title: "Move camera back",         message: "Keep the entire test strip visible inside the rectangle.", severity: "orange", icon: "↩️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ALIGNMENT_VALIDATED" },
  CASSETTE_TOO_FAR:     { title: "Move camera closer",       message: "Bring the camera closer until the strip markings are clearly visible.", severity: "orange", icon: "↪️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ALIGNMENT_VALIDATED" },
  INVALID_ORIENTATION:  { title: "Incorrect strip orientation", message: "Rotate the strip so C, R and T are on the left and the test label is on the right.", severity: "red", icon: "🔄", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ORIENTATION_VALIDATED" },
  EXCESSIVE_TILT:       { title: "Straighten your test strip", message: "Keep the strip straight and aligned with the rectangular guide.", severity: "orange", icon: "📏", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ORIENTATION_VALIDATED" },
  MULTIPLE_CASSETTES:   { title: "Multiple test strips detected", message: "Scan only one test strip at a time.", severity: "orange", icon: "⧉", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "CASSETTE_DETECTED" },
  CASSETTE_OBSTRUCTED:  { title: "Test strip partially covered", message: "Remove your fingers or any objects covering the strip.", severity: "orange", icon: "✋", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ALIGNMENT_VALIDATED" },
  IMAGE_BLURRY:         { title: "Image is blurry", message: "Hold your phone steady and allow the camera to focus on the test strip.", severity: "orange", icon: "🌫️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "IMAGE_QUALITY_VALIDATED" },
  MOTION_BLUR:          { title: "Camera movement detected", message: "Keep your phone and test strip still.", severity: "orange", icon: "🎬", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "IMAGE_QUALITY_VALIDATED" },
  IMAGE_TOO_BRIGHT:     { title: "Too much brightness", message: "Reduce the lighting or turn off the flash.", severity: "orange", icon: "☀️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: "toggleFlash", processingState: "IMAGE_QUALITY_VALIDATED" },
  IMAGE_TOO_DARK:       { title: "Insufficient lighting", message: "Move to a well-lit area and scan again.", severity: "orange", icon: "🌙", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: "toggleFlash", processingState: "IMAGE_QUALITY_VALIDATED" },
  GLARE_DETECTED:       { title: "Reflection detected", message: "Adjust the camera angle to remove glare from the reading window.", severity: "orange", icon: "✨", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "IMAGE_QUALITY_VALIDATED" },
  SHADOW_DETECTED:      { title: "Shadow detected", message: "Move your phone or light source to remove the shadow.", severity: "orange", icon: "🌥️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "IMAGE_QUALITY_VALIDATED" },
  LOW_CONTRAST:         { title: "Strip not clearly visible", message: "Place the strip on a plain, non-reflective background.", severity: "orange", icon: "◐", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "IMAGE_QUALITY_VALIDATED" },
  EXCESSIVE_BACKGROUND: { title: "Adjust strip position", message: "Move closer while keeping the entire strip inside the guide.", severity: "orange", icon: "🔍", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "ALIGNMENT_VALIDATED" },

  // ── C/R/T and test-type events ────────────────────────────────────────
  CRT_NOT_VISIBLE:            { title: "C/R/T markings not visible", message: "Make sure the printed C, R and T markings are clearly visible on the left side.", severity: "red", icon: "🔤", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "TEST_TYPE_VALIDATED" },
  CRT_WRONG_SIDE:             { title: "Incorrect strip direction", message: "Rotate the strip so C, R and T appear on the left.", severity: "red", icon: "🔁", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "TEST_TYPE_VALIDATED" },
  CRT_WRONG_ORDER:            { title: "Incorrect strip orientation", message: "Position the strip according to the C/R/T markings shown on the screen.", severity: "orange", icon: "↕️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "TEST_TYPE_VALIDATED" },
  READING_WINDOW_NOT_VISIBLE: { title: "Reading window not visible", message: "Ensure the entire reading window is visible and unobstructed.", severity: "red", icon: "🪟", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "READING_WINDOW_EXTRACTED" },
  READING_WINDOW_BLURRY:      { title: "Unable to read test lines", message: "Refocus the camera on the reading window.", severity: "orange", icon: "🎯", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "READING_WINDOW_EXTRACTED" },
  ASSAY_SIGNALS_UNREADABLE:   { title: "Test lines not clearly visible", message: "Improve lighting, remove glare and hold the camera steady.", severity: "red", icon: "🧪", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "SIGNAL_MEASURED" },
  REQUIRED_CONTROL_FAILED:    { title: "Invalid test", message: "The required control signal could not be verified. Follow the test kit instructions before testing again.", severity: "red", icon: "⛔", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retake", processingState: "SIGNAL_MEASURED" },
  TEST_LABEL_UNREADABLE:      { title: "Unable to identify test strip", message: "Make sure the printed LH Test or FSH Test label is clearly visible.", severity: "orange", icon: "🏷️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "TEST_TYPE_VALIDATED" },
  WRONG_TEST_TYPE_FSH:        { title: "FSH test strip detected", message: "You are using the LH scanner. Please switch to the FSH scanner.", severity: "red", icon: "🔀", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "switchTest", processingState: "TEST_TYPE_VALIDATED" },
  WRONG_TEST_TYPE_LH:        { title: "LH test strip detected", message: "You are using the FSH scanner. Please switch to the LH scanner.", severity: "red", icon: "🔀", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "switchTest", processingState: "TEST_TYPE_VALIDATED" },
  UNKNOWN_TEST_TYPE:          { title: "Unrecognized test strip", message: "Use a supported CycleIQ test strip and keep its printed label visible.", severity: "red", icon: "❓", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "TEST_TYPE_VALIDATED" },
  CLASSIFICATION_CONFLICT:    { title: "Unable to verify test type", message: "Reposition the strip and scan again.", severity: "orange", icon: "⚖️", color: "#ffc446", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "TEST_TYPE_VALIDATED" },

  // ── Alignment success ─────────────────────────────────────────────────
  STABILIZING:      { title: "Almost ready!", message: "Hold your phone steadily while we verify the test strip.", severity: "orange", icon: "🕒", color: "#ffc446", captureAllowed: false, calculationAllowed: true,  suggestedAction: null, processingState: "STABILIZING" },
  READY_TO_CAPTURE: { title: "Perfect Alignment!", message: "Your test strip is ready. Tap the capture button.", severity: "green", icon: "✓", color: "#3ecf6e", captureAllowed: true,  calculationAllowed: true,  suggestedAction: null, processingState: "READY_TO_CAPTURE" },

  // ── Post-capture processing (real stages only) ────────────────────────
  CAPTURING:           { title: "Capturing your test strip...", message: "Please hold your phone steadily.", severity: "purple", icon: "📸", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "CAPTURING" },
  IMAGE_CAPTURED:      { title: "Image captured successfully!",  message: "Please wait while we prepare your image for analysis.", severity: "purple", icon: "🖼️", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "IMAGE_CAPTURED" },
  CAPTURE_VALIDATING:  { title: "Verifying captured image...",  message: "We are checking image quality and test type.", severity: "purple", icon: "🔎", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "CAPTURE_VALIDATED" },
  IMAGE_PREPROCESSING: { title: "Preparing your image...",      message: "We are preparing the test strip image for analysis.", severity: "purple", icon: "🧾", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "IMAGE_PREPROCESSED" },
  UPLOADING:           { title: "Uploading your test image...", message: "Please keep this screen open.", severity: "purple", icon: "⬆️", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "SUBMITTING" },
  BACKEND_PROCESSING:  { title: "Analysing your test strip...",  message: "Please wait while we process your LH or FSH test.", severity: "purple", icon: "🧬", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "BACKEND_RECEIVED" },
  RESULT_READY:        { title: "Your test result is ready!",    message: "Analysis completed successfully.", severity: "green", icon: "✓", color: "#3ecf6e", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "RESULT_READY" },

  // ── Slow-analysis waiting thresholds ──────────────────────────────────
  ANALYSIS_WAIT_5S:  { title: "Please wait", message: "Your test is being analysed.", severity: "purple", icon: "⏱️", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: null, processingState: "BACKEND_RECEIVED" },
  ANALYSIS_WAIT_15S: { title: "Still analysing", message: "This is taking longer than usual. Please keep this screen open.", severity: "purple", icon: "⏱️", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: "cancel", processingState: "BACKEND_RECEIVED" },
  ANALYSIS_WAIT_30S: { title: "Still processing your test", message: "You may cancel if needed.", severity: "purple", icon: "⏳", color: "#7c5cff", captureAllowed: false, calculationAllowed: true, suggestedAction: "cancel", processingState: "BACKEND_RECEIVED" },

  // ── Backend / capture failures ────────────────────────────────────────
  NETWORK_OFFLINE:           { title: "No internet connection", message: "Connect to the internet and retry your analysis.", severity: "red", icon: "📡", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retry", processingState: "SUBMITTING" },
  API_TIMEOUT:               { title: "Analysis timed out", message: "Check your internet connection and try again.", severity: "red", icon: "⌛", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retry", processingState: "SUBMITTING" },
  BACKEND_UNAVAILABLE:       { title: "Service temporarily unavailable", message: "Please try again shortly.", severity: "red", icon: "🛠️", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retry", processingState: "BACKEND_RECEIVED" },
  CAPTURE_FAILED:            { title: "Unable to capture image", message: "Reposition the strip and try capturing again.", severity: "red", icon: "🚫", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retake", processingState: "CAPTURING" },
  CAPTURE_VALIDATION_FAILED: { title: "Captured image is not suitable", message: "The captured image did not pass validation. Follow the instruction shown and retake.", severity: "red", icon: "⚠️", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retake", processingState: "CAPTURE_VALIDATED" },
  SIGNAL_MEASUREMENT_FAILED: { title: "Unable to read test signals", message: "Make sure the reading window is clear and retake the image.", severity: "red", icon: "📉", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retake", processingState: "SIGNAL_MEASURED" },
  CALIBRATION_UNAVAILABLE:   { title: "Unable to calculate result", message: "A reliable hormone measurement could not be generated.", severity: "red", icon: "🧮", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "help", processingState: "CALIBRATION_COMPLETED" },
  INVALID_API_RESPONSE:      { title: "Unable to retrieve result", message: "Retry the analysis. No result has been generated.", severity: "red", icon: "❗", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retry", processingState: "BACKEND_VALIDATED" },
  ANALYSIS_CANCELLED:        { title: "Analysis cancelled", message: "Capture a new image when you are ready.", severity: "grey", icon: "✖️", color: "#8a8a8a", captureAllowed: false, calculationAllowed: false, suggestedAction: "retake", processingState: "IDLE" },

  // ── Template loading states ───────────────────────────────────────────
  TEMPLATES_LOADING:  { title: "Preparing strip identification", message: "Preparing strip identification. Please wait.", severity: "grey", icon: "⏳", color: "#8a8a8a", captureAllowed: false, calculationAllowed: false, suggestedAction: null, processingState: "CAMERA_INITIALIZING" },
  TEMPLATES_FAILED:   { title: "Strip recognition unavailable", message: "Unable to load strip recognition. Please retry.", severity: "red", icon: "⚠️", color: "#e0533d", captureAllowed: false, calculationAllowed: false, suggestedAction: "retryTemplates", processingState: "CAMERA_INITIALIZING" },
};

// Backend error_type -> frontend event code (keeps result screen honest).
// Keys are quoted so the backend taxonomy contract test can verify the exact
// set (tests/test_K_event_mapping.py) and the frontend unit suites grep them.
const BACKEND_ERROR_TO_EVENT = {
  "IMAGE_QUALITY_FAILED":        "CAPTURE_VALIDATION_FAILED",
  "THREE_LINE_DETECTION_FAILED": "SIGNAL_MEASUREMENT_FAILED",
  "NO_CONTROL_LINE":             "REQUIRED_CONTROL_FAILED",
  "LINES_UNREADABLE":            "SIGNAL_MEASUREMENT_FAILED",
  "ANALYSIS_FAILED":             "INVALID_API_RESPONSE",
  "CALIBRATION_UNAVAILABLE":    "CALIBRATION_UNAVAILABLE",
};

/** Resolve a backend error_type to the correct scanner-specific event code. */
function backendErrorToEvent(errorType, currentTest) {
  if (errorType === "WRONG_TEST_TYPE") {
    return currentTest === "LH" ? "WRONG_TEST_TYPE_FSH" : "WRONG_TEST_TYPE_LH";
  }
  return (window.CYCLEIQ_BACKEND_ERROR_TO_EVENT || {})[errorType] || "INVALID_API_RESPONSE";
}


// ── Manager state ──────────────────────────────────────────────────────────
const MESSAGE_DEBOUNCE_MS = 400;      // provisional 300–500 ms window
const TOAST_DEDUPE_MS     = 4000;
const mgr = {
  currentCode: null,
  currentDef: null,
  pendingCode: null,
  pendingSince: 0,
  lastToastCode: null,
  lastToastAt: 0,
  scanId: null,
  failures: [],                        // every simultaneous failure, for debug
};

function eventPriority(code) {
  const i = EVENT_PRIORITY.indexOf(code);
  return i === -1 ? EVENT_PRIORITY.length : i;
}

/** Resolve simultaneous failures to the single most actionable instruction. */
function resolvePrimaryEvent(codes) {
  if (!codes || !codes.length) return null;
  return codes.slice().sort((a, b) => eventPriority(a) - eventPriority(b))[0];
}

function recordFailures(codes) {
  mgr.failures = Array.from(new Set((codes || []).filter(Boolean)));
}

// ── DOM wiring ─────────────────────────────────────────────────────────────
function _el(id) { return document.getElementById(id); }

function _applyStatus(def, details) {
  const guide = _el("guide-outline");
  const iconCheck = _el("icon-check");
  const iconWarn  = _el("icon-warn");
  const titleEl   = _el("status-title");
  const subEl     = _el("status-sub");
  const statusBar = _el("status-bar");
  if (!titleEl || !subEl) return;

  if (guide) {
    guide.style.borderColor = def.color;
    guide.classList.remove("ev-grey", "ev-orange", "ev-red", "ev-green", "ev-purple");
    const cls = { grey: "ev-grey", orange: "ev-orange", red: "ev-red",
                  green: "ev-green", purple: "ev-purple" }[def.severity] || "ev-grey";
    guide.classList.add(cls);
  }
  if (statusBar) {
    statusBar.classList.remove("st-grey", "st-orange", "st-red", "st-green", "st-purple");
    statusBar.classList.add("st-" + (def.severity || "grey"));
  }
  if (iconCheck && iconWarn) {
    const ok = def.severity === "green";
    iconCheck.style.display = ok ? "block" : "none";
    iconWarn.style.display  = ok ? "none"  : "block";
    iconWarn.textContent    = def.icon || "!";
  }
  titleEl.textContent = def.title;
  subEl.textContent   = details && details.message ? details.message : def.message;

  // Contextual action button inside the status panel (never over the guide).
  // NOTE: the status title/sub elements must never be re-parented; earlier
  // versions moved #status-title into an unattached node, which permanently
  // removed the instruction title from the screen.
  let actionBtn = _el("status-action");
  if (def.suggestedAction) {
    if (!actionBtn) {
      actionBtn = document.createElement("button");
      actionBtn.id = "status-action";
      actionBtn.className = "status-action-btn";
      actionBtn.type = "button";
    }
    const host = _el("status-bar") || document.body;
    if (!document.getElementById("status-action")) host.appendChild(actionBtn);
    actionBtn.textContent = ACTION_LABELS[def.suggestedAction] || "Retry";
    actionBtn.onclick = () => runSuggestedAction(def.suggestedAction);
    actionBtn.style.display = "inline-block";
  } else if (actionBtn) {
    actionBtn.style.display = "none";
  }

  // Processing label inside the analysing overlay.
  const label = _el("analysing-label");
  if (label && def.processingState &&
      ["CAPTURING", "IMAGE_CAPTURED", "CAPTURE_VALIDATING", "IMAGE_PREPROCESSING",
       "UPLOADING", "BACKEND_PROCESSING", "ANALYSIS_WAIT_5S", "ANALYSIS_WAIT_15S",
       "ANALYSIS_WAIT_30S"].includes(mgr.currentCode)) {
    label.textContent = def.title;
  }

  // Capture button mirrors the event's capture policy immediately.
  const btn = _el("btn-capture");
  if (btn) {
    const enable = def.captureAllowed === true;
    btn.disabled = !enable;
    btn.classList.toggle("capture-disabled", !enable);
    btn.setAttribute("aria-disabled", String(!enable));
  }
}

const ACTION_LABELS = {
  retry: "Retry", retake: "Retake", cancel: "Cancel",
  switchTest: "Switch scanner", help: "How to scan",
  retryCamera: "Retry camera", toggleFlash: "Toggle flash",
  viewResult: "View result", retryTemplates: "Retry",
};

function runSuggestedAction(action) {
  const api = window.__cycleiqActions || {};
  if (typeof api[action] === "function") api[action]();
  else if (action === "switchTest" && typeof window.cycleiqSwitch === "function") window.cycleiqSwitch();
}

/**
 * Centralized status entry point.
 * details: { message?, scanId?, failures?: string[] }
 */
function updateScannerStatus(eventCode, details) {
  details = details || {};
  if (details.scanId) mgr.scanId = details.scanId;
  if (details.failures) recordFailures(details.failures);

  const def = EVENT_DEFS[eventCode];
  if (!def) { console.warn("[Events] Unknown event code:", eventCode); return; }

  // Duplicate suppression: same code within the debounce window is a no-op.
  const now = Date.now();
  if (mgr.currentCode === eventCode && now - (mgr.lastAppliedAt || 0) < MESSAGE_DEBOUNCE_MS) {
    return;
  }

  // Live-frame events (grey severity) are debounced until confirmed on a
  // consecutive frame; every actionable severity — red rejections, orange
  // quality guidance and purple processing states — commits immediately so a
  // real failure is never hidden by the debounce window.
  const immediate = def.severity !== "grey";
  if (!immediate) {
    if (mgr.pendingCode !== eventCode) {
      mgr.pendingCode = eventCode;
      mgr.pendingSince = now;
      return;                       // wait for consecutive-frame confirmation
    }
    if (now - mgr.pendingSince < MESSAGE_DEBOUNCE_MS) return;
  }

  mgr.pendingCode = null;
  mgr.currentCode = eventCode;
  mgr.currentDef = def;
  mgr.lastAppliedAt = now;

  try { _applyStatus(def, details); }
  catch (e) { console.warn("[Events] apply failed:", e.message); }

  // Toast only for failure/processing transitions, deduped.
  if (def.severity === "red" &&
      (mgr.lastToastCode !== eventCode || now - mgr.lastToastAt > TOAST_DEDUPE_MS)) {
    mgr.lastToastCode = eventCode;
    mgr.lastToastAt = now;
    if (typeof notify === "function") notify(def.message, 5);
  }

  if (window.diag) {
    window.diag.scanState = def.processingState;
    window.diag.lastEvent = eventCode;
  }
}

// Exports for unit tests / console debugging.
window.CYCLEIQ_EVENTS       = EVENT_DEFS;
window.CYCLEIQ_EVENT_PRIORITY = EVENT_PRIORITY;
window.resolvePrimaryEvent  = resolvePrimaryEvent;
window.eventPriority        = eventPriority;
window.updateScannerStatus  = updateScannerStatus;
window.__mgrSnapshot        = () => ({ ...mgr });
window.CYCLEIQ_BACKEND_ERROR_TO_EVENT = BACKEND_ERROR_TO_EVENT;
window.backendErrorToEvent   = backendErrorToEvent;
// Test hook: force a debounced live-frame event to commit immediately.
window.__commitEventNow = function (code, details) {
  mgr.pendingSince = Date.now() - MESSAGE_DEBOUNCE_MS - 1;
  updateScannerStatus(code, details);
};
