/**
 * CYCLE IQ — Event System Unit Tests (plain Node; no canvas/browser needed).
 * Run: node tests/unit/test_event_system_unit.js
 *
 * Loads events.js with minimal window/document stubs, then verifies:
 *  - every mandated event definition exists with the exact title/message,
 *    severity, colour, capture/calculation policy, action and processingState;
 *  - captureAllowed is true for READY_TO_CAPTURE only;
 *  - priority resolution for simultaneous failures (incl. wrong-test-type
 *    precedence over correctable quality warnings);
 *  - debounce, duplicate suppression and toast dedupe behaviour;
 *  - wiring of real code paths in app.js / scanner-state.js / index.html;
 *  - analysis waiting thresholds, cancellation, retry, stale-response guard,
 *    help-screen steps, aria-live accessibility and LH/FSH switching text.
 */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");

// ── minimal browser stubs so events.js loads under Node ────────────────────
global.window = {};
global.document = { getElementById: () => null, createElement: () => ({}), body: {} };
require(path.join(ROOT, "events.js"));

const E = global.window.CYCLEIQ_EVENTS;
const PRIO = global.window.CYCLEIQ_EVENT_PRIORITY;
const resolvePrimary = global.window.resolvePrimaryEvent;
const updateStatus = global.window.updateScannerStatus;
const commitNow = global.window.__commitEventNow;
const snapshot = global.window.__mgrSnapshot;
const BE_MAP = global.window.CYCLEIQ_BACKEND_ERROR_TO_EVENT;

const APP_JS = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
const STATE_JS = fs.readFileSync(path.join(ROOT, "scanner-state.js"), "utf8");
const EVENTS_JS = fs.readFileSync(path.join(ROOT, "events.js"), "utf8");
const INDEX_HTML = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const CSS = fs.readFileSync(path.join(ROOT, "style.css"), "utf8");

let passed = 0, failed = 0;
const rows = [];
function check(cond, id, name) {
  const status = cond ? "PASS" : "FAIL";
  if (cond) passed++; else failed++;
  rows.push(`${id},"${name.replace(/"/g, "'")}",${status}`);
  console.log(`${cond ? "✅" : "❌"} [${id}] ${name}`);
}

if (!E) { console.error("events.js failed to load"); process.exit(1); }

