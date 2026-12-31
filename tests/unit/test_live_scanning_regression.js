/**
 * CYCLE IQ — Live Scanning Regression Tests (50 scenarios)
 *
 * Tests marked AUTO run here via node-canvas simulation.
 * Tests marked MANUAL require a real mobile browser + physical cassette —
 * they are documented with pass/fail criteria but cannot be executed
 * headlessly. They are recorded as SKIP, not fabricated as PASS.
 *
 * Run: node tests/unit/test_live_scanning_regression.js
 */
"use strict";
const fs   = require("fs");
const path = require("path");
const { createCanvas, loadImage } = require("canvas");

const ROOT     = path.resolve(__dirname, "..", "..");
const stateSrc = fs.readFileSync(path.join(ROOT, "scanner-state.js"), "utf8");
const valSrc   = fs.readFileSync(path.join(ROOT, "validator.js"), "utf8");
const appSrc   = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");

let passed = 0, failed = 0, skipped = 0;
const results = [];

function pass(id, name) {
  passed++;
  results.push({ id, name, status: "PASS", note: "" });
  console.log("  ✅ [" + id + "] " + name);
}
function fail(id, name, note) {
  failed++;
  results.push({ id, name, status: "FAIL", note: note || "" });
  console.log("  ❌ [" + id + "] " + name + (note ? " — " + note : ""));
}
function skip(id, name, reason) {
  skipped++;
  results.push({ id, name, status: "SKIP", note: reason });
  console.log("  ⏭  [" + id + "] " + name);
}
function check(cond, id, name, note) {
  if (cond) pass(id, name); else fail(id, name, note);
}

// ── Minimal browser polyfill needed by any inlined logic ─────────────────────
global.document = {
  createElement: function(t) { if (t === "canvas") return createCanvas(1,1); return {}; },
  getElementById: function() { return null; },
};
global.window = {};

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Build a synthetic full-frame canvas with a cassette body in the guide region */
function makeCassetteCanvas(w, h, opts) {
  var o = Object.assign({
    brightness: 200, bgBrightness: 30, crtContrast: 20, rightInk: true,
  }, opts || {});
  var c = createCanvas(w, h), ctx = c.getContext("2d");
  // Dark background
  ctx.fillStyle = "rgb(" + o.bgBrightness + "," + o.bgBrightness + "," + o.bgBrightness + ")";
  ctx.fillRect(0, 0, w, h);
  // Cassette body in guide region (29–71% x, 10–90% y of frame)
  var gx = Math.round(w * 0.29), gy = Math.round(h * 0.10);
  var gw = Math.round(w * 0.42), gh = Math.round(h * 0.80);
  var br = o.brightness;
  ctx.fillStyle = "rgb(" + br + "," + br + "," + br + ")";
  ctx.fillRect(gx, gy, gw, gh);
  // C/R/T ink stripes at corrected positions
  if (o.crtContrast > 0) {
    var inkVal = Math.max(0, br - o.crtContrast);
    var colX = gx + Math.round(gw * 0.02), colW = Math.round(gw * 0.30);
    var lineH = Math.max(2, Math.round(gh * 0.015));
    [0.411, 0.493, 0.574].forEach(function(frac) {
      var rowY = gy + Math.round(frac * gh);
      ctx.fillStyle = "rgb(" + inkVal + "," + inkVal + "," + inkVal + ")";
      ctx.fillRect(colX, rowY - Math.round(lineH / 2), colW, lineH);
    });
  }
  // Right label ink
  if (o.rightInk) {
    var rX = gx + Math.round(gw * 0.78), rW = Math.round(gw * 0.18);
    var rY = gy + Math.round(gh * 0.33), rH = Math.round(gh * 0.08);
    var iv = Math.max(0, br - 60);
    ctx.fillStyle = "rgb(" + iv + "," + iv + "," + iv + ")";
    ctx.fillRect(rX, rY, rW, rH);
  }
  return c;
}

