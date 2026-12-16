"""Flag Derelict Sites Register points that are outside the city.

Tests each point of data/derelict_sites_register.geojson against the
statutory boundary of Dublin City Council (data/reference/
dcc_boundary.geojson; see scripts/fetch_city_boundary.py). On the coast the
boundary follows the high water mark, so a point placed in the sea fails
the check, as does a point placed in a neighbouring county.

The check does not move or remove any point: the register files stay as
the council publishes them. It writes the points that fail to
data/location_checks.json, with the distance by which each one is outside
the boundary. An entry keeps the date on which it was first flagged for as
long as its site stays outside, so the file changes only when the set of
flagged sites, or the position of one of them, changes.

In GitHub Actions, each flagged site also becomes a warning annotation on
the workflow run.

Uses only the standard library so it can run in CI without dependencies.
"""

import itertools
import json
import math
import os
import sys
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REGISTER_PATH = ROOT / "data" / "derelict_sites_register.geojson"
BOUNDARY_PATH = ROOT / "data" / "reference" / "dcc_boundary.geojson"
CHECKS_PATH = ROOT / "data" / "location_checks.json"

# A point less than this distance outside the boundary is not flagged. The
# register places some sites on the street frontage, and a site on the quays
# or the coast can be a few metres past the high water mark.
TOLERANCE_M = 20

# Metres per degree of latitude, and of longitude at the equator. An
# equirectangular projection about the point is accurate to well under a
# metre over the few kilometres that matter here.
M_PER_DEGREE = 111_320


def polygons(geometry: dict) -> list:
    """The polygons of a Polygon or MultiPolygon, each a list of rings."""
    if geometry["type"] == "Polygon":
        return [geometry["coordinates"]]
    if geometry["type"] == "MultiPolygon":
        return geometry["coordinates"]
    raise ValueError(f"Unsupported boundary geometry: {geometry['type']}")


def in_ring(x: float, y: float, ring: list) -> bool:
    """Even-odd ray casting. A closed ring repeats its first vertex."""
    inside = False
    for (x1, y1), (x2, y2) in itertools.pairwise(ring):
        if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
            inside = not inside
    return inside


def contains(rings_list: list, x: float, y: float) -> bool:
    """True if the point is in a polygon and not in one of its holes."""
    return any(
        in_ring(x, y, rings[0]) and not any(in_ring(x, y, hole) for hole in rings[1:])
        for rings in rings_list
    )


def distance_to_boundary_m(rings_list: list, x: float, y: float) -> float:
    """The distance in metres from the point to the nearest boundary edge."""
    kx = M_PER_DEGREE * math.cos(math.radians(y))
    ky = M_PER_DEGREE
    best = math.inf
    for rings in rings_list:
        for ring in rings:
            for (x1, y1), (x2, y2) in itertools.pairwise(ring):
                ax, ay = (x1 - x) * kx, (y1 - y) * ky
                bx, by = (x2 - x) * kx, (y2 - y) * ky
                dx, dy = bx - ax, by - ay
                length2 = dx * dx + dy * dy
                t = 0.0
                if length2 > 0:
                    t = max(0.0, min(1.0, -(ax * dx + ay * dy) / length2))
                best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


def flag_sites(register: dict, rings_list: list) -> list:
    """The register sites outside the boundary by more than TOLERANCE_M."""
    flagged = []
    for feature in register["features"]:
        geometry = feature.get("geometry")
        if not geometry or geometry["type"] != "Point":
            continue
        x, y = geometry["coordinates"][:2]
        if contains(rings_list, x, y):
            continue
        outside_m = distance_to_boundary_m(rings_list, x, y)
        if outside_m < TOLERANCE_M:
            continue
        props = feature["properties"]
        flagged.append(
            {
                "reference": props.get("derelict_site_reference_number"),
                "address": props.get("full_address"),
                "longitude": x,
                "latitude": y,
                "outside_boundary_m": round(outside_m),
            }
        )
    return sorted(flagged, key=lambda entry: entry["reference"] or "")


def carry_first_flagged(flagged: list, previous: list, today: str) -> list:
    """Keep the first_flagged date of each site that was already flagged."""
    earlier = {entry["reference"]: entry["first_flagged"] for entry in previous}
    return [
        {**entry, "first_flagged": earlier.get(entry["reference"], today)}
        for entry in flagged
    ]


def main() -> None:
    boundary = json.loads(BOUNDARY_PATH.read_text())
    rings_list = [
        rings
        for feature in boundary["features"]
        for rings in polygons(feature["geometry"])
    ]
    register = json.loads(REGISTER_PATH.read_text())
    previous = (
        json.loads(CHECKS_PATH.read_text())["outside_city"]
        if CHECKS_PATH.exists()
        else []
    )
    today = datetime.now(UTC).strftime("%Y-%m-%d")
    flagged = carry_first_flagged(flag_sites(register, rings_list), previous, today)

    checks = {
        "boundary": boundary.get("metadata", {}).get("source"),
        "tolerance_m": TOLERANCE_M,
        "outside_city": flagged,
    }
    CHECKS_PATH.write_text(
        json.dumps(checks, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    )

    annotate = os.environ.get("GITHUB_ACTIONS") == "true"
    for entry in flagged:
        message = (
            f"{entry['reference']} ({entry['address']}) is "
            f"{entry['outside_boundary_m']} m outside the city boundary"
        )
        print(
            f"::warning title=Site outside the city::{message}" if annotate else message
        )
    print(f"Location check: {len(flagged)} site(s) outside the city boundary")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as exc:
        print(f"Location check failed: {exc}", file=sys.stderr)
        sys.exit(1)
