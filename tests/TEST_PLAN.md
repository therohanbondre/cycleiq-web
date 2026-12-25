# CycleIQ Scanner — Test Plan v1.0

## Scope
Complete QA coverage of the CycleIQ LH/FSH scanner:
- Frontend validator (validator.js)
- Alignment detection (app.js)
- Backend evaluation (color_detector.py, cassette_extractor.py)
- API integration (main.py /analyze endpoint)
- End-to-end workflow

## Test Categories

| Category | Count | Location | Automated |
|---|---|---|---|
| A: Image Quality Assessment | 20 | test_color_detector.py | YES |
| B: Cassette Extraction | 15 | test_color_detector.py | YES |
| C: Analyze Image API | 20 | test_color_detector.py | YES |
| D: LH Hormone Calculation | 15 | test_color_detector.py | YES |
| E: FSH Hormone Calculation | 10 | test_color_detector.py | YES |
| F: Real Test Strip Images | 16 | test_color_detector.py | YES (requires images) |
| G: Augmented Images | 20 | test_color_detector.py | YES (requires images) |
| H: Cross-Identification Safety | 20 | test_color_detector.py | YES |
| I: Edge Cases | 15 | test_color_detector.py | YES |
| J: Cassette Detection Pipeline | 10 | test_color_detector.py | YES |
| INT: API Integration | 21 | test_api_endpoint.py | YES |
| UNIT: Validator Functions | 40 | test_validator_unit.js | YES |
| PHYSICAL: Camera Tests | 25+ | CAMERA_TEST_CHECKLIST.md | MANUAL |

**Total automated: 222 test cases**

## Execution

### Backend (Python):
```
cd "Project Test Strip Analyser\apps\ml-service"
pip install pytest httpx
pytest tests/ -v --tb=short
```

### Frontend (Node.js):
```
cd "Sample code by Claude\cycleiq-web"
npm install canvas
node tests/unit/test_validator_unit.js
```

## Pass Criteria
- Zero wrong-type evaluations
- Zero hormone calculations from rejected images
- Zero fabricated results
- 100% backend safety gate tests pass
- ≥ 90% overall pass rate on automated tests
