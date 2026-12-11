import { MapStage } from "./map.js";

const els = {
  search: document.getElementById("search-screen"),
  schedule: document.getElementById("schedule-screen"),
  notFound: document.getElementById("not-found"),
  input: document.getElementById("search-input"),
  enterBtn: document.getElementById("enter-btn"),
  backBtn: document.getElementById("back-btn"),
  notFoundBack: document.getElementById("not-found-back"),
  schedHeader: document.querySelector(".sched-header"),
  schedName: document.getElementById("sched-name"),
  schedMeta: document.getElementById("sched-meta"),
  floorTabs: document.getElementById("floor-tabs"),
  periodList: document.getElementById("period-list"),
  viewport1: document.getElementById("map-viewport-1"),
  viewport2: document.getElementById("map-viewport-2"),
  locateBtn: document.getElementById("locate-btn"),
  locateStatus: document.getElementById("locate-status"),
};

const ID_LENGTH = 6;

let ROOMS = {};
let BELL = {};
let GEO = null; // two-point GPS calibration for floor1, or null if unavailable -- see public/data/geo.json
let stage1, stage2;
let activeFloor = 1;
let currentSchedule = null; // {rooms: Map(room -> {floor,x,y,periods:[...]})}
let locateWatchId = null;
let hasCenteredOnLocation = false;

// The bell schedule is a special one-night walk-through schedule, not the
// school's regular daily bell times -- showing "6:50–7:00 PM" for period 1
// on a random Tuesday would read as the real daily schedule and be wrong.
// Gate it to BELL.date (see bell.json) so times and the "NOW" highlight
// only ever appear on the actual event date.
function isEventDay(date) {
  if (!BELL.date) return true; // no date configured -- don't block, e.g. bell.json still empty during setup
  const [y, m, d] = BELL.date.split("-").map(Number);
  return date.getFullYear() === y && date.getMonth() + 1 === m && date.getDate() === d;
}

function periodTimeRange(period) {
  const now = nowForSchedule();
  if (!isEventDay(now)) return "";
  const b = BELL[period];
  if (!b) return "";
  const fmt = (hhmm) => {
    const [h, m] = hhmm.split(":").map(Number);
    const period12 = h % 12 === 0 ? 12 : h % 12;
    const ampm = h < 12 ? "AM" : "PM";
    return `${period12}:${String(m).padStart(2, "0")} ${ampm}`;
  };
  return `${fmt(b.start)}–${fmt(b.end)}`;
}

// ?now= accepts either "HH:MM" (today's date, the usual case for spot
// -checking a time) or a full "YYYY-MM-DDTHH:MM" to also pretend it's a
// different day -- e.g. ?now=2026-09-17T19:22 to preview event day from
// any date, since isEventDay() above would otherwise hide everything.
function nowForSchedule() {
  const override = new URLSearchParams(location.search).get("now");
  if (!override) return new Date();
  const full = override.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2})$/);
  if (full) {
    const [, y, mo, d, h, m] = full.map(Number);
    return new Date(y, mo - 1, d, h, m);
  }
  if (/^\d{1,2}:\d{2}$/.test(override)) {
    const [h, m] = override.split(":").map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d;
  }
  return new Date();
}

// Returns every period whose bell-schedule window contains "now" -- usually
// just one, but periods 0 and 7 can share a single walk-through slot (a
// student only ever has one or the other), so this can't stop at the first
// match. JS enumerates integer-like object keys ("0".."7") in ascending
// numeric order regardless of the source file's key order, so a naive
// "return the first match" would always resolve a shared 0/7 slot to "0" --
// silently never highlighting period 7 for any student who only has that one.
function currentPeriods() {
  const now = nowForSchedule();
  if (!isEventDay(now)) return new Set();
  const mins = now.getHours() * 60 + now.getMinutes();
  const matches = new Set();
  for (const [period, range] of Object.entries(BELL)) {
    if (!range || !range.start || !range.end) continue;
    const [sh, sm] = range.start.split(":").map(Number);
    const [eh, em] = range.end.split(":").map(Number);
    const start = sh * 60 + sm;
    const end = eh * 60 + em;
    if (mins >= start && mins < end) matches.add(period);
  }
  return matches;
}

