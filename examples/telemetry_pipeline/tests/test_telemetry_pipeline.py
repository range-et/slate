"""Run against compiled telemetry_pipeline:
SLATE_TELEMETRY_DIR=<outDir> pytest examples/telemetry_pipeline/tests
(defaults to examples/telemetry_pipeline/src when SLATE_TELEMETRY_DIR is unset).
"""
import importlib
import os
import pathlib
import sys

import pytest

HERE = pathlib.Path(__file__).resolve().parent
DEFAULT_OUT = HERE.parent / 'src'


@pytest.fixture(scope='module')
def pipeline():
    out_dir = pathlib.Path(os.environ.get('SLATE_TELEMETRY_DIR', str(DEFAULT_OUT)))
    if not out_dir.exists():
        pytest.skip(f'compiled output missing: {out_dir}')
    sys.path.insert(0, str(out_dir))
    return importlib.import_module('telemetry_pipeline')


def test_aero_pressure_nested_flow(pipeline):
    assert pipeline.aero_pressure(0.0, 15.0, 0.0) == pytest.approx(0.0)
    assert pipeline.aero_pressure(0.0, 15.0, 20.0) == pytest.approx(245.0044, rel=1e-4)
    with pytest.raises(ValueError):
        pipeline.aero_pressure(-10.0, 15.0, 20.0)


def test_analyze_frame_branch_nominal_and_abort(pipeline):
    nominal = pipeline.analyze_frame(
        airspeed_ms=0.0,
        frame_index=0,
        altitude_m=0.0,
        temp_c=20.0,
        voltage_v=15.6,
        min_v=12.0,
        max_v=16.8,
        abort_threshold=60.0,
    )
    assert nominal == {
        'status': 'NOMINAL',
        'frame_id': 'frame-0',
        'risk_score': 0.0,
        'recommended_action': 'continue_mission',
    }

    abort = pipeline.analyze_frame(
        airspeed_ms=50.0,
        frame_index=3,
        altitude_m=0.0,
        temp_c=55.0,
        voltage_v=12.0,
        min_v=12.0,
        max_v=16.8,
        abort_threshold=60.0,
    )
    assert abort == {
        'status': 'ABORT',
        'frame_id': 'frame-3',
        'risk_score': 100.0,
        'recommended_action': 'return_to_launch',
    }


def test_main_foreach_mission_sweep(pipeline):
    empty = pipeline.main([], 0.0, 20.0, 15.6, 12.0, 16.8, 60.0)
    assert empty['mission_status'] == 'EMPTY'
    assert empty['total_frames'] == 0

    nominal = pipeline.main([0.0, 10.0, 15.0], 500.0, 18.0, 15.8, 12.0, 16.8, 60.0)
    assert nominal['mission_status'] == 'NOMINAL'
    assert nominal['total_frames'] == 3
    assert nominal['abort_count'] == 0
    assert nominal['nominal_count'] == 3

    mixed = pipeline.main([0.0, 50.0], 0.0, 55.0, 12.0, 12.0, 16.8, 60.0)
    assert mixed == {
        'total_frames': 2,
        'abort_count': 1,
        'nominal_count': 1,
        'max_risk': 100.0,
        'mission_status': 'ABORT',
    }


def test_compiled_branch_uses_ruff_sim108_ternary():
    out_dir = pathlib.Path(os.environ.get('SLATE_TELEMETRY_DIR', str(DEFAULT_OUT)))
    src = (out_dir / 'telemetry_pipeline.py').read_text(encoding='utf-8')
    assert 'v_decide = abort_branch(frame_index=frame_index, risk_score=v_risk) if v_crit else nominal_branch(frame_index=frame_index, risk_score=v_risk)' in src
    assert 'if v_crit:' not in src
