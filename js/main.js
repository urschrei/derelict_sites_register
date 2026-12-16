import { onSchemeChange, toggleTheme } from "./tokens.js";
import {
  deriveFeatures,
  clarkEvans,
  describeClustering,
  hexDensity,
  median,
  countByArea,
  countByYearAdded,
  countByDistance,
  distanceBin,
  regridCaseloadToHexes,
} from "./analysis.js";
import {
  renderBarChartH,
  renderColumnChart,
  renderDataTable,
  hideTooltip,
} from "./charts.js";
import {
  initMap,
  updateMapData,
  refreshMapStyle,
  focusSite,
  showNearestSite,
  fitToSites,
  setCaseloadData,
  setCaseloadHexes,
  setMapMode,
  setSiteHighlight,
  setLocationFlags,
} from "./map.js";
import { renderTable } from "./table.js";
import { buildIndex, nearestSites } from "./spatial.js";
import { loadVacant, vacantMeta } from "./vacant.js";
import { loadRzlt, rzltMeta } from "./rzlt.js";

const state = { area: "", protected: false, council: false, search: "" };
let currentView = "derelict";
// The selected bars of each chart: { area?, year?, distance? }, each an
// array of bar labels in chart order. The year and distance charts can
// select a range of adjacent bars. A site is highlighted on the map when it
// is in a selected bar of every chart that has a selection.
let selections = {};
const CHARTS = ["area", "year", "distance"];

let allFeatures = [];
let areas = [];
let yearRange = [2007, new Date().getFullYear()];
let maxDistanceKm = 8;

