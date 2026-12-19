const RISK_COLORS = {
  green: "#22c55e",
  amber: "#f59e0b",
  red: "#ef4444",
};

const apiEndpoint =
  (window.SNOW_HERMIT_CONFIG && window.SNOW_HERMIT_CONFIG.API_URL) || "";

const map = L.map("map", { zoomControl: true }).setView([32.62, 77.32], 9);

const darkLayer = L.tileLayer(
  "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
  {
    attribution: "&copy; OpenStreetMap contributors &copy; CARTO",
    maxZoom: 18,
  }
);

const satelliteLayer = L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  {
    attribution: "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics",
    maxZoom: 18,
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

function renderSegments() {
  layerGroup.clearLayers();
  markerById.clear();

  const listEl = document.getElementById("segment-list");
  listEl.innerHTML = "";

  const filtered =
    currentFilter === "all"
      ? allSegments
      : allSegments.filter((s) => s.risk === currentFilter);

  const bounds = [];

  for (const seg of filtered) {
    const color = RISK_COLORS[seg.risk] || "#38bdf8";
    const path = Array.isArray(seg.path) && seg.path.length ? seg.path : [[seg.lat, seg.lon]];

    for (const pt of path) {
      bounds.push(pt);
    }

    if (path.length >= 2) {
      const line = L.polyline(path, {
        color,
        weight: 6,
        opacity: 0.9,
      }).addTo(layerGroup);
      line.bindPopup(buildPopupHtml(seg));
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

  if (bounds.length > 0 && currentFilter === "all") {
    map.fitBounds(bounds, { padding: [30, 30] });
  }
}

async function loadSegments() {
  const advisoryEl = document.getElementById("corridor-advisory");
  if (!apiEndpoint) {
    advisoryEl.textContent = "API_URL is not configured yet in config.js.";
    return;
  }

  try {
    const res = await fetch(apiEndpoint);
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
    document.getElementById("updated-badge").textContent = `Forecast: ${data.date || "--"}`;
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

    renderSegments();
  } catch (err) {
    advisoryEl.textContent = `Failed to load corridor data: ${err.message}`;
  }
}

document.querySelectorAll(".filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentFilter = btn.dataset.filter || "all";
    renderSegments();
  });
});

document.getElementById("refresh-btn").addEventListener("click", loadSegments);
loadSegments();
