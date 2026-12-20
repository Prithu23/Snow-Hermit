const RISK_COLORS = {
  green: "#22c55e",
  amber: "#f59e0b",
  red: "#ef4444",
};

const apiEndpoint =
  (window.SNOW_HERMIT_CONFIG && window.SNOW_HERMIT_CONFIG.API_URL) || "";

const map = L.map("map", {
  zoomControl: true,
  minZoom: 3,
  maxBounds: [
    [-85, -180],
    [85, 180],
  ],
  maxBoundsViscosity: 1.0,
}).setView([32.62, 77.32], 9);

const darkLayer = L.tileLayer(
  "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
  {
    attribution: "&copy; OpenStreetMap contributors &copy; CARTO",
    maxZoom: 18,
    noWrap: true,
  }
);

const satelliteLayer = L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  {
    attribution: "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics",
    maxZoom: 18,
    noWrap: true,
  }
).addTo(map);

L.control
  .layers(
    {
      "Satellite (Esri)": satelliteLayer,
      "Dark Map (CARTO)": darkLayer,
    },
    null,
    { position: "topright" }
  )
  .addTo(map);

const layerGroup = L.layerGroup().addTo(map);
let allSegments = [];
let currentFilter = "all";
const markerById = new Map();
const roadPathCache = new Map();
const ZOOM_DETAIL_THRESHOLD = 11;