// ---------------- Search screen ----------------
// No names or lookups happen until a full-length ID is submitted -- the
// Enter button only appears once the input reaches ID_LENGTH digits, and
// clicking it is what reveals the student's name (via showSchedule's fetch
// to /api/schedule?id=).

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function selectStudent(id) {
  history.pushState({ id }, "", `?id=${encodeURIComponent(id)}`);
  showSchedule(id);
}

// ---------------- Schedule screen ----------------

function showScreen(name) {
  els.search.hidden = name !== "search";
  els.schedule.hidden = name !== "schedule";
  els.notFound.hidden = name !== "notFound";
}

async function ensureStages() {
  if (stage1) return;
  stage1 = new MapStage(els.viewport1, { imageSrc: "/schedulefinder/img/floor1.png" });
  stage2 = new MapStage(els.viewport2, { imageSrc: "/schedulefinder/img/floor2.png" });
  stage1.onDotClick((room) => focusRoom(room));
  stage2.onDotClick((room) => focusRoom(room));
  await Promise.all([stage1.ready(), stage2.ready()]);
}

async function showSchedule(id) {
  await ensureStages();
  let data;
  try {
    const res = await fetch(`/api/schedule?id=${encodeURIComponent(id)}`);
    if (!res.ok) {
      showScreen("notFound");
      return;
    }
    data = await res.json();
  } catch {
    showScreen("notFound");
    return;
  }

  showScreen("schedule");
  els.schedName.textContent = `${data.first} ${data.last}`;
  els.schedMeta.textContent = `Grade ${data.grade} · ID ${data.id}`;

  // Group periods by room so two classes in the same room become one dot.
  const byRoom = new Map();
  for (const entry of data.schedule) {
    if (!byRoom.has(entry.room)) byRoom.set(entry.room, []);
    byRoom.get(entry.room).push(entry.period);
  }

  const nowPeriods = currentPeriods();
  const floorsUsed = new Set();
  const dotsByFloor = { 1: [], 2: [] };
  for (const [room, periods] of byRoom) {
    const geo = ROOMS[room];
    if (!geo) continue;
    floorsUsed.add(geo.floor);
    dotsByFloor[geo.floor].push({
      id: room,
      x: geo.x,
      y: geo.y,
      floor: geo.floor,
      label: periods.join("·"),
      current: periods.some((p) => nowPeriods.has(p)),
    });
  }
  stage1.setDots(dotsByFloor[1]);
  stage2.setDots(dotsByFloor[2]);

  currentSchedule = { byRoom, floorsUsed };

  const showTabs = floorsUsed.size > 1;
  els.floorTabs.hidden = !showTabs;
  if (!showTabs) {
    els.floorTabs.querySelectorAll(".floor-tab").forEach((b) => b.hidden = !floorsUsed.has(Number(b.dataset.floor)));
  } else {
    els.floorTabs.querySelectorAll(".floor-tab").forEach((b) => b.hidden = false);
  }

  // Land on the whole floor zoomed out ("full campus"), not zoomed into a
  // specific period -- tapping a card or dot is what zooms in from here.
  // Still pick a sensible default floor tab: whichever has the current
  // period, else whichever has the first period, else floor 1.
  const sorted = [...data.schedule].sort((a, b) => Number(a.period) - Number(b.period));
  const nowEntry = sorted.find((e) => nowPeriods.has(e.period) && ROOMS[e.room]);
  const firstMapped = sorted.find((e) => ROOMS[e.room]);
  const focusEntry = nowEntry || firstMapped;
  setActiveFloor(focusEntry ? ROOMS[focusEntry.room].floor : 1, null);

  renderPeriodList(sorted, nowPeriods);

  requestAnimationFrame(() => {
    document.documentElement.style.setProperty("--header-h", els.schedHeader.offsetHeight + "px");
  });
}