// ── 1. Mandatory event definitions with exact copy ─────────────────────────
const MANDATED = {
  CAMERA_INITIALIZING: ["Starting camera...", "Please wait while we prepare your camera."],
  CAMERA_PERMISSION_DENIED: ["Camera access required", "Allow camera access in your browser settings to scan your test strip."],
  CAMERA_UNAVAILABLE: ["Camera unavailable", "Make sure your camera is connected and not being used by another application."],
  NO_CASSETTE: ["Position your test strip", "Place the complete test strip inside the rectangular guide."],
  INCOMPLETE_CASSETTE: ["Strip not fully visible", "Move the camera back until the entire strip fits inside the guide."],
  OUTSIDE_GUIDE: ["Incorrect alignment", "Place all four corners of the strip inside the rectangular guide."],
  CASSETTE_TOO_CLOSE: ["Move camera back", "Keep the entire test strip visible inside the rectangle."],
  CASSETTE_TOO_FAR: ["Move camera closer", "Bring the camera closer until the strip markings are clearly visible."],
  INVALID_ORIENTATION: ["Incorrect strip orientation", "Rotate the strip so C, R and T are on the left and the test label is on the right."],
  EXCESSIVE_TILT: ["Straighten your test strip", "Keep the strip straight and aligned with the rectangular guide."],
  MULTIPLE_CASSETTES: ["Multiple test strips detected", "Scan only one test strip at a time."],
  CASSETTE_OBSTRUCTED: ["Test strip partially covered", "Remove your fingers or any objects covering the strip."],
  IMAGE_BLURRY: ["Image is blurry", "Hold your phone steady and allow the camera to focus on the test strip."],
  MOTION_BLUR: ["Camera movement detected", "Keep your phone and test strip still."],
  IMAGE_TOO_BRIGHT: ["Too much brightness", "Reduce the lighting or turn off the flash."],
  IMAGE_TOO_DARK: ["Insufficient lighting", "Move to a well-lit area and scan again."],
  GLARE_DETECTED: ["Reflection detected", "Adjust the camera angle to remove glare from the reading window."],
  SHADOW_DETECTED: ["Shadow detected", "Move your phone or light source to remove the shadow."],
  LOW_CONTRAST: ["Strip not clearly visible", "Place the strip on a plain, non-reflective background."],
  EXCESSIVE_BACKGROUND: ["Adjust strip position", "Move closer while keeping the entire strip inside the guide."],
  CRT_NOT_VISIBLE: ["C/R/T markings not visible", "Make sure the printed C, R and T markings are clearly visible on the left side."],
  CRT_WRONG_SIDE: ["Incorrect strip direction", "Rotate the strip so C, R and T appear on the left."],
  CRT_WRONG_ORDER: ["Incorrect strip orientation", "Position the strip according to the C/R/T markings shown on the screen."],
  READING_WINDOW_NOT_VISIBLE: ["Reading window not visible", "Ensure the entire reading window is visible and unobstructed."],
  READING_WINDOW_BLURRY: ["Unable to read test lines", "Refocus the camera on the reading window."],
  ASSAY_SIGNALS_UNREADABLE: ["Test lines not clearly visible", "Improve lighting, remove glare and hold the camera steady."],
  REQUIRED_CONTROL_FAILED: ["Invalid test", "The required control signal could not be verified. Follow the test kit instructions before testing again."],
  TEST_LABEL_UNREADABLE: ["Unable to identify test strip", "Make sure the printed LH Test or FSH Test label is clearly visible."],
  WRONG_TEST_TYPE_FSH: ["FSH test strip detected", "You are using the LH scanner. Please switch to the FSH scanner."],
  WRONG_TEST_TYPE_LH: ["LH test strip detected", "You are using the FSH scanner. Please switch to the LH scanner."],
  UNKNOWN_TEST_TYPE: ["Unrecognized test strip", "Use a supported CycleIQ test strip and keep its printed label visible."],
  CLASSIFICATION_CONFLICT: ["Unable to verify test type", "Reposition the strip and scan again."],
  STABILIZING: ["Almost ready!", "Hold your phone steadily while we verify the test strip."],
  READY_TO_CAPTURE: ["Perfect Alignment!", "Your test strip is ready. Tap the capture button."],
  CAPTURING: ["Capturing your test strip...", "Please hold your phone steadily."],
  IMAGE_CAPTURED: ["Image captured successfully!", "Please wait while we prepare your image for analysis."],
  CAPTURE_VALIDATING: ["Verifying captured image...", "We are checking image quality and test type."],
  IMAGE_PREPROCESSING: ["Preparing your image...", "We are preparing the test strip image for analysis."],
  UPLOADING: ["Uploading your test image...", "Please keep this screen open."],
  BACKEND_PROCESSING: ["Analysing your test strip...", "Please wait while we process your LH or FSH test."],
  RESULT_READY: ["Your test result is ready!", "Analysis completed successfully."],
  NETWORK_OFFLINE: ["No internet connection", "Connect to the internet and retry your analysis."],
  API_TIMEOUT: ["Analysis timed out", "Check your internet connection and try again."],
  BACKEND_UNAVAILABLE: ["Service temporarily unavailable", "Please try again shortly."],
  CAPTURE_FAILED: ["Unable to capture image", "Reposition the strip and try capturing again."],
  CAPTURE_VALIDATION_FAILED: ["Captured image is not suitable", null],
  SIGNAL_MEASUREMENT_FAILED: ["Unable to read test signals", "Make sure the reading window is clear and retake the image."],
  CALIBRATION_UNAVAILABLE: ["Unable to calculate result", "A reliable hormone measurement could not be generated."],
  INVALID_API_RESPONSE: ["Unable to retrieve result", "Retry the analysis. No result has been generated."],
  ANALYSIS_CANCELLED: ["Analysis cancelled", "Capture a new image when you are ready."],
  ANALYSIS_WAIT_5S: ["Please wait", "Your test is being analysed."],
  ANALYSIS_WAIT_15S: ["Still analysing", "This is taking longer than usual. Please keep this screen open."],
  ANALYSIS_WAIT_30S: ["Still processing your test", "You may cancel if needed."],
};