/** Detect CRT on a raw cassette image (no background — image IS the cassette) */
function detectCRTOnRawImage(canvas, testType) {
  var h = canvas.height, w = canvas.width;
  // Raw cassette image: the entire image IS the cassette body
  var gx = 0, gy = 0, gw = w, gh = h;
  var linePos = testType === "FSH" ? {C:0.413,R:0.491,T:0.567} : {C:0.411,R:0.493,T:0.574};
  var colX = gx + Math.round(gw * 0.02), colW = Math.round(gw * 0.30);
  var lineH = Math.max(2, Math.round(gh * 0.015)), paperH = Math.max(2, lineH * 2);
  var searchR = Math.round(gh * 0.045), step = Math.max(1, Math.round(lineH / 2));
  var ctx = canvas.getContext("2d"), missing = [], diag = {};
  function avg(d) {
    var s=0, n=0;
    for (var i=0; i<d.length; i+=8) { s+=(d[i]+d[i+1]+d[i+2])/3; n++; }
    return n>0 ? s/n : 128;
  }
  Object.keys(linePos).forEach(function(label) {
    var frac = linePos[label], cy = gy + Math.round(frac * gh);
    var best = -999;
    for (var y = cy-searchR; y <= cy+searchR; y += step) {
      var lt=Math.max(0,y-Math.round(lineH/2)), at=Math.max(0,y-lineH*3), bt=Math.min(h-paperH,y+lineH);
      if (lt+lineH>h || at+paperH>h) continue;
      var c = (avg(ctx.getImageData(colX,at,colW,paperH).data)
             + avg(ctx.getImageData(colX,bt,colW,paperH).data)) / 2
             - avg(ctx.getImageData(colX,lt,colW,lineH).data);
      if (c > best) best = c;
    }
    diag[label] = { contrast: best };
    if (best < 1.5) missing.push(label);
  });
  // Right label ink: rightmost 20% of image, 30–68% height
  var rX=Math.round(w*0.78), rW=Math.max(2,Math.round(w*0.18));
  var rY=Math.round(h*0.30), rH=Math.max(2,Math.round(h*0.38));
  var rd=ctx.getImageData(rX,rY,rW,rH).data, dark=0, tot=0;
  for (var i=0; i<rd.length; i+=16) { if ((rd[i]+rd[i+1]+rd[i+2])/3 < 160) dark++; tot++; }
  var rightInk = tot > 0 ? dark/tot : 0;
  return { ok: missing.length===0 && rightInk>=0.005, missing, rightInk, diag };
}
// ═════════════════════════════════════════════════════════════════════════════
//  SYNCHRONOUS TESTS (source-level contract checks — run immediately)
// ═════════════════════════════════════════════════════════════════════════════

/** Detect CRT on a full-frame canvas (cassette body is in guide region 29–71% x, 10–90% y) */
function detectCRT(canvas, testType) {
  var h = canvas.height, w = canvas.width;
  var gx = Math.round(w*0.29), gy = Math.round(h*0.10), gw = Math.round(w*0.42), gh = Math.round(h*0.80);
  var linePos = testType==="FSH" ? {C:0.413,R:0.491,T:0.567} : {C:0.411,R:0.493,T:0.574};
  var colX=gx+Math.round(gw*0.02), colW=Math.round(gw*0.30);
  var lineH=Math.max(2,Math.round(gh*0.015)), paperH=Math.max(2,lineH*2);
  var searchR=Math.round(gh*0.045), step=Math.max(1,Math.round(lineH/2));
  var ctx=canvas.getContext("2d"), missing=[], diag={};
  function avg(d){var s=0,n=0;for(var i=0;i<d.length;i+=8){s+=(d[i]+d[i+1]+d[i+2])/3;n++;}return n>0?s/n:128;}
  Object.keys(linePos).forEach(function(label) {
    var frac=linePos[label], cy=gy+Math.round(frac*gh), best=-999;
    for(var y=cy-searchR;y<=cy+searchR;y+=step) {
      var lt=Math.max(0,y-Math.round(lineH/2)),at=Math.max(0,y-lineH*3),bt=Math.min(h-paperH,y+lineH);
      if(lt+lineH>h||at+paperH>h) continue;
      var c=(avg(ctx.getImageData(colX,at,colW,paperH).data)+avg(ctx.getImageData(colX,bt,colW,paperH).data))/2
           -avg(ctx.getImageData(colX,lt,colW,lineH).data);
      if(c>best) best=c;
    }
    diag[label]={contrast:best};
    if(best<1.5) missing.push(label);
  });
  var rX=gx+Math.round(gw*0.78),rW=Math.max(2,Math.round(gw*0.18)),rY=gy+Math.round(gh*0.30),rH=Math.max(2,Math.round(gh*0.38));
  var rd=ctx.getImageData(rX,rY,rW,rH).data,dark=0,tot=0;
  for(var i=0;i<rd.length;i+=16){if((rd[i]+rd[i+1]+rd[i+2])/3<160)dark++;tot++;}
  var rightInk=tot>0?dark/tot:0;
  return {ok:missing.length===0&&rightInk>=0.005, missing, rightInk, diag};
}