function applyFilters({ ignoreArea = false } = {}) {
  const query = state.search.trim().toLowerCase();
  return allFeatures.filter((f) => {
    const p = f.properties;
    if (!ignoreArea && state.area && p.administrative_area_name !== state.area) {
      return false;
    }
    if (
      state.protected &&
      p.is_on_current_record_of_protected_structures !== "Yes"
    ) {
      return false;
    }
    if (state.council && p.is_owned_by_dublin_city_council !== "Yes") {
      return false;
    }
    if (query) {
      const haystack = `${p.full_address ?? ""} ${p.derelict_site_reference_number ?? ""}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

function renderKpis(filtered) {
  const count = document.getElementById("kpi-count");
  count.textContent = String(filtered.length);
  document.getElementById("kpi-count-note").textContent =
    `of ${allFeatures.length} sites on the register`;

  const years = filtered
    .map((f) => f.properties.years_on_register)
    .filter((y) => y !== null);
  const med = median(years);
  document.getElementById("kpi-median-years").textContent =
    med === null ? "–" : `${med.toFixed(1)} yrs`;
  document.getElementById("kpi-oldest").textContent = years.length
    ? `longest: ${Math.max(...years).toFixed(1)} years`
    : "";

  const protectedCount = filtered.filter(
    (f) => f.properties.is_on_current_record_of_protected_structures === "Yes"
  ).length;
  document.getElementById("kpi-protected").textContent = String(protectedCount);

  const councilCount = filtered.filter(
    (f) => f.properties.is_owned_by_dublin_city_council === "Yes"
  ).length;
  document.getElementById("kpi-council").textContent = String(councilCount);
  document.getElementById("kpi-council-note").textContent =
    `${filtered.length - councilCount} not in council ownership`;

  const ce = clarkEvans(filtered);
  document.getElementById("kpi-cluster").textContent = ce
    ? ce.ratio.toFixed(2)
    : "–";
  document.getElementById("kpi-cluster-note").textContent = ce
    ? `${describeClustering(ce.ratio)} (Clark–Evans ratio)`
    : "Clark–Evans nearest-neighbour ratio";
}

// The test that a site must pass to be in the selected bars of one chart.
function selectionTest(chart, labels) {
  if (chart === "area") {
    return (f) => labels.includes(f.properties.administrative_area_name);
  }
  if (chart === "year") {
    return (f) => labels.includes(String(f.properties.year_added));
  }
  const bins = new Set(
    countByDistance([], maxDistanceKm)
      .map((row, i) => (labels.includes(row.label) ? i : -1))
      .filter((i) => i >= 0)
  );
  return (f) => bins.has(distanceBin(f, maxDistanceKm));
}

function selectedCharts() {
  return CHARTS.filter((chart) => selections[chart]);
}

// The test for every selection, except the selection of chart `except`.
function selectionsTest(except = null) {
  const tests = selectedCharts()
    .filter((chart) => chart !== except)
    .map((chart) => selectionTest(chart, selections[chart]));
  return (f) => tests.every((test) => test(f));
}

// A short text for one bar or a range of bars: "2015", "2014–2017",
// "2–3 km", "0–3 km".
function describeLabels(chart, labels) {
  const first = labels[0];
  const last = labels.at(-1);
  if (labels.length === 1) return first;
  if (chart === "distance") {
    return `${first.split("–")[0]}–${last.split("–")[1]}`;
  }
  return `${first}–${last}`;
}

const SELECTION_PHRASES = {
  area: (text) => `in ${text}`,
  year: (text) => `added in ${text}`,
  distance: (text) => `${text} from the Spire`,
};

function describeSelection(chart) {
  return SELECTION_PHRASES[chart](describeLabels(chart, selections[chart]));
}

// "a", "a and b", "a, b and c".
function joinPhrases(phrases) {
  if (phrases.length < 2) return phrases.join("");
  return `${phrases.slice(0, -1).join(", ")} and ${phrases.at(-1)}`;
}

function selectBars(chart, labels) {
  if (labels.length) {
    selections = { ...selections, [chart]: labels };
  } else {
    selections = Object.fromEntries(
      Object.entries(selections).filter(([key]) => key !== chart)
    );
  }
  render();
}

// The area chart counts sites in every area, so with an area filter set the
// other areas have no points on the map to highlight. In that state a bar
// selects its area in the filter instead, and the bar of the filtered area
// clears the filter.
function selectArea(labels) {
  if (!state.area) {
    selectBars("area", labels);
    return;
  }
  state.area = labels[0] ?? "";
  document.getElementById("filter-area").value = state.area;
  render();
}

// Add to each row of a chart the count of sites in it that match the
// selections of the other charts. A chart gets no overlay when no other
// chart has a selection.
function withOverlay(chart, rows, filtered, count) {
  if (!selectedCharts().some((other) => other !== chart)) return rows;
  const matching = filtered.filter(selectionsTest(chart));
  const counts = new Map(count(matching).map((row) => [row.label, row.value]));
  return rows.map((row) => ({ ...row, overlay: counts.get(row.label) ?? 0 }));
}

// The heading of a chart's overlay column in its data table.
function overlayHeading(chart) {
  return selections[chart] ? "Match other selections" : "Highlighted";
}

function chipButton(text, label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "chip";
  button.textContent = text;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", onClick);
  return button;
}

// The status line says what is highlighted; the chips below it remove one
// selection each. After a removal, focus goes to the first chip that
// remains.
function renderHighlight(filtered) {
  const status = document.getElementById("highlight-status");
  const chips = document.getElementById("highlight-chips");
  const charts = selectedCharts();
  if (!charts.length) {
    setSiteHighlight(null);
    status.replaceChildren();
    chips.replaceChildren();
    return;
  }
  const ids = filtered.filter(selectionsTest()).map((f) => f.id);
  setSiteHighlight(ids);
  const noun = ids.length === 1 ? "site" : "sites";
  status.textContent =
    `Highlighting ${ids.length} ${noun} ` +
    `${joinPhrases(charts.map(describeSelection))}. ` +
    "The charts show where they fall.";

  const refocus = () => chips.querySelector("button")?.focus();
  const buttons = charts.map((chart) => {
    const text = describeSelection(chart);
    return chipButton(`${text} ×`, `Remove: ${text}`, () => {
      selectBars(chart, []);
      refocus();
    });
  });
  if (charts.length > 1) {
    buttons.push(
      chipButton("Clear all", "Clear all selections", () => {
        selections = {};
        render();
      })
    );
  }
  chips.replaceChildren(...buttons);
}

function renderCharts(filtered) {
  const areaRows = withOverlay(
    "area",
    countByArea(applyFilters({ ignoreArea: true }), areas),
    filtered,
    (sites) => countByArea(sites, areas)
  );
  renderBarChartH(document.getElementById("chart-area"), areaRows, {
    selected: state.area ? [state.area] : (selections.area ?? null),
    onSelect: selectArea,
    ariaLabel: "Sites by administrative area",
  });
  renderDataTable(
    document.getElementById("chart-area-table"),
    areaRows,
    ["Area", "Sites"],
    overlayHeading("area")
  );

  const yearRows = withOverlay(
    "year",
    countByYearAdded(filtered, yearRange[0], yearRange[1]),
    filtered,
    (sites) => countByYearAdded(sites, yearRange[0], yearRange[1])
  );
  renderColumnChart(document.getElementById("chart-year"), yearRows, {
    labelEvery: Math.max(Math.ceil(yearRows.length / 7), 1),
    selected: selections.year ?? null,
    onSelect: (labels) => selectBars("year", labels),
    rangeLabel: (labels) => describeLabels("year", labels),
    ariaLabel: "Additions to the register by year",
  });
  renderDataTable(
    document.getElementById("chart-year-table"),
    yearRows,
    ["Year", "Sites added"],
    overlayHeading("year")
  );

  const distanceRows = withOverlay(
    "distance",
    countByDistance(filtered, maxDistanceKm),
    filtered,
    (sites) => countByDistance(sites, maxDistanceKm)
  );
  renderColumnChart(document.getElementById("chart-distance"), distanceRows, {
    labelEvery: 2,
    shortLabel: (label) => label.split("–")[0],
    selected: selections.distance ?? null,
    onSelect: (labels) => selectBars("distance", labels),
    rangeLabel: (labels) => describeLabels("distance", labels),
    ariaLabel: "Sites by distance from the Spire",
  });
  renderDataTable(
    document.getElementById("chart-distance-table"),
    distanceRows,
    ["Distance", "Sites"],
    overlayHeading("distance")
  );
}

function render() {
  const filtered = applyFilters();
  document.getElementById("filter-status").textContent =
    `Showing ${filtered.length} of ${allFeatures.length} sites`;
  renderKpis(filtered);
  renderCharts(filtered);
  updateMapData(filtered, hexDensity(filtered));
  renderHighlight(filtered);
  renderTable(filtered, focusSite);
  hideTooltip();
}

function wireFilters() {
  const areaSelect = document.getElementById("filter-area");
  for (const area of areas) {
    const option = document.createElement("option");
    option.value = area;
    option.textContent = area;
    areaSelect.append(option);
  }
  areaSelect.addEventListener("change", () => {
    state.area = areaSelect.value;
    // An area filter replaces an area selection.
    if (state.area) selectBars("area", []);
    else render();
  });

  const protectedBox = document.getElementById("filter-protected");
  protectedBox.addEventListener("change", () => {
    state.protected = protectedBox.checked;
    render();
  });

  const councilBox = document.getElementById("filter-council");
  councilBox.addEventListener("change", () => {
    state.council = councilBox.checked;
    render();
  });

  const search = document.getElementById("filter-search");
  let searchTimer;
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = search.value;
      render();
    }, 150);
  });

  document.getElementById("filter-reset").addEventListener("click", () => {
    state.area = "";
    state.protected = false;
    state.council = false;
    state.search = "";
    selections = {};
    areaSelect.value = "";
    protectedBox.checked = false;
    councilBox.checked = false;
    search.value = "";
    render();
  });
}

function formatDistance(km) {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
}

function wireLocateButton() {
  const button = document.getElementById("locate-button");
  const status = document.getElementById("locate-status");
  button.addEventListener("click", () => {
    if (!("geolocation" in navigator)) {
      status.textContent = "This browser does not support geolocation.";
      return;
    }
    status.textContent = "Locating…";
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { longitude, latitude } = position.coords;
        const [nearest] = nearestSites(longitude, latitude, 1);
        if (!nearest) {
          status.textContent = "No sites available.";
          return;
        }
        const p = nearest.feature.properties;
        status.textContent =
          `Closest site: ${p.derelict_site_reference_number}, ` +
          `${p.full_address} — ${formatDistance(nearest.distanceKm)} away.`;
        showNearestSite([longitude, latitude], nearest.feature);
      },
      (error) => {
        status.textContent =
          error.code === error.PERMISSION_DENIED
            ? "Location permission was declined."
            : "Could not determine your location.";
      },
      { timeout: 10000, maximumAge: 60000 }
    );
  });
}

function derelictHeaderLine() {
  // Update dates are DD/MM/YYYY strings; compare them in YYYYMMDD order.
  const key = (d) => d.split("/").reverse().join("");
  const latest = allFeatures
    .map((f) => f.properties.most_recent_update_date)
    .filter(Boolean)
    .sort((a, b) => key(a).localeCompare(key(b)))
    .at(-1);
  return (
    `${allFeatures.length} sites on the register` +
    (latest ? ` · last amended ${latest}` : "")
  );
}

function vacantHeaderLine() {
  const meta = vacantMeta();
  if (!meta) return "Loading register data…";
  const [y, m, d] = (meta.latest ?? "").split("-");
  return (
    `${meta.count} sites on the historical register` +
    (meta.latest ? ` · last registration ${d}/${m}/${y}` : "") +
    " · superseded by the RZLT · removals still tracked"
  );
}

function rzltHeaderLine() {
  const meta = rzltMeta();
  if (!meta) return "Loading register data…";
  return (
    `${meta.count} vacant or idle parcels on the RZLT map` +
    (meta.latest ? ` · newest additions ${meta.latest.slice(0, 4)}` : "")
  );
}

const HEADER_LINES = {
  derelict: derelictHeaderLine,
  vacant: vacantHeaderLine,
  rzlt: rzltHeaderLine,
};

function renderHeaderMeta() {
  document.getElementById("site-count-line").textContent =
    HEADER_LINES[currentView]();
}

function loadCaseload() {
  return fetch("data/active_cases_grid.geojson")
    .then((response) => (response.ok ? response.json() : null))
    .then((grid) => {
      if (!grid) return;
      setCaseloadData(grid);
      const total = grid.features.reduce(
        (sum, f) => sum + f.properties.num_active,
        0
      );
      document.getElementById("cases-hint").textContent =
        `The DCC caseload overlay shows all ${total} active dereliction ` +
        "cases, aggregated by the council to a grid before publication " +
        "(only sites formally on the register appear as points). The " +
        "hexagon view re-grids the counts by area weighting, so its " +
        "values are estimates. Click a cell for its exact count.";
      // The hexagon re-grid is moderately expensive; compute it off the
      // critical path once the page has settled.
      setTimeout(() => {
        setCaseloadHexes(regridCaseloadToHexes(grid.features));
      }, 1500);
    });
}

// Sites whose point is outside the city boundary, written by the refresh
// workflow. The map shows a note in their popups.
function loadLocationChecks() {
  return fetch("data/location_checks.json")
    .then((response) => (response.ok ? response.json() : null))
    .then((checks) => {
      if (checks?.outside_city) setLocationFlags(checks.outside_city);
    });
}

function describeRegisterChange(change) {
  if (!change) return "not recorded";
  const parts = [];
  if (change.added.length) parts.push(`${change.added.length} added`);
  if (change.removed.length) parts.push(`${change.removed.length} removed`);
  const detail = parts.length ? parts.join(", ") : "no change";
  return `${detail} (${change.total} sites)`;
}

// The changelog is written by the refresh workflow whenever register
// membership changes, so every entry represents an actual change.
function loadChangelog() {
  return fetch("data/changelog.json")
    .then((response) => (response.ok ? response.json() : null))
    .then((entries) => {
      if (!entries?.length) return;
      const list = document.getElementById("changelog-list");
      for (const entry of entries.slice(0, 3)) {
        const item = document.createElement("li");
        const [y, m, d] = entry.date.split("T")[0].split("-");
        const time = document.createElement("time");
        time.dateTime = entry.date;
        time.textContent = `${d}/${m}/${y}`;
        // Entries gain a commit hash once the refresh workflow has stamped
        // them; link the date to the data commit when it is available.
        let dateNode = time;
        if (entry.commit) {
          const link = document.createElement("a");
          link.href = `https://github.com/urschrei/derelict_sites_register/commit/${entry.commit}`;
          link.append(time);
          dateNode = link;
        }
        // Older entries predate RZLT tracking; only mention it once present.
        const rzltPart = entry.rzlt
          ? ` · RZLT: ${describeRegisterChange(entry.rzlt)}`
          : "";
        item.append(
          dateNode,
          ` · Derelict: ${describeRegisterChange(entry.derelict)}` +
            ` · Vacant: ${describeRegisterChange(entry.vacant)}` +
            rzltPart
        );
        list.append(item);
      }
      document.getElementById("changelog-section").hidden = false;
    });
}

