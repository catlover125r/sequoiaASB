// Room-coordinate calibration editor -- open the app with ?edit=1.
//
// This is an internal tool, not something parents see. It shows every room
// on the current floor as a draggable, labeled dot on the real map image, so
// mis-placed rooms (mainly the A-wing right now -- see extract_rooms.py) can
// be dragged into place by eye and exported back into public/data/rooms.json.
// It is also how the map recovers after the base PDF is redrawn: re-run
// `npm run build:rooms`, then use this page to fix whatever moved.
import { MapStage } from "./map.js";

export async function initEditor() {
  document.body.innerHTML = "";
  document.body.classList.add("editor");

  const toolbar = document.createElement("div");
  toolbar.className = "editor-toolbar";
  toolbar.innerHTML = `
    <h1>Room calibration</h1>
    <button type="button" data-floor="1" class="floor-btn primary">Floor 1</button>
    <button type="button" data-floor="2" class="floor-btn">Floor 2</button>
    <label><input type="checkbox" id="est-only"> Estimated only</label>
    <input type="text" id="filter" placeholder="Filter room code…">
    <button type="button" id="export-btn" class="primary">Download rooms.json</button>
    <button type="button" id="copy-btn">Copy JSON</button>
    <span class="count" id="count"></span>
  `;

  const viewport = document.createElement("div");
  const chips = document.createElement("div");
  chips.className = "editor-chips";

  const exportPanel = document.createElement("details");
  exportPanel.className = "editor-export";
  exportPanel.innerHTML = `<summary>Raw JSON (manual copy fallback)</summary><textarea id="json-out" readonly></textarea>`;

  document.body.append(toolbar, viewport, chips, exportPanel);

  const rooms = await fetch("/schedulefinder/data/rooms.json").then((r) => r.json());

  const stage1 = new MapStage(viewport, { imageSrc: "/schedulefinder/img/floor1.png", draggable: true });
  await stage1.ready();
  const stage2Container = document.createElement("div");
  const stage2 = new MapStage(stage2Container, { imageSrc: "/schedulefinder/img/floor2.png", draggable: true });
  await stage2.ready();
  stage2Container.hidden = true;
  viewport.after(stage2Container);

  let floor = 1;
  let estimatedOnly = false;
  let filterText = "";

  function activeStage() {
    return floor === 1 ? stage1 : stage2;
  }

  function visibleRooms() {
    return Object.entries(rooms).filter(([code, r]) => {
      if (r.floor !== floor) return false;
      if (estimatedOnly && !r.estimated) return false;
      if (filterText && !code.toLowerCase().includes(filterText.toLowerCase())) return false;
      return true;
    });
  }

  function render() {
    const entries = visibleRooms();
    const dots = entries.map(([code, r]) => ({ id: code, x: r.x, y: r.y, floor: r.floor, label: code, estimated: r.estimated }));
    activeStage().setDots(dots);

    chips.innerHTML = "";
    for (const [code, r] of entries) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "editor-chip" + (r.estimated ? " is-estimated" : "");
      chip.innerHTML = `<span class="dot-swatch" style="background:${r.floor === 1 ? "var(--floor1)" : "var(--floor2)"}"></span>${code}`;
      chip.addEventListener("click", () => {
        activeStage().focusOn(rooms[code].x, rooms[code].y, 2.6);
        activeStage().flashDot(code);
      });
      chips.appendChild(chip);
    }

    document.getElementById("count").textContent = `${entries.length} rooms shown / ${Object.keys(rooms).length} total`;
    updateJsonOut();
  }

  function updateJsonOut() {
    document.getElementById("json-out").value = JSON.stringify(sortedRooms(), null, 2);
  }

  function sortedRooms() {
    return Object.fromEntries(Object.entries(rooms).sort(([a], [b]) => a.localeCompare(b)));
  }

  stage1.onDotDrag((code, x, y) => {
    rooms[code].x = Math.round(x * 10000) / 10000;
    rooms[code].y = Math.round(y * 10000) / 10000;
    updateJsonOut();
  });
  stage2.onDotDrag((code, x, y) => {
    rooms[code].x = Math.round(x * 10000) / 10000;
    rooms[code].y = Math.round(y * 10000) / 10000;
    updateJsonOut();
  });

  toolbar.querySelectorAll(".floor-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      floor = Number(btn.dataset.floor);
      toolbar.querySelectorAll(".floor-btn").forEach((b) => b.classList.toggle("primary", b === btn));
      viewport.hidden = floor !== 1;
      stage2Container.hidden = floor !== 2;
      render();
      activeStage().fitToContain();
    });
  });

  document.getElementById("est-only").addEventListener("change", (e) => {
    estimatedOnly = e.target.checked;
    render();
  });
  document.getElementById("filter").addEventListener("input", (e) => {
    filterText = e.target.value;
    render();
  });

  document.getElementById("export-btn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(sortedRooms(), null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "rooms.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  document.getElementById("copy-btn").addEventListener("click", async () => {
    const text = JSON.stringify(sortedRooms(), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      const btn = document.getElementById("copy-btn");
      const original = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => (btn.textContent = original), 1200);
    } catch {
      alert("Clipboard blocked -- copy from the JSON box below instead.");
    }
  });

  render();
}