async function fetchRoadPath(seg) {
  if (roadPathCache.has(seg.segment_id)) {
    return roadPathCache.get(seg.segment_id);
  }
  const path = Array.isArray(seg.path) && seg.path.length ? seg.path : [[seg.lat, seg.lon]];
  if (path.length < 2) {
    roadPathCache.set(seg.segment_id, path);
    return path;
  }
  const start = path[0];
  const end = path[path.length - 1];
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${start[1]},${start[0]};${end[1]},${end[0]}?overview=full&geometries=geojson`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const coords = data?.routes?.[0]?.geometry?.coordinates;
      if (Array.isArray(coords) && coords.length >= 2) {
        const latLngs = coords.map(([lon, lat]) => [lat, lon]);
        roadPathCache.set(seg.segment_id, latLngs);
        return latLngs;
      }
    }
  } catch {
    // Fallback to segment path if OSRM is unreachable
  }
  roadPathCache.set(seg.segment_id, path);
  return path;
}

function formatSatelliteAge(days, passDate) {
  if (days === null || days === undefined) {
    return "Last satellite: unavailable";
  }
  const unit = Number(days) === 1 ? "day" : "days";
  return `Last satellite: ${days} ${unit} ago (${passDate || "--"})`;
}

function buildPopupHtml(seg) {
  const wx = seg.weather || {};
  const probPct = Math.round((Number(seg.snow_prob) || 0) * 100);
  return `
    <div style="min-width:220px;font-family:Inter,sans-serif;line-height:1.45;">
      <div style="font-weight:700;font-size:14px;margin-bottom:4px;">
        ${seg.segment_id}: ${seg.segment_name}
      </div>
      <div style="margin-bottom:6px;">
        <strong>Risk:</strong> <span style="text-transform:uppercase;color:${RISK_COLORS[seg.risk] || "#fff"};font-weight:700;">${seg.risk}</span>
        &nbsp;|&nbsp; <strong>Snow Prob:</strong> ${probPct}%
      </div>
      <div style="font-size:12px;color:#334155;margin-bottom:6px;">
        Elev: ${seg.elevation_m} m &middot; Temp: ${wx.temperature_2m ?? "--"}&deg;C<br/>
        Wind: ${wx.wind_speed_10m ?? "--"} km/h (gusts ${wx.wind_gusts_10m ?? "--"} km/h)<br/>
        Pressure: ${wx.surface_pressure ?? "--"} hPa &middot; Snowfall: ${wx.snowfall ?? "--"} cm
      </div>
      <div style="font-size:12px;background:#f1f5f9;padding:6px;border-radius:6px;color:#0f172a;">
        ${seg.advisory || ""}
      </div>
    </div>
  `;
}

function renderSegments(shouldFitBounds = true) {
  layerGroup.clearLayers();
  markerById.clear();

  const listEl = document.getElementById("segment-list");
  listEl.innerHTML = "";

  const filtered =
    currentFilter === "all"
      ? allSegments
      : allSegments.filter((s) => s.risk === currentFilter);

  const bounds = [];
  const isZoomedIn = map.getZoom() >= ZOOM_DETAIL_THRESHOLD;

  for (const seg of filtered) {
    const color = RISK_COLORS[seg.risk] || "#38bdf8";
    const basePath = Array.isArray(seg.path) && seg.path.length ? seg.path : [[seg.lat, seg.lon]];
    const straightPath =
      basePath.length >= 2 ? [basePath[0], basePath[basePath.length - 1]] : basePath;
    const drawPath = isZoomedIn ? roadPathCache.get(seg.segment_id) || basePath : straightPath;

    for (const pt of basePath) {
      bounds.push(pt);
    }

    if (drawPath.length >= 2) {
      const line = L.polyline(drawPath, {
        color,
        weight: isZoomedIn ? 6 : 5,
        opacity: 0.92,
      }).addTo(layerGroup);
      line.bindPopup(buildPopupHtml(seg));

      if (isZoomedIn && !roadPathCache.has(seg.segment_id)) {
        fetchRoadPath(seg).then((roadLatLngs) => {
          if (map.getZoom() >= ZOOM_DETAIL_THRESHOLD && roadLatLngs.length >= 2) {
            line.setLatLngs(roadLatLngs);
          }
        });
      }
    }

    const marker = L.circleMarker([seg.lat, seg.lon], {
      radius: 7,
      color: "#0b1220",
      weight: 2,
      fillColor: color,
      fillOpacity: 1,
    }).addTo(layerGroup);
    marker.bindPopup(buildPopupHtml(seg));
    markerById.set(seg.segment_id, marker);

    const probPct = Math.round((Number(seg.snow_prob) || 0) * 100);
    const wx = seg.weather || {};
    const card = document.createElement("div");
    card.className = `segment-card risk-${seg.risk}`;
    card.innerHTML = `
      <div class="segment-head">
        <span class="segment-title">${seg.segment_id} &middot; ${seg.segment_name}</span>
        <span class="risk-pill pill-${seg.risk}">${seg.risk} ${probPct}%</span>
      </div>
      <div class="segment-meta">
        <span>${seg.elevation_m}m</span>
        <span>${wx.temperature_2m ?? "--"}&deg;C</span>
        <span>Wind ${wx.wind_speed_10m ?? "--"} km/h</span>
        <span>${wx.surface_pressure ?? "--"} hPa</span>
      </div>
    `;
    card.addEventListener("click", () => {
      map.setView([seg.lat, seg.lon], 12, { animate: true });
      const targetMarker = markerById.get(seg.segment_id);
      if (targetMarker) {
        targetMarker.openPopup();
      }
    });
    listEl.appendChild(card);
  }

  if (shouldFitBounds && bounds.length > 0 && currentFilter === "all") {
    map.fitBounds(bounds, { padding: [30, 30] });
  }
}

async function loadSegments(customDate = null, customHour = null) {
  const advisoryEl = document.getElementById("corridor-advisory");
  if (!apiEndpoint) {
    advisoryEl.textContent = "API_URL is not configured yet in config.js.";
    return;
  }

  advisoryEl.textContent = customDate
    ? `Scoring corridor forecast for ${customDate} ${String(customHour ?? 6).padStart(2, "0")}:00 IST...`
    : "Loading latest corridor forecast and satellite freshness...";

  try {
    let url = apiEndpoint;
    if (customDate) {
      const qs = new URLSearchParams({ date: customDate });
      if (customHour !== null && customHour !== undefined) {
        qs.set("hour", String(customHour));
      }
      url = `${apiEndpoint}?${qs.toString()}`;
    }
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    allSegments = data.segments || [];

    document.getElementById("satellite-badge").textContent = formatSatelliteAge(
      data.satellite_age_days,
      data.last_clear_pass
    );
    document.getElementById("model-badge").textContent = `Model: ${data.model_mode || "dummy"}`;
    const hrLabel =
      data.hour !== null && data.hour !== undefined
        ? ` ${String(data.hour).padStart(2, "0")}:00 IST`
        : "";
    document.getElementById("updated-badge").textContent = `Forecast: ${data.date || "--"}${hrLabel}`;
    advisoryEl.textContent = data.corridor_advisory || "No corridor advisory available.";

    const counts = { red: 0, amber: 0, green: 0 };
    for (const seg of allSegments) {
      if (counts[seg.risk] !== undefined) {
        counts[seg.risk] += 1;
      }
    }
    document.getElementById("count-red").textContent = String(counts.red);
    document.getElementById("count-amber").textContent = String(counts.amber);
    document.getElementById("count-green").textContent = String(counts.green);

    renderSegments(true);
  } catch (err) {
    advisoryEl.textContent = `Failed to load corridor data: ${err.message}`;
  }
}

map.on("zoomend", () => renderSegments(false));

const hourSelect = document.getElementById("forecast-hour");
for (let h = 0; h < 24; h += 1) {
  const opt = document.createElement("option");
  opt.value = String(h);
  opt.textContent = `${String(h).padStart(2, "0")}:00 IST`;
  if (h === 6) opt.selected = true;
  hourSelect.appendChild(opt);
}

const dateInput = document.getElementById("forecast-date");
dateInput.value = new Date().toISOString().slice(0, 10);

document.getElementById("load-custom-btn").addEventListener("click", () => {
  loadSegments(dateInput.value, hourSelect.value);
});

document.getElementById("latest-btn").addEventListener("click", () => {
  loadSegments();
});

document.querySelectorAll(".filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentFilter = btn.dataset.filter || "all";
    renderSegments(false);
  });
});

loadSegments();