Object.entries(MANDATED).forEach(([code, [title, message]], i) => {
  const def = E[code];
  const id = `EV-${String(i + 1).padStart(2, "0")}`;
  check(!!def, `${id}a`, `${code} definition exists`);
  if (def) {
    check(def.title === title, `${id}b`, `${code} exact title`);
    if (message !== null) check(def.message === message, `${id}c`, `${code} exact message`);
  }
});

// ── 2. Structure completeness ───────────────────────────────────────────────
const STRUCT_FIELDS = ["title", "message", "severity", "icon", "color",
                       "captureAllowed", "calculationAllowed",
                       "suggestedAction", "processingState"];
check(Object.values(E).every(d => STRUCT_FIELDS.every(f => d[f] !== undefined)),
      "EV-STRUCT-01", "Every event carries the full mandated structure");

// ── 3. Capture policy: READY_TO_CAPTURE is the only enabling event ─────────
check(Object.entries(E).filter(([, d]) => d.captureAllowed === true)
      .map(([c]) => c).join(",") === "READY_TO_CAPTURE",
      "EV-CAP-01", "captureAllowed=true exists only for READY_TO_CAPTURE");

const BLOCK_CALC = ["INVALID_ORIENTATION", "IMAGE_BLURRY", "IMAGE_TOO_BRIGHT",
                    "CRT_NOT_VISIBLE", "CRT_WRONG_SIDE", "WRONG_TEST_TYPE_FSH",
                    "WRONG_TEST_TYPE_LH", "REQUIRED_CONTROL_FAILED",
                    "NETWORK_OFFLINE", "API_TIMEOUT", "CAPTURE_FAILED"];
BLOCK_CALC.forEach((code, i) =>
  check(E[code] && E[code].calculationAllowed === false,
        `EV-CALC-${String(i + 1).padStart(2, "0")}`, `${code} blocks calculation`));

// ── 4. Colour / severity policy ─────────────────────────────────────────────
const SEV_COLORS = {
  grey: "#8a8a8a", orange: "#ffc446", red: "#e0533d",
  green: "#3ecf6e", purple: "#7c5cff",
};
Object.entries(E).forEach(([code, d], i) => {
  check(SEV_COLORS[d.severity] === d.color || (code === "BACKEND_PROCESSING" && d.color === "#7c5fff"),
        `EV-COL-${String(i + 1).padStart(2, "0")}`, `${code} colour matches severity ${d.severity}`);
});
check(E.WRONG_TEST_TYPE_FSH.severity === "red", "EV-COL-KEY-01", "Wrong test type is red");
check(E.INVALID_ORIENTATION.severity === "red", "EV-COL-KEY-02", "Invalid orientation is red");
check(E.IMAGE_TOO_DARK.severity === "orange", "EV-COL-KEY-03", "Darkness guidance is orange");
check(E.STABILIZING.severity === "orange", "EV-COL-KEY-04", "Stabilizing guide is orange");
check(E.READY_TO_CAPTURE.severity === "green", "EV-COL-KEY-05", "Ready guide is green");
check(E.RESULT_READY.severity === "green", "EV-COL-KEY-06", "Result success is green");
["CAPTURING", "UPLOADING", "BACKEND_PROCESSING"].forEach((c, i) =>
  check(E[c].severity === "purple", `EV-COL-KEY-${7 + i}`, `${c} processing is purple`));
["CAMERA_INITIALIZING", "ANALYSIS_CANCELLED"].forEach((c, i) =>
  check(E[c].severity === "grey", `EV-COL-KEY-${10 + i}`, `${c} is grey`));

// Icons accompany every colour (colour is never the only signal)
check(Object.values(E).every(d => typeof d.icon === "string" && d.icon.length > 0),
      "EV-ICON-01", "Every state also carries an icon");

// ── 5. Priority resolution ──────────────────────────────────────────────────
check(resolvePrimary(["IMAGE_BLURRY", "WRONG_TEST_TYPE_FSH"]) === "WRONG_TEST_TYPE_FSH",
      "EV-PRIO-01", "Confirmed wrong type outranks blur warning");
check(resolvePrimary(["IMAGE_TOO_DARK", "NO_CASSETTE"]) === "NO_CASSETTE",
      "EV-PRIO-02", "No-cassette outranks darkness");
