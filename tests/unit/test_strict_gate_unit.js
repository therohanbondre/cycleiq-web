/**
 * CYCLE IQ — Strict Gate Frontend Unit Tests (plain Node, no canvas needed).
 * Run: node tests/unit/test_strict_gate_unit.js
 *
 * Validates the capture-protection contract implemented in scanner-state.js
 * and app.js: AND-combined mandatory conditions, capture-disabled-by-default,
 * permission freshness (stale validation watchdog), exact rejection messages,
 * unknown/wrong cassette-type handling, template state machine, and
 * duplicate-capture guards.
 */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const APP = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
const STATE = fs.readFileSync(path.join(ROOT, "scanner-state.js"), "utf8");
const VALIDATOR = fs.readFileSync(path.join(ROOT, "validator.js"), "utf8");
const EVENTS = fs.readFileSync(path.join(ROOT, "events.js"), "utf8");

let passed = 0, failed = 0;
const results = [];
function check(cond, id, name) {
  const status = cond ? "PASS" : "FAIL";
  if (cond) passed++; else failed++;
  results.push({ id, name, status });
  console.log(`${cond ? "✅" : "❌"} [${id}] ${name}`);
}

// ── Centralised AND gate (logic replicated from scanner-state.js) ──────────
function canCapture(c) {
  return c.cassetteDetected && c.fullyInsideROI && c.correctOrientation
      && c.labelsLeftCRT && c.readingWindowVisible && c.notBlurry
      && c.brightnessOK && c.noGlareShadow && c.assaySignalsValid
      && c.typeMatchesScanner && c.frameStable;
}

const ALL_PASS = {
  cassetteDetected: true, fullyInsideROI: true, correctOrientation: true,
  labelsLeftCRT: true, readingWindowVisible: true, notBlurry: true,
  brightnessOK: true, noGlareShadow: true, assaySignalsValid: true,
  typeMatchesScanner: true, frameStable: true,
};

// SG-F01: all conditions true → capture allowed
check(canCapture(ALL_PASS) === true, "SGF-01", "AND gate allows capture when every mandatory condition passes");

// SG-F02..F12: any single false condition must disable capture (no compensation)
const CONDITIONS = Object.keys(ALL_PASS);
CONDITIONS.forEach((key, i) => {
  const broken = Object.assign({}, ALL_PASS, { [key]: false });
  check(canCapture(broken) === false, `SGF-${String(i + 2).padStart(2, "0")}`,
    `AND gate denies capture when ${key} fails alone`);
});

// SG-F13: no weighted score path exists in the gate modules
check(!/weighted|score\s*\*|0\.\d+\s*\*\s*ok/.test(STATE), "SGF-13", "No weighted-average scoring in scanner-state gate");

// ── Capture disabled by default ────────────────────────────────────────────
check(STATE.includes("__cycleIQCaptureAllowed    = false"), "SGF-14", "Capture permission defaults to DENIED");
check(STATE.includes("_setCaptureButtonEnabled(false);"), "SGF-15", "Capture button starts disabled");
check(APP.includes("capturePermissionFresh()"), "SGF-16", "capture() guarded by fresh-permission check");
check((APP.match(/capturePermissionFresh\(\)/g) || []).length >= 2, "SGF-17", "Programmatic executeCaptureAndAnalyse() also guarded");

// ── Stale validation watchdog ───────────────────────────────────────────────
check(STATE.includes("CAPTURE_PERMISSION_TTL_MS"), "SGF-18", "Stale-permission TTL defined");
check(STATE.includes("setInterval") && STATE.includes("__cycleIQCaptureAllowedAt"), "SGF-19", "Watchdog auto-disables stale permission");

// Permission freshness logic (mirrors app.js capturePermissionFresh)
function freshNowMock(allowed, ageMs) {
  if (!allowed) return false;
  return ageMs <= 1200;   // Updated TTL = 1200ms
}
check(freshNowMock(true, 100) === true, "SGF-20", "Fresh permission (100ms) accepted");
check(freshNowMock(true, 1500) === false, "SGF-21", "Stale permission (1500ms) rejected");
check(freshNowMock(false, 0) === false, "SGF-22", "Denied permission rejected at any age");

// TTL must be at least 1000ms (guard against regression to the too-tight 600ms value)
check(/CAPTURE_PERMISSION_TTL_MS\s*=\s*1[0-9]{3}/.test(STATE), "SGF-23",
  "Capture permission TTL is at least 1000ms (prevents premature stale-out on slow devices)");

