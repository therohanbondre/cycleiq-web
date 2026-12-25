# CycleIQ — Physical Camera Test Checklist

**Status: NOT EXECUTED — requires physical LH/FSH cassettes**

Each test must be performed manually with an actual cassette.
Record OCR text, detected type, expected type, and final result.

## Setup
- Device: _______________
- Camera: Front / Rear
- Browser: Chrome / Safari / Other
- URL: https://cycleiq-web-theta.vercel.app

## LH Cassette Tests (25 tests)

| ID | Scenario | Expected | Actual | Pass/Fail |
|---|---|---|---|---|
| PHY-01 | Correct LH, good light, straight | ACCEPT → LH result | | |
| PHY-02 | Correct LH, dim light | REJECT: too dark | | |
| PHY-03 | Correct LH, bright sunlight | REJECT: too bright | | |
| PHY-04 | Correct LH, slight tilt (5°) | ACCEPT | | |
| PHY-05 | Correct LH, heavy tilt (20°) | REJECT: tilted | | |
| PHY-06 | Correct LH, too far from camera | REJECT: background | | |
| PHY-07 | Correct LH, too close | ACCEPT (passthrough) | | |
| PHY-08 | Correct LH, blurry (shaking) | REJECT: blurry | | |
| PHY-09 | Correct LH, top edge cut off | REJECT: edge missing | | |
| PHY-10 | Correct LH, upside down | REJECT: orientation | | |
| PHY-11 | Correct LH, finger covering S well | ACCEPT (corner check) | | |
| PHY-12 | Correct LH, finger covering label | REJECT or UNKNOWN type | | |
| PHY-13 | Correct LH, shadow over strip | ACCEPT or quality fail | | |
| PHY-14 | Correct LH, reflection on window | ACCEPT or quality fail | | |
| PHY-15 | Correct LH — negative level | "Not Detected" | | |
| PHY-16 | Correct LH — surge level | "LH Surge detected" | | |
| PHY-17 | Correct LH, low level | "LH rising" | | |
| PHY-18 | Correct LH, high level | "High LH" | | |
| PHY-19 | Correct LH, repeat scan same cassette | Same result ± small variance | | |
| PHY-20 | Correct LH, different phone | ACCEPT | | |
| PHY-21 | Correct LH, portrait orientation | ACCEPT | | |
| PHY-22 | Correct LH, landscape orientation | REJECT: sideways | | |
| PHY-23 | Correct LH, flashlight on | ACCEPT (brightness boost) | | |
| PHY-24 | Correct LH, white background | ACCEPT | | |
| PHY-25 | Correct LH, dark wood background | ACCEPT | | |

## FSH Cassette Tests (10 tests)

| ID | Scenario | Expected | Actual | Pass/Fail |
|---|---|---|---|---|
| PHY-26 | Correct FSH, good light, straight | ACCEPT → FSH result | | |
| PHY-27 | Correct FSH, switch from LH | ACCEPT after switch | | |
| PHY-28 | FSH in LH scanner (no switch) | REJECT: wrong type | | |
| PHY-29 | LH in FSH scanner (no switch) | REJECT: wrong type | | |
| PHY-30 | Correct FSH, dim light | REJECT: too dark | | |
| PHY-31 | Correct FSH, top edge cut off | REJECT: edge missing | | |
| PHY-32 | Correct FSH, upside down | REJECT: orientation | | |
| PHY-33 | Correct FSH — low level | FSH within range | | |
| PHY-34 | Correct FSH — high level | FSH elevated | | |
| PHY-35 | Correct FSH, repeat scan | Consistent result | | |

## Notes
- Record diagnostic panel values for each test (press D key on desktop)
- Note: NCC scores for LH/FSH detection from browser console
- Note: Brightness, blur score, hits counter from diag panel