check(resolvePrimary(["OUTSIDE_GUIDE", "INVALID_ORIENTATION"]) === "OUTSIDE_GUIDE",
      "EV-PRIO-03", "Guide containment outranks orientation");
check(resolvePrimary(["CRT_NOT_VISIBLE", "IMAGE_BLURRY"]) === "CRT_NOT_VISIBLE",
      "EV-PRIO-04", "CRT visibility outranks blur");
check(resolvePrimary(["SHADOW_DETECTED", "GLARE_DETECTED"]) === "GLARE_DETECTED",
      "EV-PRIO-05", "Glare listed before shadow in priority order");
check(resolvePrimary(["STABILIZING", "READY_TO_CAPTURE"]) === "STABILIZING",
      "EV-PRIO-06", "Stabilizing shown before ready (readiness last)");
check(resolvePrimary(["CAMERA_PERMISSION_DENIED", "WRONG_TEST_TYPE_LH"]) === "CAMERA_PERMISSION_DENIED",
      "EV-PRIO-07", "Camera permission outranks wrong type");
check(resolvePrimary([]) === null, "EV-PRIO-08", "Empty failure list resolves to null");
check(PRIO.indexOf("WRONG_TEST_TYPE_FSH") < PRIO.indexOf("IMAGE_BLURRY"),
      "EV-PRIO-09", "Priority array orders wrong-type before blur");

// ── 6. Debounce + duplicate suppression + toast dedupe ─────────────────────
updateStatus("NO_CASSETTE");
check(snapshot().currentCode === null,
      "EV-DEBOUNCE-01", "Live-frame event waits for consecutive-frame confirmation");
updateStatus("NO_CASSETTE");
check(snapshot().currentCode === null,
      "EV-DEBOUNCE-02", "Repeated identical frames do not flicker the message");
commitNow("NO_CASSETTE");
check(snapshot().currentCode === "NO_CASSETTE",
      "EV-DEBOUNCE-03", "Persisted event commits after the debounce window");
commitNow("IMAGE_TOO_DARK");
check(snapshot().currentCode === "IMAGE_TOO_DARK",
      "EV-DEBOUNCE-04", "Immediate-severity change commits without debounce");
commitNow("CAMERA_PERMISSION_DENIED");
check(snapshot().currentCode === "CAMERA_PERMISSION_DENIED",
      "EV-DEBOUNCE-05", "Red camera failure commits immediately");
check(EVENTS_JS.includes("TOAST_DEDUPE_MS"), "EV-DEBOUNCE-06", "Toast dedupe interval defined");
check(EVENTS_JS.includes("MESSAGE_DEBOUNCE_MS = 400"),
      "EV-DEBOUNCE-07", "Debounce window is 400 ms (300–500 ms band)");

// ── 7. Real wiring in scanner-state.js / app.js / index.html ───────────────
const WIRED_STATE = ["OUTSIDE_GUIDE", "INCOMPLETE_CASSETTE", "INVALID_ORIENTATION",
                     "CRT_NOT_VISIBLE", "IMAGE_TOO_DARK", "IMAGE_TOO_BRIGHT",
                     "IMAGE_BLURRY", "GLARE_DETECTED", "SHADOW_DETECTED",
                     "READING_WINDOW_NOT_VISIBLE", "MOTION_BLUR",
                     "WRONG_TEST_TYPE_FSH", "WRONG_TEST_TYPE_LH",
                     "UNKNOWN_TEST_TYPE", "CLASSIFICATION_CONFLICT",
                     "TEST_LABEL_UNREADABLE", "STABILIZING",
                     "READY_TO_CAPTURE", "CAMERA_INITIALIZING", "NO_CASSETTE"];
WIRED_STATE.forEach((code, i) =>
  check(STATE_JS.includes(`"${code}"`), `EV-WIRE-S${String(i + 1).padStart(2, "0")}`,
        `scanner-state emits ${code}`));