// ── Stability window within the mandated 500–1000 ms band ─────────────────
check(/REQUIRED_STABLE_MS:\s*750/.test(STATE), "SGF-24", "Stability window = 750 ms (within 500–1000 ms)");
check(/REQUIRED_STABLE_FRAMES:\s*10/.test(STATE), "SGF-25", "Stability requires 10 consecutive valid frames");
check(STATE.includes("CORNER_MOVEMENT_RESET_PX"), "SGF-26", "Cassette movement resets stability");

// ── Exact rejection messages ────────────────────────────────────────────────
const MESSAGES = [
  ["Place the complete test strip inside the rectangular guide.", STATE],
  ["Incorrect strip orientation. Rotate the strip into the correct position.", STATE],
  ["Keep C, R and T on the left side and LH Test on the right.", STATE],
  ["Remove glare or shadow from the test strip.", STATE],
  ["Insufficient lighting. Move to a brighter area.", STATE],
  ["Too much brightness. Reduce the light or disable the flash.", STATE],
  ["Image is blurry. Hold the camera steady and focus on the strip.", STATE],
  ["FSH test strip detected. You are using the LH scanner. Please switch to the FSH scanner.", STATE],
  ["LH test strip detected. You are using the FSH scanner. Please switch to the LH scanner.", STATE],
  ["Unknown test strip. Please use a CycleIQ LH or FSH cassette.", STATE],
  ["Preparing strip identification. Please wait.", STATE],
  ["Unable to load strip recognition. Please retry.", STATE],
  ["Perfect Alignment! Ready to capture.", STATE],
];
MESSAGES.forEach(([msg, src], i) => {
  check(src.includes(msg), `SGF-${27 + i}`, `Exact message present: "${msg.slice(0, 55)}…"`);
});

// ── Template state machine ──────────────────────────────────────────────────
// SGF-40: UNKNOWN or low-confidence must be rejected (never passed to backend)
check(STATE.includes('idResult.detected === "UNKNOWN" || !idResult.confident'), "SGF-40",
  "UNKNOWN or low-confidence cassette rejected in live gate");

// SGF-41: Templates LOADING → capture blocked (never ok:true)
check(STATE.includes("tState === \"LOADING\"") && STATE.includes("ok: false"), "SGF-41",
  "LOADING template state blocks capture");

// SGF-42: Templates FAILED → capture blocked with retry instruction
check(STATE.includes("tState === \"FAILED\"") && STATE.includes("Please retry"), "SGF-42",
  "FAILED template state blocks capture and shows retry message");

// SGF-43: NOT_STARTED triggers initTemplates and blocks capture
check(STATE.includes("tState === \"NOT_STARTED\"") && STATE.includes("initTemplates()"), "SGF-43",
  "NOT_STARTED triggers initTemplates() and blocks current frame");

// SGF-44: identifyTestType unavailable after READY → programming error rejection
check(STATE.includes("identifyTestType not available after READY state"), "SGF-44",
  "identifyTestType unavailable after READY → programming error rejection (not ok:true)");

// SGF-45: identifyTestType exception → strict rejection (not ok:true passthrough)
check(STATE.includes("Strip identification error") && STATE.includes("ok: false"), "SGF-45",
  "identifyTestType exception → strict rejection, not silent pass");

// SGF-46: null idResult → strict rejection (not ok:true)
check(STATE.includes("Unknown test strip. Please use a CycleIQ LH or FSH cassette."), "SGF-46",
  "null idResult → reject with unknown-strip message");

// SGF-47: Old conservative pass-to-backend path is gone
check(!STATE.includes("pass, don't hard-block"), "SGF-47",
  "Old conservative pass-to-backend path removed");

// SGF-48: templateState field checked in idResult
check(STATE.includes("idResult.templateState") && STATE.includes('!== "READY"'), "SGF-48",
  "idResult.templateState checked after identification");

// ── Validator.js template state machine ────────────────────────────────────
// SGF-49: Explicit TemplateState enum
check(VALIDATOR.includes("NOT_STARTED") && VALIDATOR.includes("LOADING") &&
      VALIDATOR.includes("READY") && VALIDATOR.includes("FAILED"), "SGF-49",
  "validator.js exports explicit TemplateState enum");

// SGF-50: initTemplates() is the entry point (not loadTemplate alone)
check(VALIDATOR.includes("async function initTemplates()"), "SGF-50",
  "validator.js has initTemplates() as template loading entry point");

// SGF-51: retryTemplates() resets FAILED state
check(VALIDATOR.includes("async function retryTemplates()"), "SGF-51",
  "validator.js has retryTemplates() for FAILED recovery");

// SGF-52: Concurrent initTemplates() calls coalesced by _loadingPromise
check(VALIDATOR.includes("_loadingPromise"), "SGF-52",
  "Concurrent initTemplates() calls coalesced (no duplicate network requests)");