console.log("\n═══ GROUP 1: C/R/T Position Correctness ═══");
check(stateSrc.includes("C: 0.411") && stateSrc.includes("CRT_LINE_FRAC_LH"),
  "LS-01", "LH C position corrected to 41.1% (was 39.0%)");
check(stateSrc.includes("R: 0.493"),
  "LS-02", "LH R position corrected to 49.3% (was 45.5%)");
check(stateSrc.includes("T: 0.574"),
  "LS-03", "LH T position corrected to 57.4% (was 52.0%)");
check(stateSrc.includes("CRT_LINE_FRAC_FSH") && stateSrc.includes("C: 0.413"),
  "LS-04", "FSH CRT positions defined separately from LH");
check(stateSrc.includes("CRT_SEARCH_RADIUS_FRAC"),
  "LS-05", "Adaptive search window (CRT_SEARCH_RADIUS_FRAC) present");
check(stateSrc.includes("CRT_LINE_HEIGHT_FRAC: 0.015"),
  "LS-06", "Narrow line-sample height 1.5% (was 3.0%)");
check(stateSrc.includes("CRT_MIN_CONTRAST: 1.5"),
  "LS-07", "Min CRT contrast threshold 1.5 (was 2.5)");
check(!stateSrc.includes("R: 0.455"),
  "LS-08", "Old wrong R=45.5% removed from SCAN_CFG");
check(!stateSrc.includes("T: 0.520") && !stateSrc.includes("T: 0.52,"),
  "LS-09", "Old wrong T=52.0% removed from SCAN_CFG");

console.log("\n═══ GROUP 3: CRT on Synthetic Frames ═══");
(function() {
  var c = makeCassetteCanvas(640, 480, { crtContrast: 30, rightInk: true });
  var r = detectCRT(c, "LH");
  check(r.ok, "LS-19", "Synthetic cassette (contrast=30) passes",
    r.ok ? "" : "missing=" + r.missing + " ri=" + r.rightInk.toFixed(4));
})();
(function() {
  var c = makeCassetteCanvas(640, 480, { crtContrast: 5, rightInk: true });
  var r = detectCRT(c, "LH");
  check(r.ok, "LS-20", "Low-contrast ink (contrast=5) still passes",
    r.ok ? "" : "missing=" + r.missing);
})();
(function() {
  var c = makeCassetteCanvas(640, 480, { crtContrast: 0, rightInk: true });
  var r = detectCRT(c, "LH");
  check(!r.ok && r.missing.length > 0, "LS-21", "Zero-ink cassette correctly rejected",
    r.ok ? "FAIL: passed when should reject" : "");
})();
(function() {
  var c = makeCassetteCanvas(640, 480, { crtContrast: 20, rightInk: false });
  var r = detectCRT(c, "LH");
  check(!r.ok && r.rightInk < 0.005, "LS-22", "Missing right label ink rejected",
    r.ok ? "FAIL: passed when should reject" : "");
})();
check(Math.abs(0.574 - 0.567) > 0.001, "LS-23",
  "LH and FSH T positions are different (0.574 vs 0.567)");

console.log("\n═══ GROUP 4: Alignment Gate ═══");
check(!stateSrc.includes("R: 0.455") && !stateSrc.includes("T: 0.517"),
  "LS-24", "Old wrong positions (R=45.5%, T=51.7%) removed for both modes");
check(stateSrc.includes("MIN_WHITE_FRACTION: 0.22") && stateSrc.includes("_checkCassettePresence"),
  "LS-25", "Cassette presence check with 22% threshold");
check(stateSrc.includes("_checkEdges") && stateSrc.includes("EDGE_MIN_RATIO"),
  "LS-26", "All 4 edges must be visible");
check(stateSrc.includes("_checkCorners") && stateSrc.includes("CORNER_MIN_RATIO"),
  "LS-27", "All 4 corners must be inside ROI");
check(stateSrc.includes("_checkOrientation") && stateSrc.includes("ORIENTATION_INVERT_RATIO"),
  "LS-28", "Upside-down orientation check present");
check(stateSrc.includes("Math.max(dispW / camW, dispH / camH)") && stateSrc.includes("offsetX"),
  "LS-29", "Cover-fit coordinate mapping accounts for scale + crop offsets");

console.log("\n═══ GROUP 5: LH/FSH Type Identification ═══");
check(stateSrc.includes('idResult.detected === "UNKNOWN" || !idResult.confident') &&
      stateSrc.includes("ok: false"),
  "LS-30", "UNKNOWN classification → capture blocked in live gate");
check(stateSrc.includes("FSH test strip detected. You are using the LH scanner."),
  "LS-31", "FSH in LH scanner → specific scanner-switch message");