function setActiveFloor(floor, focusRoomCode) {
  activeFloor = floor;
  els.viewport1.hidden = floor !== 1;
  els.viewport2.hidden = floor !== 2;
  els.floorTabs.querySelectorAll(".floor-tab").forEach((b) => {
    b.setAttribute("aria-selected", String(Number(b.dataset.floor) === floor));
  });
  // The locate button/status live in whichever viewport is currently
  // visible -- appendChild() here just relocates the existing elements
  // (not a clone), so there's one button whose state stays consistent
  // regardless of which floor tab it's currently sitting in.
  const activeViewport = floor === 1 ? els.viewport1 : els.viewport2;
  activeViewport.append(els.locateBtn, els.locateStatus);
  const stage = floor === 1 ? stage1 : stage2;
  if (focusRoomCode && ROOMS[focusRoomCode]) {
    const g = ROOMS[focusRoomCode];
    stage.focusOn(g.x, g.y);
  } else {
    stage.fitToContain();
  }
}

function focusRoom(room) {
  const geo = ROOMS[room];
  if (!geo) return;
  const stage = geo.floor === 1 ? stage1 : stage2;
  if (geo.floor !== activeFloor) setActiveFloor(geo.floor, room);
  else stage.focusOn(geo.x, geo.y, stage.getCurrentScale());
  stage.flashDot(room);
}

// ---------------- "Locate me" ----------------
// Floor 1 only -- floor2.png is a different scale/crop and GPS can't tell
// floors apart anyway. Affine fit (least squares over 6 real-world points,
// see public/data/geo.json) from (lat, lng) to normalized map x/y -- this
// also captures the campus map's rotation relative to true north, which an
// earlier 2-point axis-aligned version couldn't.

function geoToNormalized(lat, lng) {
  const { ax, bx, cx, ay, by, cy } = GEO.transform;
  return { x: ax * lat + bx * lng + cx, y: ay * lat + by * lng + cy };
}

function showLocateStatus(text) {
  els.locateStatus.textContent = text;
  els.locateStatus.hidden = false;
  clearTimeout(showLocateStatus._t);
  showLocateStatus._t = setTimeout(() => (els.locateStatus.hidden = true), 4000);
}

function stopLocate() {
  if (locateWatchId != null) navigator.geolocation.clearWatch(locateWatchId);
  locateWatchId = null;
  els.locateBtn.classList.remove("active");
  stage1.clearUserLocation();
}

// Consumer GPS jitters several meters between fixes even standing still,
// which reads as the dot jumping around on a building-scale map -- and it's
// worse here than usual because geo.json's two calibration points (B-9,
// GPS jitters several meters between fixes even standing still. Two things
// damp that: reject fixes too poor to be worth showing, and ease toward
// each accepted fix rather than snapping to it, trusting good-accuracy
// fixes more than marginal ones (paired with the CSS transition on
// .you-here-wrap for the actual glide).
const LOCATE_MAX_ACCURACY_M = 35;
let smoothedLat = null;
let smoothedLng = null;

function startLocate() {
  // The marker only ever lives on stage1 -- geo.json's calibration is
  // floor1-only. Switch there first so tapping the button from Floor 2
  // actually shows something instead of tracking invisibly behind it.
  if (activeFloor !== 1) setActiveFloor(1, null);
  hasCenteredOnLocation = false;
  smoothedLat = null;
  smoothedLng = null;
  els.locateBtn.classList.add("active");
  locateWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      if (accuracy != null && accuracy > LOCATE_MAX_ACCURACY_M) return;

      if (smoothedLat == null) {
        smoothedLat = latitude;
        smoothedLng = longitude;
      } else {
        // Trust a precise fix (small accuracy) more than a marginal one.
        const alpha = Math.max(0.1, Math.min(0.6, 15 / (accuracy || 15)));
        smoothedLat += alpha * (latitude - smoothedLat);
        smoothedLng += alpha * (longitude - smoothedLng);
      }

      const { x, y } = geoToNormalized(smoothedLat, smoothedLng);
      stage1.setUserLocation(x, y);
      if (!hasCenteredOnLocation) {
        stage1.focusOn(x, y);
        hasCenteredOnLocation = true;
      }
    },
    (err) => {
      stopLocate();
      showLocateStatus(err.code === err.PERMISSION_DENIED ? "Location access denied." : "Couldn't get your location.");
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
  );
}

