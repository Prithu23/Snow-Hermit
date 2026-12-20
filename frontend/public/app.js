const COLORS = { green: "#2e8b57", amber: "#e0a000", red: "#c62828" };
const API_URL = (window.SNOW_HERMIT_CONFIG && window.SNOW_HERMIT_CONFIG.API_URL) || "";
const DETAIL_ZOOM = 11;

// ---- map ----
const map = L.map("map").setView([32.62, 77.32], 9);

const street = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: "&copy; OpenStreetMap contributors",
  maxZoom: 18,
}).addTo(map);

const satellite = L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  { attribution: "Tiles &copy; Esri", maxZoom: 18 }
);

L.control.layers({ Street: street, Satellite: satellite }).addTo(map);

const layerGroup = L.layerGroup().addTo(map);
const markers = new Map();
const roadCache = new Map();
let segments = [];
let filter = "all";

// ---- helpers ----
const $ = (id) => document.getElementById(id);
const pct = (seg) => Math.round((Number(seg.snow_prob) || 0) * 100);
const val = (v) => (v === null || v === undefined ? "--" : v);

function segmentPath(seg) {
  return Array.isArray(seg.path) && seg.path.length ? seg.path : [[seg.lat, seg.lon]];
}

// Ask OSRM for the real road between the segment's end points.
async function fetchRoad(seg) {
  if (roadCache.has(seg.segment_id)) return roadCache.get(seg.segment_id);
  const path = segmentPath(seg);
  let result = path;
  if (path.length >= 2) {
    const a = path[0];
    const b = path[path.length - 1];
    const url =
      `https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}` +
      `?overview=full&geometries=geojson`;
    try {
      const res = await fetch(url);
      const data = await res.json();
      const coords = data.routes && data.routes[0] && data.routes[0].geometry.coordinates;
      if (coords && coords.length >= 2) {
        result = coords.map(([lon, lat]) => [lat, lon]);
      }
    } catch (e) {
      // keep the straight line if OSRM can't be reached
    }
  }
  roadCache.set(seg.segment_id, result);
  return result;
}

function popupHtml(seg) {
  const w = seg.weather || {};
  return `
    <strong>${seg.segment_id}: ${seg.segment_name}</strong><br>
    Risk: <strong style="color:${COLORS[seg.risk]}">${seg.risk}</strong>
    (snow chance ${pct(seg)}%)<br>
    Elevation: ${val(seg.elevation_m)} m<br>
    Temperature: ${val(w.temperature_2m)} &deg;C<br>
    Wind: ${val(w.wind_speed_10m)} km/h, gusts ${val(w.wind_gusts_10m)} km/h<br>
    Pressure: ${val(w.surface_pressure)} hPa<br>
    Snowfall: ${val(w.snowfall)} cm
    ${seg.advisory ? `<p>${seg.advisory}</p>` : ""}
  `;
}

// ---- drawing ----
function render(fit) {
  layerGroup.clearLayers();
  markers.clear();
  $("segment-list").innerHTML = "";

  const shown = segments.filter((s) => filter === "all" || s.risk === filter);
  const zoomedIn = map.getZoom() >= DETAIL_ZOOM;
  const bounds = [];

  for (const seg of shown) {
    const color = COLORS[seg.risk] || "#555";
    const path = segmentPath(seg);
    path.forEach((p) => bounds.push(p));

    if (path.length >= 2) {
      const straight = [path[0], path[path.length - 1]];
      const line = L.polyline(zoomedIn ? roadCache.get(seg.segment_id) || path : straight, {
        color,
        weight: 5,
      }).addTo(layerGroup);
      line.bindPopup(popupHtml(seg));

      if (zoomedIn && !roadCache.has(seg.segment_id)) {
        fetchRoad(seg).then((road) => {
          if (map.getZoom() >= DETAIL_ZOOM) line.setLatLngs(road);
        });
      }
    }

    const marker = L.circleMarker([seg.lat, seg.lon], {
      radius: 6,
      color: "#fff",
      weight: 2,
      fillColor: color,
      fillOpacity: 1,
    }).addTo(layerGroup);
    marker.bindPopup(popupHtml(seg));
    markers.set(seg.segment_id, marker);

    const w = seg.weather || {};
    const li = document.createElement("li");
    li.className = seg.risk;
    li.innerHTML = `
      <strong>${seg.segment_id} ${seg.segment_name}</strong>
      <small>${seg.risk}, ${pct(seg)}% &middot; ${val(seg.elevation_m)} m &middot; ${val(w.temperature_2m)} &deg;C</small>
    `;
    li.addEventListener("click", () => {
      map.setView([seg.lat, seg.lon], 12);
      marker.openPopup();
    });
    $("segment-list").appendChild(li);
  }

  if (fit && bounds.length && filter === "all") {
    map.fitBounds(bounds, { padding: [30, 30] });
  }
}

