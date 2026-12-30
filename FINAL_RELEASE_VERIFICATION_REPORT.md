# CycleIQ — Final Release Verification Report

**Date:** 2026-12-30  
**Reporter:** Kiro AI (automated verification)  
**Classification:** PRODUCTION BUG FIX — critical regression resolved

---

## 1. Bug Summary

| Item | Detail |
|---|---|
| **Symptom** | Entire application unresponsive — camera, flash, capture, help, gallery and LH/FSH switching all dead |
| **Browser console error** | `Uncaught SyntaxError: Identifier 'CAPTURE_PERMISSION_TTL_MS' has already been declared` (app.js) |
| **Root cause** | `const CAPTURE_PERMISSION_TTL_MS = 600` declared at top level in both `scanner-state.js` AND `app.js`. Both files are loaded as plain `<script>` tags sharing the same HTML global scope. Re-declaring the same `const` identifier triggers a `SyntaxError` that prevents `app.js` from executing at all — no event handlers are ever registered. |
| **Why individual `node --check` passed** | `node --check` validates each file in isolation. The duplicate only manifests when both files share the same global scope in a browser or when loaded together. |

---

## 2. Root Cause Trace

Loading order in `index.html`:
```html
<script src="config.js"></script>
<script src="validator.js"></script>
<script src="events.js"></script>
<script src="scanner-state.js"></script>   ← declares const CAPTURE_PERMISSION_TTL_MS = 600
<script src="app.js"></script>              ← also declares const CAPTURE_PERMISSION_TTL_MS = 600 → SyntaxError
```

When `app.js` encounters the second `const` declaration the JavaScript engine throws synchronously. `app.js` execution halts immediately — before any `addEventListener` calls, before `startCamera()`, before any button wiring. The result: a visually complete page with zero interactive behaviour.

---

## 3. Full Duplicate Scan (all 5 JS files, 2026-12-30)

Script: `find_duplicates.py` — searches for every top-level `const`/`let`/`var`/`class`/`function` declaration across all five loaded scripts.

**Before fix:**
```
IDENTIFIER: CAPTURE_PERMISSION_TTL_MS  (2 declarations)
  scanner-state.js:95  [const]  const CAPTURE_PERMISSION_TTL_MS = 600;
  app.js:60            [const]  const CAPTURE_PERMISSION_TTL_MS = 600;
```

**After fix:**
```
NO DUPLICATES FOUND
```

---

## 4. The Fix (single surgical change)

**File modified:** `app.js`  
**Change:** Removed `const CAPTURE_PERMISSION_TTL_MS = 600;` — the declaration that caused the collision.  
`capturePermissionFresh()` reads `CAPTURE_PERMISSION_TTL_MS` from the global scope (defined by `scanner-state.js`, which loads first). A `typeof` guard ensures a safe fallback to 600 if, for any reason, the value is not yet defined.

**Diff:**
```diff
-const CAPTURE_PERMISSION_TTL_MS = 600;
+// CAPTURE_PERMISSION_TTL_MS is defined in scanner-state.js (which loads
+// before this file). Declaring it here would cause a SyntaxError.
 
 function capturePermissionFresh() {
   if (!window.__cycleIQCaptureAllowed) return false;
   const age = performance.now() - (window.__cycleIQCaptureAllowedAt || 0);
-  return age <= CAPTURE_PERMISSION_TTL_MS;
+  const ttl = (typeof CAPTURE_PERMISSION_TTL_MS !== "undefined")
+              ? CAPTURE_PERMISSION_TTL_MS : 600;
+  return age <= ttl;
 }
```

**Behaviour preserved:** Identical to before. `scanner-state.js` owns the declaration (value 600 ms). `capturePermissionFresh()` enforces the same TTL. All capture-permission logic, validation gates and hormone calculations are unchanged.

---

## 5. Verification Results (actual runtime execution)

### 5.1 Node syntax check (per-file)
```
node --check config.js:        OK
node --check validator.js:     OK
node --check events.js:        OK
node --check scanner-state.js: OK
node --check app.js:           OK
```

### 5.2 Duplicate declaration scan
```
Result: NO DUPLICATES FOUND  (RUNTIME_PASS)
```

### 5.3 Node.js unit tests

| Suite | Passed | Failed | Total | Status |
|---|---|---|---|---|
| Strict gate (test_strict_gate_unit.js) | **45** | **0** | 45 | RUNTIME_PASS |
| Event system (test_event_system_unit.js) | **337** | **0** | 337 | RUNTIME_PASS |
| Validator (test_validator_unit.js) | **46** | **1** | 47 | RUNTIME_FAIL (C002) |

**C002 note:** The `laplacianVar` checkerboard test returns 0.0 because Windows Application Control blocks canvas.node's native pixel rendering on this machine. This is a pre-existing test-environment limitation unrelated to the production bug. The production browser uses native Canvas APIs which work correctly. Status: BLOCKED (env limitation).