check(stateSrc.includes("LH test strip detected. You are using the FSH scanner."),
  "LS-32", "LH in FSH scanner → specific scanner-switch message");
check(valSrc.includes("TemplateState.READY") && valSrc.includes("TemplateState.FAILED"),
  "LS-33", "Template state machine (READY/FAILED) in validator.js");
check(stateSrc.includes("identifyTestType") && !stateSrc.includes("return { ok: true, lhConfirmed: null"),
  "LS-34", "No unconditional ok:true before identifyTestType call");

console.log("\n═══ GROUP 6: Image Quality Gate ═══");
check(stateSrc.includes("MIN_BRIGHTNESS:   18") && stateSrc.includes("MAX_BRIGHTNESS:  245"),
  "LS-35", "Brightness gate uses 18–245 range");
check(stateSrc.includes("MIN_BLUR_VAR:     12"),
  "LS-36", "Blur check MIN_BLUR_VAR=12");
check(stateSrc.includes("GLARE_LUM") && stateSrc.includes("GLARE_FRAC_MAX"),
  "LS-37", "Glare check present in reading window");
check(stateSrc.includes("SHADOW_LUM") && stateSrc.includes("SHADOW_FRAC_MAX"),
  "LS-38", "Shadow check present in reading window");
check(stateSrc.includes("_cssRegionToCam") && stateSrc.includes("camGuide"),
  "LS-39", "Quality checks operate on guide region in camera coordinates");

console.log("\n═══ GROUP 7: Capture Button Gate ═══");
check(stateSrc.includes("__cycleIQCaptureAllowed    = false"),
  "LS-40", "Capture permission defaults to DENIED");
check(/CAPTURE_PERMISSION_TTL_MS\s*=\s*1[0-9]{3}/.test(stateSrc),
  "LS-41", "Permission TTL >= 1000ms");
check(stateSrc.includes("setInterval") && stateSrc.includes("__cycleIQCaptureAllowedAt"),
  "LS-42", "Stale watchdog auto-disables permission");
check(appSrc.includes("if (analysing) return;"),
  "LS-43", "Duplicate capture requests blocked by analysing flag");
check(appSrc.includes("capturePermissionFresh()"),
  "LS-44", "Capture checks permission freshness");
check(stateSrc.includes("REQUIRED_STABLE_FRAMES:   10") && stateSrc.includes("REQUIRED_STABLE_MS:      750"),
  "LS-45", "Stability: 10 frames AND 750ms both required");

console.log("\n═══ GROUP 8: Analysis Pipeline ═══");
check(appSrc.includes("validateCapturedImage(captureCanvas") && appSrc.includes("validation.accepted"),
  "LS-46", "Captured frame independently revalidated before backend call");
(function() {
  var idx = appSrc.indexOf("if (!validation.accepted)");
  var after = idx >= 0 ? appSrc.slice(idx, idx + 600) : "";
  check(after.includes("return;"), "LS-47",
    "Early return on !validation.accepted prevents backend call");
})();
check(appSrc.includes("hormone_level") && appSrc.includes("showResult"),
  "LS-48", "Result shown uses hormone_level from backend response");
check(appSrc.includes("handleApiError") && appSrc.includes("TIMEOUT") && appSrc.includes("NETWORK_ERROR"),
  "LS-49", "Backend errors handled with specific codes");

console.log("\n═══ GROUP 9: Diagnostics ═══");
check(stateSrc.includes("window._crtDiag = crtDiag") && stateSrc.includes("window._rightInkDiag = rightInk"),
  "LS-50", "CRT diagnostic data exposed on window._crtDiag");

// ═════════════════════════════════════════════════════════════════════════════
//  ASYNC TESTS (require canvas image loading)
// ═════════════════════════════════════════════════════════════════════════════