// ---- data ----
async function load(date, hour) {
  if (!API_URL) {
    $("corridor-advisory").textContent = "API_URL is not set in config.js.";
    return;
  }
  $("corridor-advisory").textContent = "Loading...";

  let url = API_URL;
  if (date) {
    const qs = new URLSearchParams({ date });
    if (hour !== undefined) qs.set("hour", hour);
    url += "?" + qs;
  }

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    segments = data.segments || [];

    $("corridor-advisory").textContent = data.corridor_advisory || "No advisory available.";

    const hr = data.hour != null ? ` ${String(data.hour).padStart(2, "0")}:00 IST` : "";
    const sat =
      data.satellite_age_days != null
        ? `Last clear satellite pass: ${data.last_clear_pass || "--"} (${data.satellite_age_days} ${Number(data.satellite_age_days) === 1 ? "day" : "days"} ago).`
        : "Last clear satellite pass: unknown.";
    $("status").textContent = `Forecast for ${data.date || "--"}${hr}. ${sat}`;

    const n = { red: 0, amber: 0, green: 0 };
    segments.forEach((s) => n[s.risk] !== undefined && n[s.risk]++);
    $("counts").innerHTML = `Red: ${n.red} &middot; Amber: ${n.amber} &middot; Green: ${n.green}`;

    render(true);
  } catch (err) {
    $("corridor-advisory").textContent = "Could not load data: " + err.message;
  }
}

// ---- controls ----
for (let h = 0; h < 24; h++) {
  const opt = document.createElement("option");
  opt.value = h;
  opt.textContent = String(h).padStart(2, "0") + ":00 IST";
  if (h === 6) opt.selected = true;
  $("forecast-hour").appendChild(opt);
}
$("forecast-date").value = new Date().toISOString().slice(0, 10);

$("forecast-form").addEventListener("submit", (e) => {
  e.preventDefault();
  load($("forecast-date").value, $("forecast-hour").value);
});
$("latest-btn").addEventListener("click", () => load());
$("filter").addEventListener("change", (e) => {
  filter = e.target.value;
  render(false);
});
map.on("zoomend", () => render(false));

// falling snow in the hero
const snow = $("snow");
for (let i = 0; i < 45; i++) {
  const flake = document.createElement("span");
  const size = 2 + Math.random() * 4;
  flake.style.left = Math.random() * 100 + "%";
  flake.style.width = flake.style.height = size + "px";
  flake.style.animationDuration = 7 + Math.random() * 9 + "s";
  flake.style.animationDelay = -Math.random() * 14 + "s";
  flake.style.opacity = 0.4 + Math.random() * 0.5;
  snow.appendChild(flake);
}

load();


// Bedrock Chat Assistant Widget
(() => {
  const toggleBtn = document.getElementById("chat-toggle");
  const panel = document.getElementById("chat-panel");
  const closeBtn = document.getElementById("chat-close");
  const form = document.getElementById("chat-form");
  const input = document.getElementById("chat-input");
  const messages = document.getElementById("chat-messages");
  if (!toggleBtn || !panel || !form) return;

  const baseApi = (window.SNOW_HERMIT_CONFIG && window.SNOW_HERMIT_CONFIG.API_URL) || "";
  const chatUrl = baseApi.replace(/\/segments\/?$/, "/chat");

  const setOpen = (open) => {
    panel.hidden = !open;
    toggleBtn.hidden = open;
    toggleBtn.setAttribute("aria-expanded", String(open));
    if (open) input.focus();
  };

  toggleBtn.addEventListener("click", () => setOpen(true));
  closeBtn.addEventListener("click", () => setOpen(false));

  const appendMsg = (text, cls) => {
    const div = document.createElement("div");
    div.className = `chat-msg ${cls}`;
    div.textContent = text;
    messages.appendChild(div);
    messages.scrollTop = messages.scrollHeight;
    return div;
  };

  // Email sign-up for red-segment alerts (POST /subscribe, no login)
  const alertForm = document.getElementById("alert-form");
  if (alertForm) {
    const alertEmail = document.getElementById("alert-email");
    const alertSubmit = document.getElementById("alert-submit");
    const alertStatus = document.getElementById("alert-status");
    const subscribeUrl = baseApi.replace(/\/segments\/?$/, "/subscribe");

    const showAlertStatus = (text, isError) => {
      alertStatus.textContent = text;
      alertStatus.classList.toggle("error", Boolean(isError));
    };

    alertForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = alertEmail.value.trim();
      if (!email) return;
      alertSubmit.disabled = true;
      showAlertStatus("Subscribing...", false);
      try {
        const res = await fetch(subscribeUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        showAlertStatus("Check your inbox to confirm", false);
        alertEmail.value = "";
      } catch (err) {
        showAlertStatus(err.message || "Could not subscribe. Try again.", true);
      } finally {
        alertSubmit.disabled = false;
      }
    });
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    appendMsg(text, "chat-user");
    const thinking = appendMsg("Thinking...", "chat-bot");

    try {
      const res = await fetch(chatUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text }),
      });
      const data = await res.json();
      thinking.textContent = data.reply || data.error || "No response received.";
    } catch (err) {
      thinking.textContent = `Chat error: ${err.message}`;
    }
  });
})();
