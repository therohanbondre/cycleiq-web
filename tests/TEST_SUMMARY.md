# CycleIQ Scanner — Test Summary

## Test Count

| Category | Total | Automated | Manual | Status |
|---|---|---|---|---|
| A: Image Quality | 20 | 20 | 0 | READY |
| B: Cassette Extraction | 15 | 15 | 0 | READY |
| C: Analyze Image API | 20 | 20 | 0 | READY |
| D: LH Calculation | 15 | 15 | 0 | READY |
| E: FSH Calculation | 10 | 10 | 0 | READY |
| F: Real Strip Images | 16 | 16 | 0 | NEEDS IMAGES |
| G: Augmented Images | 20 | 20 | 0 | NEEDS IMAGES |
| H: Cross-Identification | 20 | 20 | 0 | READY |
| I: Edge Cases | 15 | 15 | 0 | READY |
| J: Cassette Detection | 10 | 10 | 0 | READY |
| INT: API Integration | 21 | 21 | 0 | READY |
| UNIT: Frontend Validator | 40 | 40 | 0 | READY |
| PHY: Physical Camera | 35 | 0 | 35 | NOT EXECUTED |
| **TOTAL** | **257** | **222** | **35** | |

## Execution Status

| Suite | Executable Now | Requires |
|---|---|---|
| test_color_detector.py (Categories A-E, H-J) | ✅ YES | pip install pytest |
| test_color_detector.py (Categories F, G) | ⚠ PARTIAL | Real test strip images at Test Strips/ |
| test_api_endpoint.py | ✅ YES | pip install pytest httpx |
| test_validator_unit.js | ✅ YES | npm install canvas |
| Physical tests | ❌ NOT EXECUTED | Physical LH/FSH cassettes + phone |

## Mandatory Safety Gates (automated)

| Gate | Test IDs | Status |
|---|---|---|
| Zero hormone calc from invalid image | C09, C19, C20, H09 | ✅ TESTED |
| Zero fabricated results | C20, D01, D13 | ✅ TESTED |
| INVALID result has hormone_level=None | C09, H09, INT14 | ✅ TESTED |
| VALID test_result in {VALID,INVALID} | C03, INT06 | ✅ TESTED |
| model_confidence in [0,1] | C08, INT12 | ✅ TESTED |
| analysis_status valid enum | C11, INT17 | ✅ TESTED |
| error_type valid on failure | C10, INT21 | ✅ TESTED |
| No cross-calculation | H03, H04, E08, E09 | ✅ TESTED |
| Sequential requests independent | I15, INT18 | ✅ TESTED |

## LH/FSH Identification

The test-type identification is a **frontend responsibility** (validator.js).
The backend accepts any `hormone_type` passed to it and uses that for calculation.

Frontend identification method: NCC (normalised cross-correlation) + ink density + row extent.
Conservative policy: uncertain = pass to backend (not hard-reject).
Hard-reject only when NCC margin ≥ 0.06 AND vote margin ≥ 2 vs ≤ 1.

Physical testing required to validate real-world identification accuracy.

## Running Tests

```powershell
# From the cycleiq-web directory:
.\tests\run_tests.ps1

# Backend only:
.\tests\run_tests.ps1 -BackendOnly

# Frontend only:
.\tests\run_tests.ps1 -FrontendOnly
```

## Limitations

1. **LH/FSH label identification accuracy** cannot be measured without physical cassettes
2. **Camera coordinate mapping** can only be fully verified on real devices
3. **Scan line trigger** requires a browser with camera — not testable in Node.js unit tests
4. **Render backend cold-start** (30s delay) is not covered by automated tests
5. **Category F/G tests** are skipped when Test Strips/ images are unavailable