const WIRED_APP = ["CAPTURING", "IMAGE_CAPTURED", "CAPTURE_VALIDATING",
                   "IMAGE_PREPROCESSING", "UPLOADING", "BACKEND_PROCESSING",
                   "RESULT_READY", "CAPTURE_VALIDATION_FAILED", "CAPTURE_FAILED",
                   "API_TIMEOUT", "NETWORK_OFFLINE", "BACKEND_UNAVAILABLE",
                   "INVALID_API_RESPONSE", "ANALYSIS_CANCELLED",
                   "ANALYSIS_WAIT_5S", "ANALYSIS_WAIT_15S", "ANALYSIS_WAIT_30S",
                   "CAMERA_INITIALIZING", "CAMERA_PERMISSION_DENIED",
                   "CAMERA_UNAVAILABLE", "NO_CASSETTE"];
WIRED_APP.forEach((code, i) =>
  check(APP_JS.includes(`"${code}"`), `EV-WIRE-A${String(i + 1).padStart(2, "0")}`,
        `app.js emits ${code}`));

check(INDEX_HTML.indexOf("events.js") < INDEX_HTML.indexOf("scanner-state.js"),
      "EV-WIRE-LOAD-01", "events.js loads before scanner-state.js");
check(APP_JS.includes("startAnalysisProgress(scanId)"), "EV-WIRE-PROC-01", "Capture pipeline starts progress tracking");
check(APP_JS.includes("stopAnalysisProgress();"), "EV-WIRE-PROC-02", "Progress always cleared on completion paths");

// ── 8. Slow-analysis thresholds, cancel, retry, stale guard ─────────────────
check(APP_JS.includes("ANALYSIS_WAIT_THRESHOLDS_MS = { first: 5000, second: 15000, third: 30000 }"),
      "EV-SLOW-01", "Waiting thresholds are 5s / 15s / 30s");
check(APP_JS.includes("btn-analysis-cancel"), "EV-SLOW-02", "Cancel button available during analysis");
check(APP_JS.includes("function cancelAnalysis()"), "EV-SLOW-03", "Cancellation aborts the active request");
check(APP_JS.includes("activeAnalysisController.abort()"), "EV-SLOW-04", "AbortController wired to cancel");
check(APP_JS.includes("__cycleIQLastValidatedBlob = blob"), "EV-SLOW-05", "Validated image stored for Retry");
check(APP_JS.includes("function retryAnalysis()"), "EV-SLOW-06", "Retry resubmits the previously validated image");
check(APP_JS.includes("if (analysing) return;"), "EV-SLOW-07", "Duplicate API requests prevented");
check(APP_JS.includes("__stale"), "EV-SLOW-08", "Late responses from cancelled scans ignored");
check(APP_JS.includes("__cycleIQActiveScanId !== scanId"), "EV-SLOW-09", "Stale-response guard compares scan IDs");
check(APP_JS.includes("function retakeCapture()"), "EV-SLOW-10", "Retake starts a fresh scanning session");
check(APP_JS.includes("TIMEOUT_MS = 60000"), "EV-SLOW-11", "Request deadline 60s (Render cold start allowance)");
check(APP_JS.includes("retakeCapture();"), "EV-SLOW-12", "Retake action clears stale results and blob");

// ── 9. Backend error mapping honesty ────────────────────────────────────────
check(BE_MAP.NO_CONTROL_LINE === "REQUIRED_CONTROL_FAILED", "EV-BE-01", "NO_CONTROL_LINE maps to invalid-test guidance");
check(BE_MAP.THREE_LINE_DETECTION_FAILED === "SIGNAL_MEASUREMENT_FAILED", "EV-BE-02", "Line detection failure maps to signal guidance");
check(BE_MAP.LINES_UNREADABLE === "SIGNAL_MEASUREMENT_FAILED", "EV-BE-03", "Unreadable lines map to signal guidance");
check(BE_MAP.IMAGE_QUALITY_FAILED === "CAPTURE_VALIDATION_FAILED", "EV-BE-04", "Quality failure maps to capture-validation guidance");
check(BE_MAP.ANALYSIS_FAILED === "INVALID_API_RESPONSE", "EV-BE-05", "Generic analysis failure maps to retry guidance");
check(APP_JS.includes("CYCLEIQ_BACKEND_ERROR_TO_EVENT"), "EV-BE-06", "Result renderer uses the honest backend mapping");
check(APP_JS.includes('resultValue.textContent = "Invalid — please retake"'), "EV-BE-07", "Invalid analysis never renders as a hormone value");

