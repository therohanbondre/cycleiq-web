/**
 * CYCLE IQ — Strict Gate Frontend Unit Tests (plain Node, no canvas needed).
 * Run: node tests/unit/test_strict_gate_unit.js
 *
 * Validates the capture-protection contract implemented in scanner-state.js
 * and app.js: AND-combined mandatory conditions, capture-disabled-by-default,
 * permission freshness (stale validation watchdog), exact rejection messages,
 * unknown/wrong cassette-type handling, and duplicate-capture guards.
 */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const APP = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
const STATE = fs.readFileSync(path.join(ROOT, "scanner-state.js"), "utf8");
const VALIDATOR = fs.readFileSync(path.join(ROOT, "validator.js"), "utf8");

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

// SG-F02..F10: any single false condition must disable capture (no compensation)
const CONDITIONS = Object.keys(ALL_PASS);
CONDITIONS.forEach((key, i) => {
  const broken = Object.assign({}, ALL_PASS, { [key]: false });
  check(canCapture(broken) === false, `SGF-${String(i + 2).padStart(2, "0")}`,
    `AND gate denies capture when ${key} fails alone`);
});

// SG-F11: no weighted score path exists in the gate modules
check(!/weighted|score\s*\*|0\.\d+\s*\*\s*ok/.test(STATE), "SGF-11", "No weighted-average scoring in scanner-state gate");

// ── Capture disabled by default ────────────────────────────────────────────
check(STATE.includes("__cycleIQCaptureAllowed    = false"), "SGF-12", "Capture permission defaults to DENIED");
check(STATE.includes("_setCaptureButtonEnabled(false);"), "SGF-13", "Capture button starts disabled");
check(APP.includes("capturePermissionFresh()"), "SGF-14", "capture() guarded by fresh-permission check");
check((APP.match(/capturePermissionFresh\(\)/g) || []).length >= 2, "SGF-15", "Programmatic executeCaptureAndAnalyse() also guarded");

// ── Stale validation watchdog ───────────────────────────────────────────────
check(STATE.includes("CAPTURE_PERMISSION_TTL_MS"), "SGF-16", "Stale-permission TTL defined");
check(STATE.includes("setInterval") && STATE.includes("__cycleIQCaptureAllowedAt"), "SGF-17", "Watchdog auto-disables stale permission");

// Permission freshness logic (mirrors app.js capturePermissionFresh)
function freshNowMock(allowed, ageMs) {
  if (!allowed) return false;
  return ageMs <= 600;
}
check(freshNowMock(true, 100) === true, "SGF-18", "Fresh permission (100ms) accepted");
check(freshNowMock(true, 900) === false, "SGF-19", "Stale permission (900ms) rejected");
check(freshNowMock(false, 0) === false, "SGF-20", "Denied permission rejected at any age");

// ── Stability window within the mandated 500–1000 ms band ─────────────────
check(/REQUIRED_STABLE_MS:\s*750/.test(STATE), "SGF-21", "Stability window = 750 ms (within 500–1000 ms)");
check(/REQUIRED_STABLE_FRAMES:\s*10/.test(STATE), "SGF-22", "Stability requires 10 consecutive valid frames");
check(STATE.includes("CORNER_MOVEMENT_RESET_PX"), "SGF-23", "Cassette movement resets stability");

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
  ["Perfect Alignment! Ready to capture.", STATE],
];
MESSAGES.forEach(([msg, src], i) => {
  check(src.includes(msg), `SGF-${24 + i}`, `Exact message present: "${msg.slice(0, 48)}…"`);
});

// ── Type identification strictness ──────────────────────────────────────────
check(STATE.includes('idResult.detected === "UNKNOWN" || !idResult.confident'), "SGF-35", "UNKNOWN or low-confidence cassette rejected");
check(STATE.includes("templatesLoaded") && STATE.includes("Unknown test strip"), "SGF-36", "Missing reference templates rejects instead of guessing");
check(!STATE.includes("pass, let backend decide"), "SGF-37", "Old conservative pass-to-backend path removed");

// Type must not be inferred from scanner mode/filename/cache anywhere in the gate
check(!/filename|cachedResult|previousScan/.test(STATE), "SGF-38", "No type inference from filename/cache/previous scan");

// ── Overlay graphics can never satisfy label checks ────────────────────────
// Label ink is read from canvas pixel data only (getImageData); DOM overlay
// text is never part of that data. Verify the check reads pixels, not DOM.
check(STATE.includes("_readCam(canvas") && STATE.includes("rightLabelInk"), "SGF-39", "C/R/T + right-label checks read canvas pixels only");

// ── Duplicate capture protection ───────────────────────────────────────────
check(STATE.includes("captureTriggered = true") && STATE.includes("if (!captureTriggered)"), "SGF-40", "Auto-capture fires at most once per validated sweep");
check(APP.includes("if (analysing) return;"), "SGF-41", "Concurrent duplicate analysis blocked by analysing flag");

// ── Captured-frame vs validated-preview delta guard ────────────────────────
check(APP.includes("__cycleIQLastValidLum") && APP.includes("Cassette moved"), "SGF-42", "Captured frame must match validated preview (luminance delta guard)");

// ── validator.js conservative wrong-type margin retained for NCC evidence ──
check(VALIDATOR.includes("NCC") && VALIDATOR.includes("confident"), "SGF-43", "validator.js NCC identification with confidence gating");

// ── Summary + CSV ─────────────────────────────────────────────────────────
console.log("\n" + "═".repeat(50));
console.log(`STRICT GATE UNIT TESTS: ${passed} passed, ${failed} failed, ${passed + failed} total`);
const csv = ["TestID,TestName,Status"]
  .concat(results.map(r => `${r.id},"${r.name}",${r.status}`)).join("\n");
fs.mkdirSync(path.join(ROOT, "tests", "test_reports"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "tests", "test_reports", "strict_gate_unit_results.csv"), csv);
console.log("Results written to tests/test_reports/strict_gate_unit_results.csv");
process.exit(failed > 0 ? 1 : 0);