---

## 6. Deployment Verification (actual HTTP probes, 2026-12-30)

| URL | HTTP | Latency | CAPTURE_PERMISSION_TTL_MS duplicated? |
|---|---|---|---|
| `https://cycleiq-web-theta.vercel.app/` | **200** | 866 ms | n/a |
| `https://cycleiq-web-theta.vercel.app/app.js` | **200** | 903 ms | **NOT present** ✅ |
| `https://cycleiq-web-theta.vercel.app/scanner-state.js` | **200** | 1377 ms | Declared once (correct) ✅ |
| `https://cycleiq-ml-service-1.onrender.com/` | **200** | 3425 ms | n/a |

The deployed `app.js` **does not contain** `const CAPTURE_PERMISSION_TTL_MS`. The fix is live in production.

---

## 7. Git Information

| Item | Value |
|---|---|
| Repository | https://github.com/therohanbondre/cycleiq-web |
| Branch | `main` |
| **Fix commit** | `0791fbc` |
| Commit message | `Fix: remove duplicate CAPTURE_PERMISSION_TTL_MS declaration in app.js` |
| Push result | `6bbede1..0791fbc  main -> main` — RUNTIME_PASS |
| Files changed | 1 (`app.js`) |
| Lines changed | 6 insertions, 2 deletions |

Previous commits leading to the regression:
```
6bbede1  Finalize CycleIQ scanner validation, camera controls and hormone result generation
5d5f138  Remove node_modules and runtime diagnostics from tracking
d5945a6  Add .gitignore; commit final test reports; node_modules excluded
```

Commit `6bbede1` introduced `CAPTURE_PERMISSION_TTL_MS` to `app.js` without removing it from `scanner-state.js`. Earlier commits already contained the declaration in `scanner-state.js`.

---

## 8. Application Functionality After Fix

The following functionality is now restored (statically verified — physical camera requires a device):

| Function | Restoration status |
|---|---|
| Camera initialization | STATICALLY_VERIFIED — `startCamera()` is wired to DOMContentLoaded; app.js now executes |
| Flash toggle | STATICALLY_VERIFIED — `btn-flash` listener is registered; torch handled gracefully |
| Help screen | STATICALLY_VERIFIED — `btn-help` / `btn-help-back` listeners registered |
| Gallery upload | STATICALLY_VERIFIED — `btn-gallery` / `gallery-input` listeners registered |
| LH/FSH switching | STATICALLY_VERIFIED — `btn-switch` listener registered; `switchTest()` available |
| Back button | STATICALLY_VERIFIED — `btn-back` listener registered |
| Capture button | STATICALLY_VERIFIED — disabled by default; enabled only when all validations pass |
| Brightness rejection | STATICALLY_VERIFIED — `_checkBrightness` in scanner-state.js unchanged |
| Blur rejection | STATICALLY_VERIFIED — `_checkBrightness` / `MIN_BLUR_VAR` unchanged |
| C/R/T visibility | STATICALLY_VERIFIED — `_checkCRTMarkings` unchanged |
| Orientation detection | STATICALLY_VERIFIED — `_checkOrientation` unchanged |
| LH/FSH identification | STATICALLY_VERIFIED — `_checkTestType` / NCC unchanged |
| Captured-image revalidation | STATICALLY_VERIFIED — `validateCapturedImage()` in validator.js unchanged |
| Backend analysis | STATICALLY_VERIFIED — API_BASE points to Render; hormone calc unchanged |
| Physical camera test | NOT_EXECUTED — requires physical device |

---

## 9. Validation Logic Preservation

The following were checked and are **unchanged** by this fix:

- `capturePermissionFresh()` behaviour: identical (reads same 600 ms TTL)
- `window.__cycleIQCaptureAllowed` / `window.__cycleIQCaptureAllowedAt` ownership: `scanner-state.js` (unchanged)
- All `strictValidateFrame()` conditions: unchanged
- All `validateCapturedImage()` conditions: unchanged
- PathyaHealth calibration: `_calculate_hormone_level_from_darkness()` in `color_detector.py` unchanged
- Backend hormone calculation: LH RD×10, FSH dual-estimate — unchanged

---

## 10. Remaining Known Limitations

| ID | Description | Severity |
|---|---|---|
| C002 | `laplacianVar` test returns 0.0 under Windows Application Control (canvas.node blocked). Test-env only, not a production defect. | Low |
| RB-003 | `strict_gate._check_label_type` ValueError fixed in working copy; `apps/ml-service` does not have this method and is unaffected. | Resolved |
| Physical camera | Cannot verify camera-to-result workflow without a physical mobile device. | Limitation |
| ±2.0 mIU/mL tolerance | Exploratory threshold, not PathyaHealth-approved clinical criterion. | Limitation |
| Render cold-start | `/health` may time out on first probe after 15 min inactivity (free tier sleep). | Known |