// Top-level switch between the three registers. Derelict keeps its register /
// caseload map modes and its filters, charts, and table; vacant and RZLT
// swap in their own figures, site lists, and detail panels. The map element
// is shared.
function setView(view) {
  currentView = view;
  document.body.classList.toggle("view-vacant", view === "vacant");
  document.body.classList.toggle("view-rzlt", view === "rzlt");
  renderHeaderMeta();
  if (view === "derelict") {
    const checked = document.querySelector('input[name="map-mode"]:checked');
    setMapMode(checked ? checked.value : "register");
  } else {
    setMapMode(view);
  }
}

function wireViewSwitch() {
  for (const radio of document.querySelectorAll('input[name="view"]')) {
    radio.addEventListener("change", (e) => {
      if (e.target.checked) setView(e.target.value);
    });
  }
}

async function init() {
  const response = await fetch("data/derelict_sites_register.geojson");
  if (!response.ok) {
    document.getElementById("site-count-line").textContent =
      "Failed to load register data.";
    return;
  }
  const collection = await response.json();
  allFeatures = deriveFeatures(collection);

  areas = [
    ...new Set(allFeatures.map((f) => f.properties.administrative_area_name)),
  ].sort();
  const addedYears = allFeatures
    .map((f) => f.properties.year_added)
    .filter((y) => y !== null);
  yearRange = [Math.min(...addedYears), new Date().getFullYear()];
  maxDistanceKm = Math.ceil(
    Math.max(...allFeatures.map((f) => f.properties.distance_from_centre_km))
  );

  const embed = new URLSearchParams(window.location.search).has("embed");
  if (embed) document.body.classList.add("embed");

  buildIndex(allFeatures);
  renderHeaderMeta();
  wireFilters();
  wireLocateButton();
  wireViewSwitch();
  document
    .getElementById("theme-toggle")
    ?.addEventListener("click", toggleTheme);
  initMap();
  render();
  loadCaseload();
  loadChangelog();
  loadLocationChecks();
  loadVacant().then(() => {
    if (currentView === "vacant") renderHeaderMeta();
  });
  loadRzlt().then(() => {
    if (currentView === "rzlt") renderHeaderMeta();
  });

  if (embed) {
    document.getElementById("embed-count").textContent =
      `${allFeatures.length} sites, mapped and refreshed twice daily`;
    fitToSites();
  }

  onSchemeChange(() => {
    refreshMapStyle();
    render();
  });

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => renderCharts(applyFilters()), 150);
  });
}

init();