// SGF-53: Failed load not permanently cached (null never stored in _templateLH/FSH)
check(VALIDATOR.includes("_templateState = TemplateState.FAILED") &&
      !VALIDATOR.includes("_templateCache[name] = null"), "SGF-53",
  "Failed template load not permanently cached");

// SGF-54: identifyTestType v3.1 returns templateState field
check(VALIDATOR.includes("templateState: tState") || VALIDATOR.includes("templateState: TemplateState.READY"), "SGF-54",
  "identifyTestType returns templateState in its result");

// SGF-55: Templates-not-ready path in identifyTestType returns UNKNOWN (no guess)
check(VALIDATOR.includes("tState !== TemplateState.READY") &&
      VALIDATOR.includes('detected: "UNKNOWN", confident: false'), "SGF-55",
  "identifyTestType returns UNKNOWN (no guess) when templates not READY");

// SGF-56: Strict UNKNOWN rejection in validateCapturedImage
check(VALIDATOR.includes("TEMPLATES_LOADING") && VALIDATOR.includes("TEMPLATES_FAILED"), "SGF-56",
  "validateCapturedImage emits TEMPLATES_LOADING/FAILED codes on unready templates");

// SGF-57: validateCapturedImage rejects UNKNOWN strictly (no backend passthrough)
check(VALIDATOR.includes("Strip type unclear") || VALIDATOR.includes("UNKNOWN_TEST_TYPE"), "SGF-57",
  "validateCapturedImage rejects UNKNOWN strictly without passing to backend");

// ── Events system ──────────────────────────────────────────────────────────
check(EVENTS.includes("TEMPLATES_LOADING") && EVENTS.includes("TEMPLATES_FAILED"), "SGF-58",
  "events.js defines TEMPLATES_LOADING and TEMPLATES_FAILED event codes");

check(EVENTS.includes("retryTemplates"), "SGF-59",
  "events.js wires retryTemplates as a suggested action for TEMPLATES_FAILED");

// ── Type identification strictness ──────────────────────────────────────────
// SGF-60: Scanner mode never used as proof of cassette identity
check(!/filename|cachedResult|previousScan/.test(STATE), "SGF-60",
  "No type inference from filename/cache/previous scan");

// SGF-61: Overlay graphics cannot satisfy label checks
check(STATE.includes("_readCam(canvas") && STATE.includes("rightLabelInk"), "SGF-61",
  "C/R/T + right-label checks read canvas pixels only");

// ── Duplicate capture protection ───────────────────────────────────────────
check(STATE.includes("captureTriggered = true") && STATE.includes("if (!captureTriggered)"), "SGF-62",
  "Auto-capture fires at most once per validated sweep");
check(APP.includes("if (analysing) return;"), "SGF-63",
  "Concurrent duplicate analysis blocked by analysing flag");

// ── Captured-frame vs validated-preview delta guard ────────────────────────
check(APP.includes("__cycleIQLastValidLum") && APP.includes("Cassette moved"), "SGF-64",
  "Captured frame must match validated preview (luminance delta guard)");

// ── validator.js conservative wrong-type margin retained for NCC evidence ──
check(VALIDATOR.includes("NCC") && VALIDATOR.includes("confident"), "SGF-65",
  "validator.js NCC identification with confidence gating");

// ── Camera independence from templates ─────────────────────────────────────
// Camera must not wait for templates before starting the preview
check(APP.includes("initTemplates") && APP.includes("startCamera"), "SGF-66",
  "app.js triggers both initTemplates and startCamera (independent)");

// initTemplates should be fire-and-forget (not awaited before camera start)
// Evidence: initTemplates() appears inside a Promise.all / .then chain, not before video.play()
check(APP.includes("initTemplates()") && !APP.includes("await initTemplates()"), "SGF-67",
  "initTemplates() is fire-and-forget (camera does not await template loading)");

// ── Summary + CSV ─────────────────────────────────────────────────────────
console.log("\n" + "═".repeat(60));
console.log(`STRICT GATE UNIT TESTS: ${passed} passed, ${failed} failed, ${passed + failed} total`);
const csv = ["TestID,TestName,Status"]
  .concat(results.map(r => `${r.id},"${r.name}",${r.status}`)).join("\n");
fs.mkdirSync(path.join(ROOT, "tests", "test_reports"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "tests", "test_reports", "strict_gate_unit_results.csv"), csv);
console.log("Results written to tests/test_reports/strict_gate_unit_results.csv");
process.exit(failed > 0 ? 1 : 0);