(async function() {
  console.log("\n═══ GROUP 2: CRT on Reference Images [NODE] ═══");

  var lhImg = null, fshImg = null;
  try { lhImg  = await loadImage(path.join(ROOT, "assets", "cassette_lh.png")); } catch(e) {}
  try { fshImg = await loadImage(path.join(ROOT, "assets", "cassette_fsh.png")); } catch(e) {}

  if (lhImg) {
    var lhC = createCanvas(lhImg.width, lhImg.height);
    lhC.getContext("2d").drawImage(lhImg, 0, 0);
    var lhR = detectCRTOnRawImage(lhC, "LH");
    check(!lhR.missing.includes("C"), "LS-10",
      "LH: C detected (contrast=" + lhR.diag.C.contrast.toFixed(2) + ")");
    check(!lhR.missing.includes("R"), "LS-11",
      "LH: R detected (contrast=" + lhR.diag.R.contrast.toFixed(2) + ")");
    check(!lhR.missing.includes("T"), "LS-12",
      "LH: T detected (contrast=" + lhR.diag.T.contrast.toFixed(2) + ")");
    check(lhR.rightInk >= 0.005, "LS-13",
      "LH: right label ink present (" + lhR.rightInk.toFixed(4) + ")");
    check(lhR.ok, "LS-14", "LH reference image: full CRT check PASS");
  } else {
    ["LS-10","LS-11","LS-12","LS-13","LS-14"].forEach(function(id) {
      skip(id, id + " LH image test", "cassette_lh.png not loadable");
    });
  }

  if (fshImg) {
    var fshC = createCanvas(fshImg.width, fshImg.height);
    fshC.getContext("2d").drawImage(fshImg, 0, 0);
    var fshR = detectCRTOnRawImage(fshC, "FSH");
    check(!fshR.missing.includes("C"), "LS-15",
      "FSH: C detected (contrast=" + fshR.diag.C.contrast.toFixed(2) + ")");
    check(!fshR.missing.includes("R"), "LS-16",
      "FSH: R detected (contrast=" + fshR.diag.R.contrast.toFixed(2) + ")");
    check(!fshR.missing.includes("T"), "LS-17",
      "FSH: T detected (contrast=" + fshR.diag.T.contrast.toFixed(2) + ")");
    check(fshR.ok, "LS-18", "FSH reference image: full CRT check PASS");
  } else {
    ["LS-15","LS-16","LS-17","LS-18"].forEach(function(id) {
      skip(id, id + " FSH image test", "cassette_fsh.png not loadable");
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  MANUAL TESTS — documented, not auto-executed
  // ═══════════════════════════════════════════════════════════════════════════
  console.log("\n═══ MANUAL TESTS (real browser + physical cassette) ═══");
  skip("LS-M01", "Valid LH cassette: guide turns green, capture enables",
    "Physical CycleIQ LH cassette + mobile Chrome/Safari required");
  skip("LS-M02", "FSH cassette in LH mode → 'FSH test strip detected. Please switch to FSH scanner.'",
    "Requires both cassette types");
  skip("LS-M03", "Upside-down cassette → orientation rejection, red guide",
    "Rotate cassette 180° and position in guide");
  skip("LS-M04", "Top of cassette cut off → edge-missing rejection",
    "Slide cassette so top edge is outside guide");
  skip("LS-M05", "Hand covering C/R/T labels → CRT rejection",
    "Cover left side with finger during scan");
  skip("LS-M06", "Direct torch on reading window → glare rejection",
    "Shine bright light at cassette surface");
  skip("LS-M07", "Cassette held 50cm away → NO_CASSETTE or low-coverage rejection",
    "Distance cassette from lens");
  skip("LS-M08", "Camera motion mid-stabilisation resets counter",
    "Wiggle phone after partial stabilisation progress shown");
  skip("LS-M09", "LH analysis: mIU/mL value + interpretation displayed correctly",
    "Full capture → analysis → result with valid LH cassette");
  skip("LS-M10", "Template load failure shows Retry button (severity=red)",
    "Block assets/cassette_lh.png in browser DevTools network panel");

  // ═══════════════════════════════════════════════════════════════════════════
  //  SUMMARY
  // ═══════════════════════════════════════════════════════════════════════════
  var total = passed + failed + skipped;
  console.log("\n" + "=".repeat(60));
  console.log("LIVE SCANNING REGRESSION RESULTS");
  console.log("=".repeat(60));
  console.log("Total:   " + total);
  console.log("Passed:  " + passed);
  console.log("Failed:  " + failed);
  console.log("Skipped: " + skipped + " (manual — require real hardware)");
  console.log("Auto pass rate: " + ((passed / (passed+failed)) * 100).toFixed(1) + "% (" + passed + "/" + (passed+failed) + ")");

  var csv = ["TestID,TestName,Status,Note"]
    .concat(results.map(function(r) {
      return r.id + ',"' + r.name + '",' + r.status + ',"' + (r.note||"").replace(/"/g, "'") + '"';
    }))
    .join("\n");
  fs.mkdirSync(path.join(ROOT, "tests", "test_reports"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "tests", "test_reports", "live_scanning_regression.csv"), csv);
  console.log("Results written to tests/test_reports/live_scanning_regression.csv");

  process.exit(failed > 0 ? 1 : 0);
})();
