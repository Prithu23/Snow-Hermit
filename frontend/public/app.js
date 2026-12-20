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
let activeDate = null;
let activeHour = null;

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

    if (data.date) {
      const [yr, mo, dy] = String(data.date).split("-");
      if (yr && mo && dy) {
        $("forecast-month").value = String(Number(mo));
        $("forecast-day").value = String(Number(dy));
      }
      const hrNum = data.hour != null ? Number(data.hour) : 6;
      $("forecast-hour").value = String(hrNum);
      activeDate = String(data.date);
      activeHour = hrNum;
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const moName = months[Number(mo) - 1] || mo;
      $("active-datetime").textContent = `Showing: ${Number(dy)} ${moName} ${yr} · ${String(hrNum).padStart(2, "0")}:00 IST`;
    }

    render(true);
  } catch (err) {
    $("corridor-advisory").textContent = "Could not load data: " + err.message;
  }
}

// ---- controls ----
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
for (let d = 1; d <= 31; d++) {
  const opt = document.createElement("option");
  opt.value = String(d);
  opt.textContent = String(d).padStart(2, "0");
  $("forecast-day").appendChild(opt);
}
MONTHS.forEach((name, idx) => {
  const opt = document.createElement("option");
  opt.value = String(idx + 1);
  opt.textContent = name;
  $("forecast-month").appendChild(opt);
});
for (let h = 0; h < 24; h++) {
  const opt = document.createElement("option");
  opt.value = h;
  opt.textContent = String(h).padStart(2, "0") + ":00 IST";
  if (h === 6) opt.selected = true;
  $("forecast-hour").appendChild(opt);
}
const nowLocal = new Date();
$("forecast-day").value = String(nowLocal.getDate());
$("forecast-month").value = String(nowLocal.getMonth() + 1);

$("forecast-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const yr = new Date().getFullYear();
  const mo = String($("forecast-month").value).padStart(2, "0");
  const dy = String($("forecast-day").value).padStart(2, "0");
  load(`${yr}-${mo}-${dy}`, $("forecast-hour").value);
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
  const alertToggle = document.getElementById("alert-toggle");
  const alertArrow = document.getElementById("alert-arrow");
  const alertForm = document.getElementById("alert-form");
  if (alertToggle && alertForm) {
    alertToggle.addEventListener("click", () => {
      const open = alertForm.style.display === "none";
      alertForm.style.display = open ? "block" : "none";
      alertToggle.setAttribute("aria-expanded", String(open));
      if (alertArrow) alertArrow.textContent = open ? "▴" : "▾";
    });
  }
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
        setTimeout(() => {
          alertForm.style.display = "none";
          if (alertToggle) alertToggle.setAttribute("aria-expanded", "false");
          if (alertArrow) alertArrow.textContent = "▾";
        }, 1500);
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
        body: JSON.stringify({
          message: text,
          active_date: activeDate,
          active_hour: activeHour,
        }),
      });
      const data = await res.json();
      thinking.textContent = data.reply || data.error || "No response received.";
    } catch (err) {
      thinking.textContent = `Chat error: ${err.message}`;
    }
  });
})();


// Segments Carousel & About Modals
(() => {
  const segModal = document.getElementById("segments-modal");
  const aboutModal = document.getElementById("about-modal");
  const navSeg = document.getElementById("nav-segments");
  const navAbout = document.getElementById("nav-about");
  const segBody = document.getElementById("seg-modal-body");
  const segTitle = document.getElementById("seg-modal-title");
  const pageInd = document.getElementById("seg-page-indicator");
  const prevBtn = document.getElementById("seg-prev-btn");
  const nextBtn = document.getElementById("seg-next-btn");
  const focusBtn = document.getElementById("seg-focus-map-btn");

  let idx = 0;

  function computeSegLengthKm(i) {
    if (!segments.length) return "3.7";
    const cur = Number(segments[i].km_from_manali ?? i * 3.7);
    const nxt =
      i + 1 < segments.length
        ? Number(segments[i + 1].km_from_manali ?? (i + 1) * 3.7)
        : 51.0;
    return Math.max(0.5, nxt - cur).toFixed(1);
  }

  function renderSegSlide() {
    if (!segments.length) {
      segTitle.textContent = "Loading segments...";
      segBody.innerHTML = "<p>Corridor segments are still loading.</p>";
      pageInd.textContent = "0 / 0";
      return;
    }
    const seg = segments[idx];
    const w = seg.weather || {};
    const kmStart = Number(seg.km_from_manali ?? idx * 3.7).toFixed(1);
    const segLen = computeSegLengthKm(idx);
    segTitle.textContent = `${seg.segment_id}: ${seg.segment_name}`;
    pageInd.textContent = `${idx + 1} / ${segments.length}`;

    segBody.innerHTML = `
      <span class="seg-risk-badge" style="background:${COLORS[seg.risk] || "#555"}">
        ${seg.risk} &middot; ${pct(seg)}% snow chance
      </span>
      <div class="seg-detail-grid">
        <div class="seg-stat"><span>Stretch Length</span><strong>~${segLen} km (starts km ${kmStart})</strong></div>
        <div class="seg-stat"><span>Elevation</span><strong>${val(seg.elevation_m)} m</strong></div>
        <div class="seg-stat"><span>Temperature</span><strong>${val(w.temperature_2m)} &deg;C</strong></div>
        <div class="seg-stat"><span>Wind / Gusts</span><strong>${val(w.wind_speed_10m)} / ${val(w.wind_gusts_10m)} km/h</strong></div>
        <div class="seg-stat"><span>Pressure</span><strong>${val(w.surface_pressure)} hPa</strong></div>
        <div class="seg-stat"><span>Snowfall</span><strong>${val(w.snowfall)} cm</strong></div>
      </div>
      <p style="margin:0;">${seg.advisory || ""}</p>
    `;
  }

  function openModal(el) {
    el.hidden = false;
  }
  function closeModal(el) {
    el.hidden = true;
  }

  if (navSeg && segModal) {
    navSeg.addEventListener("click", (e) => {
      e.preventDefault();
      idx = 0;
      renderSegSlide();
      openModal(segModal);
    });
  }
  if (navAbout && aboutModal) {
    navAbout.addEventListener("click", (e) => {
      e.preventDefault();
      openModal(aboutModal);
    });
  }
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      if (!segments.length) return;
      idx = (idx - 1 + segments.length) % segments.length;
      renderSegSlide();
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      if (!segments.length) return;
      idx = (idx + 1) % segments.length;
      renderSegSlide();
    });
  }
  if (focusBtn) {
    focusBtn.addEventListener("click", () => {
      if (!segments.length) return;
      const seg = segments[idx];
      closeModal(segModal);
      document.getElementById("forecast")?.scrollIntoView({ behavior: "smooth" });
      map.setView([seg.lat, seg.lon], 13);
      markers.get(seg.segment_id)?.openPopup();
    });
  }

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.getAttribute("data-close-modal"));
      if (target) closeModal(target);
    });
  });

  [segModal, aboutModal].forEach((m) => {
    if (!m) return;
    m.addEventListener("click", (e) => {
      if (e.target === m) closeModal(m);
    });
  });
})();
