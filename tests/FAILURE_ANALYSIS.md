# CycleIQ Scanner — Failure Analysis

## Known Bugs Fixed During Test Development

### BUG-001: False FSH Detection (FIXED)
- **Symptom**: LH cassette classified as FSH in LH scanner
- **Root cause**: SAD template matching compared patches from different coordinate
  spaces (live camera frame with background vs. reference cassette-only images).
  SAD scores were too similar; any lighting variation flipped the classification.
- **Fix**: Replaced SAD with NCC (normalised cross-correlation, invariant to
  brightness/contrast). Added ink density and row extent votes. Increased confidence
  threshold from 0.015 to 0.04. Added conservative policy: uncertain = pass to backend.
- **Verification**: validator.js identifyTestType v3.0
- **Test IDs**: H03, H04, J001–J004

### BUG-002: Double hits Decay (FIXED)
- **Symptom**: Scanner stuck on "Hold still…" forever
- **Root cause**: Both `checkAlignment()` and `setAligned()` decremented `hits`.
- **Fix**: Only `checkAlignment()` manages hits. `setAligned()` does not touch hits.
- **Test IDs**: Alignment stability tests (PHY-01 to PHY-08)

### BUG-003: Coordinate Mismatch in Corner Detection (FIXED)
- **Symptom**: "Top-left corner not visible" even when cassette is correctly positioned
- **Root cause**: Corner pixel reads used CSS display coordinates without accounting
  for `object-fit:cover` crop offset. The guide overlay CSS position ≠ same region
  in camera pixels.
- **Fix**: Removed unreliable corner pixel checks from live alignment. Backend
  `cassette_extractor.py` does real cassette detection.
- **Test IDs**: B07–B15, J01–J10

### BUG-004: API URL Not Set (FIXED)
- **Symptom**: Capture sends to "https://your-ml-service.onrender.com" (placeholder)
- **Root cause**: `config.js` had the URL commented out.
- **Fix**: `config.js` now sets `window.CYCLEIQ_API_URL` correctly.
- **Test IDs**: INT04, INT05, INT15, INT16

## Known Remaining Limitations

### LIM-001: Type Identification Accuracy (NOT FULLY TESTABLE)
NCC-based identification has not been validated against a labeled physical cassette dataset.
Conservative policy (uncertain = pass to backend) reduces false rejections but means
wrong-type images CAN reach the backend if NCC margin < 0.06.
**Mitigation**: Backend `cassette_extractor.py` validates the strip shape; color_detector
validates C/R/T lines. Wrong-type images typically produce INVALID results.
**Required action**: Physical testing with 10+ LH and 10+ FSH cassettes.

### LIM-002: Render Cold Start (NOT TESTABLE AUTOMATICALLY)
Free Render tier sleeps after 15 minutes of inactivity.
First request after sleep takes 30–50 seconds.
**Mitigation**: "Server is waking up — wait 30s" message shown to user.

### LIM-003: iOS Safari Torch Access
iOS Safari does not allow hardware torch access via WebRTC.
CSS brightness boost is used as fallback.
**Mitigation**: Flash button boosts CSS brightness by 1.5×.

### LIM-004: Scan Line on Mobile
Scan line sweep timing (1800ms) may appear differently on slow mobile CPUs.
**Required action**: Physical device testing (PHY-01 to PHY-35).

## Tests That Require Physical Cassettes

| Test ID | Scenario | Reason |
|---|---|---|
| PHY-01 to PHY-35 | All physical camera tests | No synthetic cassette accurately replicates physical strip |
| F-tests | Real strip image analysis | Requires exact hormone levels from real strips |
| LH/FSH ID accuracy | Label recognition | NCC validation needs ground truth labels |
