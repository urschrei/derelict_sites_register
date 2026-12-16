"""Fetch the statutory boundary of Dublin City Council.

Writes data/reference/dcc_boundary.geojson, the reference polygon that
scripts/check_locations.py tests the register points against. The source is
the 2026 ungeneralised Local Authorities layer of Tailte Eireann's National
Statutory Boundaries. On the coast it follows the high water mark, so a point
placed in the sea is outside it.

The boundary changes rarely, so this script is not part of the scheduled
refresh. Run it again when Tailte Eireann publishes a new edition, and update
SERVICE_URL to that edition.

Uses only the standard library.
"""

import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BOUNDARY_PATH = ROOT / "data" / "reference" / "dcc_boundary.geojson"

SERVICE_URL = (
    "https://services-eu1.arcgis.com/FH5XCsx8rYXqnjF5/arcgis/rest/services/"
    "National_Statutory_Boundaries_-_Local_Authorities__Ungeneralised_-_2026/"
    "FeatureServer/3/query"
)
PARAMS = {
    "where": "ENG_NAME_VALUE = 'DUBLIN CITY COUNCIL'",
    "outFields": "ENG_NAME_VALUE",
    "outSR": "4326",
    "f": "geojson",
}

METADATA = {
    "source": "Tailte Eireann, Local Authorities - National Statutory "
    "Boundaries - Ungeneralised 2026",
    "source_url": SERVICE_URL.removesuffix("/query"),
    "licence": "CC BY 4.0",
    "attribution": "© Tailte Éireann",
}

# Six decimal places of a degree is about 0.1 m, well inside the precision
# of the boundary itself.
PRECISION = 6


def round_coordinates(value):
    if isinstance(value, float):
        return round(value, PRECISION)
    return [round_coordinates(item) for item in value]


def main() -> None:
    url = f"{SERVICE_URL}?{urllib.parse.urlencode(PARAMS)}"
    with urllib.request.urlopen(url, timeout=120) as response:
        payload = json.load(response)
    if "error" in payload:
        raise RuntimeError(f"ArcGIS query failed: {payload['error']}")
    features = payload.get("features", [])
    if len(features) != 1:
        raise RuntimeError(f"Expected one boundary feature, got {len(features)}")
    geometry = features[0]["geometry"]
    geometry["coordinates"] = round_coordinates(geometry["coordinates"])
    collection = {
        "type": "FeatureCollection",
        "metadata": METADATA,
        "features": [
            {
                "type": "Feature",
                "properties": {"name": "Dublin City Council"},
                "geometry": geometry,
            }
        ],
    }
    BOUNDARY_PATH.parent.mkdir(parents=True, exist_ok=True)
    BOUNDARY_PATH.write_text(
        json.dumps(collection, sort_keys=True, ensure_ascii=False) + "\n"
    )
    print(f"Wrote {geometry['type']} boundary to {BOUNDARY_PATH.relative_to(ROOT)}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError) as exc:
        print(f"Boundary fetch failed: {exc}", file=sys.stderr)
        sys.exit(1)