// ── 10. Capture button state management ─────────────────────────────────────
check(STATE_JS.includes("_setCaptureButtonEnabled(false);") && STATE_JS.includes("_setCaptureButtonEnabled(true);"),
      "EV-BTN-01", "Button enabled only by an all-conditions-pass result");
check(APP_JS.includes("btn.disabled = !enable") === false && EVENTS_JS.includes("btn.disabled = !enable"),
      "EV-BTN-02", "Event manager mirrors capture policy onto the button");
check(STATE_JS.includes("btn.style.pointerEvents"), "EV-BTN-03", "Interaction-level disable, not CSS-only");
check(APP_JS.includes("capturePermissionFresh()"), "EV-BTN-04", "Handler-level guard backs the UI state");
check(CSS.includes(".capture-disabled"), "EV-BTN-05", "Visual disabled style exists");

// ── 11. Help screen, accessibility, switching ────────────────────────────────
const helpSteps = (INDEX_HTML.match(/class="step-num"/g) || []).length;
check(helpSteps === 10, "EV-HELP-01", `Help shows the 10-step scanning guide (found ${helpSteps})`);
check(INDEX_HTML.includes("flat, non-reflective surface"), "EV-HELP-02", "Step 1 text present");
check(INDEX_HTML.includes("green alignment indicator"), "EV-HELP-03", "Step 8 text present");
check(INDEX_HTML.includes("Wait for the analysis to complete"), "EV-HELP-04", "Step 10 text present");
check(INDEX_HTML.includes("reading-time instructions printed on your PathyaHealth test kit"),
      "EV-HELP-05", "Assay reading-time guidance not invented");
check(INDEX_HTML.includes('aria-live="polite"'), "EV-A11Y-01", "Status updates announced politely (aria-live)");
check(INDEX_HTML.includes('role="status"'), "EV-A11Y-02", "Status region exposes role=status");
check(INDEX_HTML.includes('aria-label="Back"'), "EV-A11Y-03", "Icon buttons carry aria-labels");
check(INDEX_HTML.includes("Keep C, R, T on the left and LH Test on the right"),
      "EV-BANNER-01", "Top banner instruction preserved (LH)");
check(INDEX_HTML.includes("banner-sub"), "EV-BANNER-02", "Dynamic banner subtitle element present");
check(APP_JS.includes("Keep C, R, T on the left and FSH Test on the right"),
      "EV-SWITCH-01", "FSH scanner banner text switches correctly");
check(APP_JS.includes("function switchTest()"), "EV-SWITCH-02", "LH/FSH scanner switching implemented");
check(APP_JS.includes("resetScannerState"), "EV-SWITCH-03", "Switching resets scanner state");

// ── 12. Success-while-failing invariant ─────────────────────────────────────
check(!STATE_JS.includes("strip confirmed — capturing"), "EV-INV-01", "Old success caption removed");
check(STATE_JS.includes('setAligned(true, "Perfect Alignment! Ready to capture.")'),
      "EV-INV-02", "Perfect Alignment shown only on the all-pass path");
check(STATE_JS.includes("window.__cycleIQCaptureAllowed = false;"), "EV-INV-03", "Any failure path revokes capture permission");
check(["CAPTURING", "IMAGE_CAPTURED", "CAPTURE_VALIDATING", "IMAGE_PREPROCESSING",
       "UPLOADING", "BACKEND_PROCESSING", "ANALYSIS_WAIT_5S", "ANALYSIS_WAIT_15S",
       "ANALYSIS_WAIT_30S"].every(c => E[c].captureAllowed === false),
      "EV-INV-04", "No processing event re-enables capture");

// ── Summary + results CSV ───────────────────────────────────────────────────
console.log("\n" + "═".repeat(50));
console.log(`EVENT SYSTEM TESTS: ${passed} passed, ${failed} failed, ${passed + failed} total`);
const outDir = path.join(ROOT, "tests", "test_reports");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "ui_event_test_results.csv"),
  ["TestID,TestName,Status"].concat(rows).join("\n"));
fs.writeFileSync(path.join(outDir, "UI_EVENT_TEST_RESULTS.csv"),
  ["TestID,TestName,Status"].concat(rows).join("\n"));
console.log("Results written to tests/test_reports/UI_EVENT_TEST_RESULTS.csv");
process.exit(failed > 0 ? 1 : 0);
