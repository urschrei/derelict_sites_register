"""Unit tests for the register location check."""

import importlib.util
from pathlib import Path

import pytest

SPEC = importlib.util.spec_from_file_location(
    "check_locations",
    Path(__file__).resolve().parent.parent / "scripts" / "check_locations.py",
)
assert SPEC is not None and SPEC.loader is not None
checks = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checks)

# A square of 0.02 degrees near Dublin, with a square hole in its middle.
OUTER = [[-6.30, 53.30], [-6.28, 53.30], [-6.28, 53.32], [-6.30, 53.32], [-6.30, 53.30]]
HOLE = [
    [-6.292, 53.308],
    [-6.288, 53.308],
    [-6.288, 53.312],
    [-6.292, 53.312],
    [-6.292, 53.308],
]
SQUARE = checks.polygons({"type": "Polygon", "coordinates": [OUTER, HOLE]})


def site(reference, x, y):
    return {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [x, y]},
        "properties": {
            "derelict_site_reference_number": reference,
            "full_address": f"{reference} Street",
        },
    }


def test_contains_respects_holes():
    assert checks.contains(SQUARE, -6.295, 53.305)
    assert not checks.contains(SQUARE, -6.290, 53.310)
    assert not checks.contains(SQUARE, -6.270, 53.310)


def test_multipolygon_parts_are_all_tested():
    other = [[[-6.20, 53.30], [-6.19, 53.30], [-6.19, 53.31], [-6.20, 53.30]]]
    rings_list = checks.polygons(
        {"type": "MultiPolygon", "coordinates": [[OUTER], other]}
    )
    assert checks.contains(rings_list, -6.195, 53.302)


def test_distance_to_boundary_in_metres():
    # 0.001 degrees of latitude east of the square's east edge is about
    # 66 m at this latitude (111320 * cos(53.31 degrees) * 0.001).
    distance = checks.distance_to_boundary_m(SQUARE, -6.279, 53.31)
    assert distance == pytest.approx(66.6, abs=0.5)


def test_flag_sites_applies_the_tolerance():
    register = {
        "features": [
            site("DS2", -6.270, 53.310),  # about 670 m outside
            site("DS1", -6.29, 53.31),  # in the hole, 133 m from its edge
            site("DS3", -6.2799, 53.31),  # about 7 m outside
            site("DS4", -6.295, 53.305),  # inside
        ]
    }
    flagged = checks.flag_sites(register, SQUARE)
    assert [entry["reference"] for entry in flagged] == ["DS1", "DS2"]
    assert flagged[1]["outside_boundary_m"] == pytest.approx(666, abs=2)


def test_first_flagged_date_is_kept():
    flagged = [{"reference": "DS1"}, {"reference": "DS2"}]
    previous = [{"reference": "DS1", "first_flagged": "2026-10-07"}]
    result = checks.carry_first_flagged(flagged, previous, "2026-12-16")
    assert [entry["first_flagged"] for entry in result] == ["2026-10-07", "2026-12-16"]