function toggleLocate() {
  if (locateWatchId != null) {
    stopLocate();
  } else {
    startLocate();
  }
}

function renderPeriodList(sortedSchedule, nowPeriods) {
  els.periodList.innerHTML = "";
  for (const entry of sortedSchedule) {
    const geo = ROOMS[entry.room];
    const isNow = nowPeriods.has(entry.period);
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "period-card" + (isNow ? " is-now" : "");

    const badge = document.createElement("div");
    badge.className = "period-badge" + (geo ? ` floor-${geo.floor}` : " no-map");
    badge.textContent = entry.period;

    const body = document.createElement("div");
    body.className = "period-body";
    const roomLabel = geo?.label || entry.room;
    body.innerHTML = `
      <p class="period-course">${escapeHtml(entry.teacher)}${isNow ? '<span class="now-pill">NOW</span>' : ""}</p>
      <p class="period-sub">
        <span>Room ${escapeHtml(roomLabel)}</span>
        ${!geo ? '<span class="no-map-note">location not on map yet</span>' : ""}
      </p>`;

    const time = document.createElement("div");
    time.className = "period-time";
    time.textContent = periodTimeRange(entry.period);

    btn.append(badge, body, time);
    if (geo) btn.addEventListener("click", () => focusRoom(entry.room));
    li.appendChild(btn);
    els.periodList.appendChild(li);
  }
}

// ---------------- Wiring ----------------

function goHome() {
  history.pushState({}, "", location.pathname);
  showScreen("search");
  els.input.value = "";
  els.enterBtn.disabled = true;
  els.input.focus();
}

els.input.addEventListener("input", (e) => {
  const digitsOnly = e.target.value.replace(/\D/g, "").slice(0, ID_LENGTH);
  if (digitsOnly !== e.target.value) e.target.value = digitsOnly;
  els.enterBtn.disabled = digitsOnly.length !== ID_LENGTH;
});
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && els.input.value.length === ID_LENGTH) selectStudent(els.input.value);
});
els.enterBtn.addEventListener("click", () => selectStudent(els.input.value));
els.backBtn.addEventListener("click", goHome);
els.notFoundBack.addEventListener("click", goHome);
els.floorTabs.addEventListener("click", (e) => {
  const btn = e.target.closest(".floor-tab");
  if (btn) setActiveFloor(Number(btn.dataset.floor), null);
});
els.locateBtn.addEventListener("click", toggleLocate);
window.addEventListener("popstate", () => syncFromUrl());

function syncFromUrl() {
  const id = new URLSearchParams(location.search).get("id");
  if (id) showSchedule(id);
  else showScreen("search");
}

async function init() {
  if (new URLSearchParams(location.search).get("edit")) {
    const { initEditor } = await import("./editor.js");
    initEditor();
    return;
  }

  const [rooms, bell, geo] = await Promise.all([
    fetch("/schedulefinder/data/rooms.json").then((r) => r.json()),
    fetch("/schedulefinder/data/bell.json").then((r) => r.json()),
    fetch("/schedulefinder/data/geo.json").then((r) => r.json()).catch(() => null),
  ]);
  ROOMS = rooms;
  BELL = bell;
  GEO = geo;
  if (GEO && navigator.geolocation) els.locateBtn.hidden = false;
  syncFromUrl();
}

init();
