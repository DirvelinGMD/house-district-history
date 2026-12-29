(() => {
  "use strict";

  // --- Map setup ---
  const map = L.map("map", { zoomControl: true }).setView([39.5, -98.35], 4);

  const osmLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  });

  const esriLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      maxZoom: 19,
      attribution: "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics"
    }
  );

  osmLayer.addTo(map);
  let isSatellite = false;
  let showGhost = false;

  const districtLayerGroup = L.layerGroup().addTo(map);
  const ghostLayerGroup = L.layerGroup().addTo(map);
  let pinMarker = null;

  // --- State ---
  let statesIndex = null;
  const shapeCache = new Map();
  const resultCache = new Map();
  let currentPoint = null; // { lat, lon, state, address }
  let currentEras = [];    // array of era objects (index 0 may be pre-statehood)
  let currentIdx = 0;

  // --- DOM refs ---
  const $ = (id) => document.getElementById(id);
  const hudTopLeft = $("hud-top-left");
  const hudWelcome = $("hud-welcome");
  const hudEraTitle = $("hud-era-title");
  const hudEraSub = $("hud-era-sub");
  const hudPipBadge = $("hud-pip-badge");
  const timelineBar = $("timeline-bar");
  const eraSlider = $("era-slider");
  const btnPrev = $("btn-prev");
  const btnNext = $("btn-next");
  const sliderLeftLabel = $("slider-left-label");
  const sliderCounter = $("slider-counter");
  const sliderRightLabel = $("slider-right-label");
  const searchForm = $("search-form");
  const addrInput = $("addr-input");
  const searchStatus = $("search-status");
  const tabsEl = $("tabs");
  const tabResults = $("tab-results");
  const tabEras = $("tab-eras");
  const panelResults = $("panel-results");
  const panelEras = $("panel-eras");
  const btnFitDistrict = $("btn-fit-district");
  const btnZoomAddr = $("btn-zoom-addr");
  const btnGhost = $("btn-ghost");
  const btnBasemap = $("btn-basemap");

  // --- Geometry helpers (pure JS, exact PIP + boundary distance in meters) ---
  function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];
      const intersect = ((yi > lat) !== (yj > lat)) &&
        (lon < ((xj - xi) * (lat - yi)) / ((yj - yi) || 1e-15) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function pointInPolys(lon, lat, polys) {
    for (let p = 0; p < polys.length; p++) {
      const rings = polys[p];
      if (!rings.length) continue;
      if (pointInRing(lon, lat, rings[0])) {
        let inHole = false;
        for (let h = 1; h < rings.length; h++) {
          if (pointInRing(lon, lat, rings[h])) { inHole = true; break; }
        }
        if (!inHole) return true;
      }
    }
    return false;
  }

  function distToSegmentMeters(lon, lat, x1, y1, x2, y2) {
    const cosLat = Math.cos((lat * Math.PI) / 180);
    const px = lon * cosLat, py = lat;
    const ax = x1 * cosLat, ay = y1;
    const bx = x2 * cosLat, by = y2;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const cx = ax + t * dx, cy = ay + t * dy;
    const ddeg = Math.hypot(px - cx, py - cy);
    return ddeg * 111320;
  }

  function minBoundaryDistMeters(lon, lat, polys) {
    let minD = Infinity;
    for (const rings of polys) {
      for (const ring of rings) {
        for (let i = 0; i < ring.length - 1; i++) {
          const d = distToSegmentMeters(lon, lat, ring[i][0], ring[i][1], ring[i+1][0], ring[i+1][1]);
          if (d < minD) minD = d;
        }
      }
    }
    return minD;
  }

  function ringArea(ring) {
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
    }
    return Math.abs(a) * 0.5;
  }

  function polysArea(polys) {
    let total = 0;
    for (const rings of polys) {
      if (!rings.length) continue;
      total += ringArea(rings[0]);
      for (let h = 1; h < rings.length; h++) total -= ringArea(rings[h]);
    }
    return Math.max(0, total);
  }

  function polysToGeoJSON(polys) {
    return {
      type: "MultiPolygon",
      coordinates: polys
    };
  }

  // --- Data loaders ---
  async function loadStatesIndex() {
    if (statesIndex) return statesIndex;
    const r = await fetch("data/states_index.json");
    if (!r.ok) throw new Error("Failed to load states_index.json");
    statesIndex = await r.json();
    return statesIndex;
  }

  function findStateForPoint(lat, lon) {
    if (!statesIndex) return null;
    for (const st of statesIndex) {
      const b = st.bbox;
      if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
      if (pointInPolys(lon, lat, st.polys)) return st.abbr;
    }
    // Fallback: nearest state within ~0.15 deg (coastal points)
    let best = null, bestD = 25000;
    for (const st of statesIndex) {
      const b = st.bbox;
      if (lon < b[0] - 0.3 || lon > b[2] + 0.3 || lat < b[1] - 0.3 || lat > b[3] + 0.3) continue;
      const d = minBoundaryDistMeters(lon, lat, st.polys);
      if (d < bestD) { bestD = d; best = st.abbr; }
    }
    return best;
  }

  async function loadStateShapes(abbr) {
    if (shapeCache.has(abbr)) return shapeCache.get(abbr);
    const r = await fetch(`data/shapes/${abbr}.json`);
    if (!r.ok) throw new Error(`Could not load shapes for ${abbr}`);
    const data = await r.json();
    shapeCache.set(abbr, data);
    return data;
  }

  async function loadStateResults(abbr) {
    if (resultCache.has(abbr)) return resultCache.get(abbr);
    const r = await fetch(`data/results/${abbr}.json`);
    if (!r.ok) {
      const empty = { abbr, byDistrict: {}, membersPre1920: {} };
      resultCache.set(abbr, empty);
      return empty;
    }
    const data = await r.json();
    resultCache.set(abbr, data);
    return data;
  }

  // --- Geocoding (Census JSONP -> Nominatim fallback -> lat,lon direct) ---
  function censusGeocodeJsonp(address) {
    return new Promise((resolve, reject) => {
      const cbName = "__censusCb_" + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Census geocoder timeout"));
      }, 8000);
      function cleanup() {
        clearTimeout(timer);
        delete window[cbName];
        if (script.parentNode) script.parentNode.removeChild(script);
      }
      window[cbName] = (data) => {
        cleanup();
        const matches = data?.result?.addressMatches || [];
        if (matches.length > 0) {
          const m = matches[0];
          resolve({
            lat: Number(m.coordinates.y),
            lon: Number(m.coordinates.x),
            address: m.matchedAddress || address,
            state: m.addressComponents?.state || null,
            geocoder: "U.S. Census Geocoder"
          });
        } else {
          reject(new Error("No Census match"));
        }
      };
      const script = document.createElement("script");
      const url = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"
        + "?address=" + encodeURIComponent(address)
        + "&benchmark=Public_AR_Current&format=jsonp&callback=" + cbName;
      script.src = url;
      script.onerror = () => { cleanup(); reject(new Error("Census geocoder error")); };
      document.head.appendChild(script);
    });
  }

  async function nominatimGeocode(address) {
    const url = "https://nominatim.openstreetmap.org/search?format=json&countrycodes=us&addressdetails=1&limit=1&q="
      + encodeURIComponent(address);
    const r = await fetch(url, { headers: { "Accept": "application/json" } });
    if (!r.ok) throw new Error("Nominatim HTTP " + r.status);
    const arr = await r.json();
    if (!arr.length) throw new Error("Address not found");
    const m = arr[0];
    return {
      lat: Number(m.lat),
      lon: Number(m.lon),
      address: m.display_name || address,
      state: null,
      geocoder: "OpenStreetMap Nominatim"
    };
  }

  async function geocodeQuery(raw) {
    const q = raw.trim();
    // Check direct lat, lon
    const coordM = q.match(/^(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)$/);
    if (coordM) {
      const lat = parseFloat(coordM[1]);
      const lon = parseFloat(coordM[2]);
      if (lat >= 15 && lat <= 72 && lon >= -180 && lon <= -65) {
        return { lat, lon, address: `${lat.toFixed(6)}, ${lon.toFixed(6)}`, state: null, geocoder: "Coordinates" };
      }
    }
    // Try Census Geocoder JSONP first, then Nominatim fallback
    try {
      return await censusGeocodeJsonp(q);
    } catch (_) {
      return await nominatimGeocode(q);
    }
  }

  // --- Congress / Year formatting ---
  function congStartYear(c) { return 1787 + 2 * c; }
  function congEndYear(c) { return 1789 + 2 * c; }
  function ordinal(n) {
    const s = ["th", "st", "nd", "rd"], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }
  function formatDistrictLabel(abbr, dists) {
    const hasNum = dists.filter((d) => d !== "AL");
    const hasAL = dists.includes("AL");
    if (hasNum.length && hasAL) return `${abbr}-${hasNum.join("/")} + At-Large`;
    if (hasAL) return `${abbr} At-Large`;
    return `${abbr}-${hasNum.join("/")}`;
  }

  function sameGeomApprox(a, b) {
    if (a.distKeyStr === "AL" && b.distKeyStr === "AL") return true;
    const maxA = Math.max(a.area, b.area);
    if (maxA > 0 && Math.abs(a.area - b.area) / maxA > 0.05) return false;
    for (let i = 0; i < 4; i++) {
      if (Math.abs(a.bbox[i] - b.bbox[i]) > 0.03) return false;
    }
    return true;
  }

  // --- Build eras for a point ---
  function computeErasForPoint(stateShapes, stateResults, lat, lon) {
    const abbr = stateShapes.abbr;
    const rawHits = [];

    for (const v of stateShapes.vintages) {
      const matched = [];
      for (const d of v.dists) {
        const b = d.bbox;
        if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
        if (pointInPolys(lon, lat, d.polys)) {
          matched.push(d);
        }
      }
      // Coastal / border fallback: if nothing strictly contained, check nearest within 300m
      let usedFallback = false;
      if (!matched.length) {
        let best = null, bestD = 300;
        for (const d of v.dists) {
          const b = d.bbox;
          if (lon < b[0] - 0.02 || lon > b[2] + 0.02 || lat < b[1] - 0.02 || lat > b[3] + 0.02) continue;
          const distM = minBoundaryDistMeters(lon, lat, d.polys);
          if (distM < bestD) { bestD = distM; best = d; }
        }
        if (best) { matched.push(best); usedFallback = true; }
      }
      if (!matched.length) continue;

      // Sort numbered first, AL second
      matched.sort((a, b) => {
        if (a.d === "AL") return 1;
        if (b.d === "AL") return -1;
        return Number(a.d) - Number(b.d);
      });

      const distKeys = matched.map((m) => m.d);
      const primary = matched[0];
      const distMeters = minBoundaryDistMeters(lon, lat, primary.polys);
      const area = polysArea(primary.polys);
      const bbox = primary.bbox;

      const hit = {
        sc: v.sc,
        ec: v.ec,
        src: v.src,
        distKeys,
        distKeyStr: distKeys.join("+"),
        matched,
        area,
        bbox,
        distMeters,
        nearBoundary: usedFallback || distMeters < 75
      };

      // Merge consecutive vintages if same district(s) and virtually identical geometry (except CA 38th seat-count split)
      const prev = rawHits[rawHits.length - 1];
      const isCa38Split = (abbr === "CA" && hit.sc === 38);
      const isCa40Split = (abbr === "CA" && hit.sc === 40);
      if (prev && prev.distKeyStr === hit.distKeyStr && prev.ec === hit.sc - 1 && !isCa38Split && !isCa40Split && sameGeomApprox(prev, hit)) {
        prev.ec = hit.ec;
        prev.nearBoundary = prev.nearBoundary || hit.nearBoundary;
        prev.distMeters = Math.min(prev.distMeters, hit.distMeters);
      } else {
        rawHits.push(hit);
      }
    }

    const eras = [];
    // Add Pre-Statehood step if first Congress > 1
    const firstCong = rawHits.length ? rawHits[0].sc : stateShapes.firstCongress;
    if (firstCong > 1) {
      const startYr = 1789;
      const endYr = stateShapes.statehoodYear || congStartYear(firstCong);
      eras.push({
        isPreStatehood: true,
        sc: 1,
        ec: firstCong - 1,
        yearsLabel: `${startYr}–${endYr}`,
        title: abbr === "DC"
          ? `District of Columbia (No Voting House Seat)`
          : `${stateShapes.name} — Pre-Statehood`,
        subtitle: abbr === "DC"
          ? "Federal district; non-voting delegate only"
          : `Not yet a U.S. state (admitted ${stateShapes.statehoodYear}); no voting House representation`,
        src: "U.S. Congressional Apportionment History",
        distKeys: [],
        matched: [],
        races: [],
        pre1920Members: [],
        nearBoundary: false,
        distMeters: Infinity
      });
    }

    // Attach election results to each voting era
    const byDist = stateResults.byDistrict || {};
    const membersPre = stateResults.membersPre1920 || {};

    for (const h of rawHits) {
      const startYr = (abbr === "CA" && h.sc === 31) ? 1849 : congStartYear(h.sc);
      const endYr = congEndYear(h.ec);
      const baseLabel = formatDistrictLabel(abbr, h.distKeys);
      const is2026Redrawn = h.sc === 120 && h.ec === 120;
      const title = is2026Redrawn && abbr === "CA"
        ? `${baseLabel} (Prop 50), ${startYr}–${endYr}`
        : `${baseLabel}, ${startYr}–${endYr}`;

      // Collect all races whose congress falls in [h.sc, h.ec] and district in h.distKeys
      const races = [];
      for (const dk of h.distKeys) {
        const list = byDist[dk] || [];
        for (const r of list) {
          if (r.congress >= h.sc && r.congress <= h.ec) {
            races.push(r);
          }
        }
      }
      races.sort((a, b) => (a.year - b.year) || ((a.isSpecial ? 1 : 0) - (b.isSpecial ? 1 : 0)));

      // Collect Voteview pre-1920 representatives for congresses in this era that lack vote totals
      const coveredCongs = new Set(races.filter((r) => !r.gap && (r.candidates?.length > 0)).map((r) => r.congress));
      const missingCongs = [];
      const memList = [];
      for (let c = h.sc; c <= h.ec; c++) {
        if (!coveredCongs.has(c) && c <= 120) {
          missingCongs.push(c);
          for (const dk of h.distKeys) {
            const ms = membersPre[`${c}:${dk}`] || [];
            for (const m of ms) {
              memList.push({ congress: c, years: `${congStartYear(c)}–${congEndYear(c)}`, ...m });
            }
          }
        }
      }

      let note = null;
      if (abbr === "DC") {
        note = "The District of Columbia elects a non-voting Delegate to the U.S. House (no voting House seat).";
      } else if (abbr === "CA" && h.sc === 31 && h.ec === 37) {
        note = "California elected 2 Representatives at-large statewide on a general ticket.";
      } else if (abbr === "CA" && h.sc === 38) {
        note = "California elected 3 Representatives at-large statewide on a general ticket.";
      } else if (h.distKeys.length > 1 && h.distKeys.includes("AL")) {
        note = "During this Congress, voters in this district cast ballots for both their numbered district and statewide at-large seat(s).";
      } else if (is2026Redrawn) {
        note = "Mid-decade redistricting enacted for the November 3, 2026 general election (120th Congress).";
      }

      eras.push({
        isPreStatehood: false,
        sc: h.sc,
        ec: h.ec,
        yearsLabel: `${startYr}–${endYr}`,
        title,
        shortTitle: baseLabel,
        subtitle: h.sc === h.ec
          ? `${ordinal(h.sc)} Congress · ${startYr}–${endYr}`
          : `${ordinal(h.sc)}–${ordinal(h.ec)} Congresses · ${startYr}–${endYr}`,
        src: h.src,
        note,
        distKeys: h.distKeys,
        matched: h.matched,
        races,
        missingCongs,
        pre1920Members: memList,
        nearBoundary: h.nearBoundary,
        distMeters: h.distMeters
      });
    }

    return eras;
  }

  // --- Rendering ---
  function setStatus(msg, isError = false) {
    searchStatus.textContent = msg;
    searchStatus.classList.toggle("error", isError);
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function renderPin(lat, lon, label) {
    if (pinMarker) map.removeLayer(pinMarker);
    const icon = L.divIcon({
      className: "custom-pin",
      html: '<div style="width:16px;height:16px;border-radius:50%;background:#ef4444;border:2.5px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.65);"></div>',
      iconSize: [16, 16],
      iconAnchor: [8, 8]
    });
    pinMarker = L.marker([lat, lon], { icon }).addTo(map);
    if (label) pinMarker.bindPopup(`<strong>${esc(label)}</strong><br/>${lat.toFixed(6)}, ${lon.toFixed(6)}`);
  }

  function renderEra(idx, fitBounds = false) {
    if (!currentEras.length) return;
    currentIdx = Math.max(0, Math.min(idx, currentEras.length - 1));
    const era = currentEras[currentIdx];

    // Update slider
    eraSlider.max = String(currentEras.length - 1);
    eraSlider.value = String(currentIdx);
    btnPrev.disabled = currentIdx === 0;
    btnNext.disabled = currentIdx === currentEras.length - 1;
    const votingCount = currentEras.filter((e) => !e.isPreStatehood).length;
    const votingIdx = currentEras.slice(0, currentIdx + 1).filter((e) => !e.isPreStatehood).length;
    sliderLeftLabel.textContent = currentEras[0].yearsLabel;
    sliderRightLabel.textContent = currentEras[currentEras.length - 1].yearsLabel;
    sliderCounter.textContent = era.isPreStatehood
      ? `Pre-Statehood (0 / ${votingCount} eras)`
      : `Era ${votingIdx} / ${votingCount} · ${era.yearsLabel}`;

    // Update HUD
    hudWelcome.classList.add("hidden");
    hudTopLeft.classList.remove("hidden");
    hudEraTitle.textContent = era.title;
    hudEraSub.textContent = era.subtitle;
    if (era.isPreStatehood) {
      hudPipBadge.className = "badge badge-pre";
      hudPipBadge.textContent = "Pre-Statehood";
    } else if (era.nearBoundary) {
      hudPipBadge.className = "badge badge-warn";
      hudPipBadge.textContent = `Near Boundary (~${Math.round(era.distMeters)} m)`;
    } else {
      hudPipBadge.className = "badge badge-verified";
      hudPipBadge.textContent = "PIP Verified";
    }

    // Draw district outline(s)
    districtLayerGroup.clearLayers();
    ghostLayerGroup.clearLayers();

    if (!era.isPreStatehood && era.matched.length) {
      for (let i = 0; i < era.matched.length; i++) {
        const m = era.matched[i];
        const isALSecondary = i > 0 && m.d === "AL";
        L.geoJSON(polysToGeoJSON(m.polys), {
          style: isALSecondary
            ? { color: "#a855f7", weight: 2, dashArray: "6,4", fillColor: "#a855f7", fillOpacity: 0.05 }
            : { color: "#38bdf8", weight: 3, fillColor: "#3b82f6", fillOpacity: 0.16 }
        }).addTo(districtLayerGroup);
      }
      if (fitBounds) fitCurrentDistrict();
    } else if (fitBounds && currentPoint) {
      map.setView([currentPoint.lat, currentPoint.lon], 7);
    }

    // Ghost previous era outline
    if (showGhost && currentIdx > 0) {
      const prevEra = currentEras[currentIdx - 1];
      if (!prevEra.isPreStatehood && prevEra.matched.length) {
        L.geoJSON(polysToGeoJSON(prevEra.matched[0].polys), {
          style: { color: "#f59e0b", weight: 2.2, dashArray: "6,5", fillOpacity: 0.04, fillColor: "#f59e0b" }
        }).addTo(ghostLayerGroup);
      }
    }

    // Render Election Results panel
    renderResultsPanel(era);

    // Highlight active item in All Eras tab
    for (const el of panelEras.querySelectorAll(".era-list-item")) {
      el.classList.toggle("active", Number(el.dataset.idx) === currentIdx);
    }
  }

  function fitCurrentDistrict() {
    const layers = districtLayerGroup.getLayers();
    if (!layers.length) return;
    const grp = L.featureGroup(layers);
    const b = grp.getBounds();
    if (b.isValid()) map.fitBounds(b, { padding: [55, 55], maxZoom: 14 });
  }

  function marginClass(m) {
    if (!m) return "margin-O";
    if (m.startsWith("D+") || m.startsWith("D ")) return "margin-D";
    if (m.startsWith("R+") || m.startsWith("R ")) return "margin-R";
    return "margin-O";
  }

  function partyClass(p) {
    if (p === "D") return "party-D";
    if (p === "R") return "party-R";
    return "party-O";
  }

  function renderResultsPanel(era) {
    const parts = [];

    // Era summary card
    let noteHtml = "";
    if (era.note) {
      noteHtml += `<div class="era-card-note">${esc(era.note)}</div>`;
    }
    if (!era.isPreStatehood && era.nearBoundary) {
      noteHtml += `<div class="era-card-note">This location is within ~${Math.round(era.distMeters)} m of the simplified district boundary (~50 m web simplification tolerance). Verify on official Census/state parcel maps if exact border placement is critical.</div>`;
    }

    parts.push(`
      <div class="era-card">
        <div class="era-card-title">${esc(era.title)}</div>
        <div class="era-card-meta">${esc(era.subtitle)}</div>
        ${noteHtml}
        <div class="era-card-src"><strong>Boundary source:</strong> ${esc(era.src)}</div>
      </div>
    `);

    if (era.isPreStatehood) {
      parts.push(`
        <div class="gap-card">
          <div class="gap-title">No Voting U.S. House Representation</div>
          <div>${esc(era.subtitle)}. Step forward on the timeline to see its first congressional district.</div>
        </div>
      `);
      panelResults.innerHTML = parts.join("");
      return;
    }

    // Race cards
    for (const r of era.races) {
      if (r.gap || !r.candidates || !r.candidates.length) {
        parts.push(`
          <div class="gap-card">
            <div class="gap-title">${esc(r.year)} ${esc(currentPoint.state)}-${esc(r.district)} — Data Gap</div>
            <div>${esc(r.note || "Official vote totals for this race are not digitized in our dataset.")}</div>
          </div>
        `);
        continue;
      }

      const rows = r.candidates.map((c) => `
        <tr>
          <td class="${c.winner ? "cand-win" : "cand-name"}">
            ${c.winner ? '<span class="star">&#9733;</span>' : ""}${esc(c.name)}
            <span class="party-tag ${partyClass(c.partyAbbr)}">${esc(c.partyAbbr)}</span>
          </td>
          <td class="num">${c.votes ? c.votes.toLocaleString() : "—"}</td>
          <td class="num">${typeof c.pct === "number" ? c.pct.toFixed(2) + "%" : "—"}</td>
        </tr>
      `).join("");

      const badgeLabel = r.isSpecial ? "Special" : (r.isRunoff ? "Runoff" : "General");
      const distLbl = `${currentPoint.state}-${r.district}`;
      parts.push(`
        <div class="race-card">
          <div class="race-header">
            <span class="race-title">${esc(r.year)} ${esc(distLbl)} <span class="muted">(${badgeLabel})</span></span>
            ${r.margin ? `<span class="margin-pill ${marginClass(r.margin)}">${esc(r.margin)}</span>` : ""}
          </div>
          <table class="cand-table"><tbody>${rows}</tbody></table>
          ${r.note ? `<div class="era-card-note" style="margin-top:6px;">${esc(r.note)}</div>` : ""}
          <div class="race-footer">
            <span><strong>Date:</strong> ${esc(r.date || r.year)} &middot; <strong>Total votes:</strong> ${r.totalVotes ? r.totalVotes.toLocaleString() : "N/A"}</span>
            <span><strong>Source:</strong> ${esc(r.source || "Official returns")}</span>
          </div>
        </div>
      `);
    }

    // Data gap notice if any congresses in this era have no digitized vote returns
    if (era.missingCongs && era.missingCongs.length) {
      const pre1920Missing = era.missingCongs.filter((c) => c < 67);
      const post1920Missing = era.missingCongs.filter((c) => c >= 67);
      let gapMsg = "";
      if (pre1920Missing.length) {
        gapMsg = `Digitized district-level vote totals for pre-1920 U.S. House elections outside California are not included in this build (missing ${pre1920Missing.length} Congress${pre1920Missing.length > 1 ? "es" : ""}: ${ordinal(pre1920Missing[0])}${pre1920Missing.length > 1 ? "–" + ordinal(pre1920Missing[pre1920Missing.length - 1]) : ""}).`;
      } else if (post1920Missing.length) {
        gapMsg = `Vote totals were not found in the source datasets for ${post1920Missing.map(ordinal).join(", ")} Congress.`;
      }

      let memHtml = "";
      if (era.pre1920Members && era.pre1920Members.length) {
        const items = era.pre1920Members.slice(0, 16).map((m) =>
          `<div><strong>${ordinal(m.congress)}</strong> (${esc(m.years)}): ${esc(m.name)} <span class="party-tag ${partyClass(m.partyAbbr)}">${esc(m.partyAbbr)}</span></div>`
        ).join("");
        memHtml = `<div class="gap-members"><div class="muted" style="margin-bottom:4px;">Representatives who served (Voteview; vote totals not digitized):</div>${items}</div>`;
      }

      parts.push(`
        <div class="gap-card">
          <div class="gap-title">Election Results Data Gap</div>
          <div>${esc(gapMsg)}</div>
          ${memHtml}
        </div>
      `);
    }

    panelResults.innerHTML = parts.join("");
  }

  function renderAllErasList() {
    const votingCount = currentEras.filter((e) => !e.isPreStatehood).length;
    tabEras.textContent = `All ${votingCount} Eras`;
    const html = currentEras.map((e, i) => `
      <button type="button" class="era-list-item ${i === currentIdx ? "active" : ""}" data-idx="${i}">
        <span class="era-list-left">
          <span class="era-list-title">${esc(e.title)}</span>
          <span class="era-list-sub">${esc(e.subtitle)}</span>
        </span>
        <span class="era-list-badge">${e.isPreStatehood ? "Pre-state" : `${e.races.length} race${e.races.length === 1 ? "" : "s"}`}</span>
      </button>
    `).join("");
    panelEras.innerHTML = html;
    for (const btn of panelEras.querySelectorAll(".era-list-item")) {
      btn.addEventListener("click", () => {
        renderEra(Number(btn.dataset.idx), true);
        switchTab("results");
      });
    }
  }

  function switchTab(name) {
    const isRes = name === "results";
    tabResults.classList.toggle("active", isRes);
    tabEras.classList.toggle("active", !isRes);
    panelResults.classList.toggle("hidden", !isRes);
    panelEras.classList.toggle("hidden", isRes);
  }

  function updateUrl(pt) {
    const params = new URLSearchParams();
    params.set("state", pt.state);
    params.set("lat", pt.lat.toFixed(6));
    params.set("lon", pt.lon.toFixed(6));
    if (pt.address) params.set("addr", pt.address);
    const newUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState(null, "", newUrl);
  }

  async function selectLocation(lat, lon, addressLabel, knownState = null, geocoderNote = "") {
    try {
      setStatus("Loading state boundary index...");
      await loadStatesIndex();
      const state = knownState || findStateForPoint(lat, lon);
      if (!state) {
        setStatus("Point is outside the 50 U.S. states and DC.", true);
        return;
      }

      setStatus(`Loading ${state} historical boundaries & returns...`);
      const [shapes, results] = await Promise.all([
        loadStateShapes(state),
        loadStateResults(state)
      ]);

      currentPoint = { lat, lon, state, address: addressLabel || `${lat.toFixed(5)}, ${lon.toFixed(5)}` };
      addrInput.value = currentPoint.address;
      renderPin(lat, lon, currentPoint.address);

      currentEras = computeErasForPoint(shapes, results, lat, lon);
      const votingCount = currentEras.filter((e) => !e.isPreStatehood).length;
      if (!currentEras.length) {
        setStatus(`No congressional district shapes matched that point in ${state}.`, true);
        return;
      }

      timelineBar.classList.remove("hidden");
      tabsEl.classList.remove("hidden");
      renderAllErasList();
      // Start on the latest era (120th Congress / 2027)
      renderEra(currentEras.length - 1, true);
      updateUrl(currentPoint);

      const srcTxt = geocoderNote ? ` (${geocoderNote})` : "";
      setStatus(`${state} · ${votingCount} district era${votingCount === 1 ? "" : "s"} found${srcTxt}`);
    } catch (err) {
      console.error(err);
      setStatus("Error: " + err.message, true);
    }
  }

  // --- Event listeners ---
  searchForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = addrInput.value.trim();
    if (!q) return;
    setStatus("Geocoding address...");
    try {
      const geo = await geocodeQuery(q);
      await selectLocation(geo.lat, geo.lon, geo.address, geo.state, geo.geocoder);
    } catch (err) {
      setStatus("Could not geocode address: " + err.message, true);
    }
  });

  for (const chip of document.querySelectorAll(".preset-chip")) {
    chip.addEventListener("click", () => {
      selectLocation(
        Number(chip.dataset.lat),
        Number(chip.dataset.lon),
        chip.dataset.addr,
        chip.dataset.state,
        "Preset"
      );
    });
  }

  map.on("click", (e) => {
    selectLocation(e.latlng.lat, e.latlng.lng, `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`, null, "Map click");
  });

  eraSlider.addEventListener("input", () => renderEra(Number(eraSlider.value), false));
  btnPrev.addEventListener("click", () => renderEra(currentIdx - 1, false));
  btnNext.addEventListener("click", () => renderEra(currentIdx + 1, false));

  document.addEventListener("keydown", (e) => {
    if (document.activeElement === addrInput) return;
    if (!currentEras.length) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); renderEra(currentIdx - 1, false); }
    else if (e.key === "ArrowRight") { e.preventDefault(); renderEra(currentIdx + 1, false); }
  });

  btnFitDistrict.addEventListener("click", fitCurrentDistrict);
  btnZoomAddr.addEventListener("click", () => {
    if (currentPoint) map.setView([currentPoint.lat, currentPoint.lon], 13);
  });
  btnGhost.addEventListener("click", () => {
    showGhost = !showGhost;
    btnGhost.classList.toggle("active", showGhost);
    renderEra(currentIdx, false);
  });
  btnBasemap.addEventListener("click", () => {
    isSatellite = !isSatellite;
    if (isSatellite) {
      map.removeLayer(osmLayer);
      esriLayer.addTo(map);
      btnBasemap.textContent = "OSM Map";
      btnBasemap.classList.add("active");
    } else {
      map.removeLayer(esriLayer);
      osmLayer.addTo(map);
      btnBasemap.textContent = "Satellite";
      btnBasemap.classList.remove("active");
    }
  });

  tabResults.addEventListener("click", () => switchTab("results"));
  tabEras.addEventListener("click", () => switchTab("eras"));

  // --- Boot from URL query params ---
  (async () => {
    await loadStatesIndex().catch(() => {});
    const p = new URLSearchParams(window.location.search);
    const lat = parseFloat(p.get("lat"));
    const lon = parseFloat(p.get("lon"));
    const st = p.get("state");
    const addr = p.get("addr");
    if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
      await selectLocation(lat, lon, addr || `${lat.toFixed(5)}, ${lon.toFixed(5)}`, st || null, "URL");
    }
  })();
})();
