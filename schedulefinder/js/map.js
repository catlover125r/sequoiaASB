// Pan/pinch-zoom map viewport with a layer of position-pinned dots that keep
// a constant screen size regardless of zoom (standard map-pin behavior).
// Used read-only by app.js (tap a dot / tap a card to focus) and in
// draggable mode by editor.js (drag a dot to reposition it).
//
// Coordinate spaces:
//   - "image space": natural pixels of the underlying PNG (0..naturalWidth, 0..naturalHeight)
//   - "normalized": 0..1 fractions of image space -- this is what rooms.json stores,
//     so it stays valid at any render resolution.
//   - "viewport space": CSS pixels within the fixed-size viewport element on screen.
//
// The stage element is sized to the image's natural pixels and positioned with
// `transform: translate(panX px, panY px) scale(totalScale)`, transform-origin 0 0.
// That means for a point at image-space (x, y):
//   viewportX = panX + totalScale * x
//   viewportY = panY + totalScale * y

const MAX_SCALE = 4;

export class MapStage {
  constructor(container, { imageSrc, draggable = false } = {}) {
    this.container = container;
    this.draggable = draggable;
    this.scale = 1; // interactive multiplier on top of fitScale
    this.fitScale = 1;
    this.minScale = 1; // how far out you're allowed to zoom -- recomputed per viewport size, see _recomputeFitScale
    this._dragMoved = false; // true once the current single-pointer gesture has moved past the tap threshold
    this.panX = 0;
    this.panY = 0;
    this.naturalW = 1;
    this.naturalH = 1;
    this.dots = new Map(); // id -> {el, x, y}
    this.activePointers = new Map();
    this.pinchStart = null;
    this.panStart = null;
    this.dragTarget = null; // {id, el} while dragging a dot in editor mode
    this._dotDragCb = null;
    this._dotClickCb = null;
    this._animClearTimer = null;
    this.userMarker = null;
    this._everValid = false; // true once fitScale has been computed at least once against a real (visible, non-zero) container size

    container.classList.add("map-viewport");
    this.stage = document.createElement("div");
    this.stage.className = "stage";
    this.img = document.createElement("img");
    this.img.alt = "";
    this.img.draggable = false;
    this.stage.appendChild(this.img);
    container.appendChild(this.stage);

    this._readyPromise = new Promise((resolve) => {
      this.img.addEventListener("load", () => {
        this.naturalW = this.img.naturalWidth;
        this.naturalH = this.img.naturalHeight;
        this.stage.style.width = this.naturalW + "px";
        this.stage.style.height = this.naturalH + "px";
        this._recomputeFitScale();
        this._applyTransform();
        resolve();
      });
    });
    this.img.src = imageSrc;

    this._resizeObserver = new ResizeObserver(() => {
      this._recomputeFitScale();
      this._applyTransform();
    });
    this._resizeObserver.observe(container);

    this._bindPointerEvents();
  }

  ready() {
    return this._readyPromise;
  }

  onDotClick(cb) {
    this._dotClickCb = cb;
  }

  onDotDrag(cb) {
    this._dotDragCb = cb;
  }

  _recomputeFitScale() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.fitScale = w / this.naturalW;
    // The floor images are portrait (taller than wide) inside a short, wide
    // viewport, so "fit width" alone still crops the top/bottom off. Let
    // zoom go out further, down to whatever scale fits the whole image
    // (width AND height) inside the viewport -- that's the "full campus" view.
    const containMultiplier = (h / this.naturalH) / this.fitScale;
    this.minScale = Math.min(1, containMultiplier);
  }

  get totalScale() {
    return this.fitScale * this.scale;
  }

  getCurrentScale() {
    return this.scale;
  }

  _applyTransform() {
    this.stage.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.totalScale})`;
    this.stage.style.setProperty("--inv-scale", String(1 / this.totalScale));
  }

  // Animates the next _applyTransform() (used for "jump to" moves: focusOn,
  // fitToContain, double-tap zoom). Live dragging/pinching never calls this
  // -- a CSS transition on those would lag behind the finger, so direct
  // gestures stay instant and only get cut short (_cutAnimation) in case one
  // starts while a jump's transition is still finishing.
  _animate(durationMs = 640) {
    this.stage.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
    // Dots counter-scale via var(--inv-scale) to stay a constant screen size
    // (see setDots). That value would otherwise jump to its final size
    // instantly while the stage's own zoom is still animating, making dots
    // visibly pop mid-transition -- this class (scoped to descendants, since
    // dots are recreated on every setDots() call) gives them a matching
    // transition for the duration of this jump only.
    this.stage.classList.add("jump-animating");
    clearTimeout(this._animClearTimer);
    this._animClearTimer = setTimeout(() => {
      this.stage.style.transition = "";
      this.stage.classList.remove("jump-animating");
    }, durationMs + 30);
  }

  _cutAnimation() {
    clearTimeout(this._animClearTimer);
    this.stage.style.transition = "";
    this.stage.classList.remove("jump-animating");
  }

  // Applies the pan/scale focusOn()/fitToContain() just computed.
  //
  // allowAnimation is false for fitToContain(): switching floor tabs (or
  // landing on a fresh student) should always snap straight to the default
  // view, never animate there. Animating it would transition from whatever
  // the stage happened to be showing last (a totally unrelated prior zoom,
  // possibly from a different room or a different student entirely) to the
  // fresh default view, which reads as "starts close and zooms out" for no
  // reason a visitor would understand. focusOn() (tapping a specific
  // period/dot) is the one intentional "zoom to this" move worth animating.
  //
  // Even then, it's only animated once this stage has had one *valid*
  // render already -- a viewport that's still display:none (a floor tab
  // never visited yet) measures clientWidth 0, which would make fitScale 0
  // and collapse the transform to nothing; animating the next call FROM
  // that collapsed nothing-state is what made dots look like they were
  // flying/zooming past you the very first time a floor was ever shown.
  _jumpTo(allowAnimation) {
    const isValidNow = this.fitScale > 0;
    if (allowAnimation && this._everValid && isValidNow) this._animate();
    else this._cutAnimation();
    this._applyTransform();
    if (isValidNow) this._everValid = true;
  }

  _clampPan() {
    const vw = this.container.clientWidth;
    const vh = this.container.clientHeight;
    const sw = this.naturalW * this.totalScale;
    const sh = this.naturalH * this.totalScale;
    const margin = 60; // allow a little overscroll so edge rooms aren't glued to the wall

    // When the scaled image is smaller than the viewport on an axis (zoomed
    // out at or near minScale), center it on that axis instead of clamping
    // to a margin-based range -- otherwise minX/maxX collapse to the same
    // value and every pan snaps straight back to one fixed corner.
    let minX, maxX;
    if (sw <= vw) {
      minX = maxX = (vw - sw) / 2;
    } else {
      minX = vw - margin - sw;
      maxX = margin;
    }
    let minY, maxY;
    if (sh <= vh) {
      minY = maxY = (vh - sh) / 2;
    } else {
      minY = vh - margin - sh;
      maxY = margin;
    }
    this.panX = Math.max(minX, Math.min(maxX, this.panX));
    this.panY = Math.max(minY, Math.min(maxY, this.panY));
  }

  // Center normalized point (nx, ny) in the viewport, animated. Default
  // zoom (targetScale omitted) is 2x the "whole campus" fit-contain level --
  // enough that about half the image's height is visible, a consistent,
  // viewport-relative amount rather than one fixed number that's too much
  // or too little zoom depending on screen size.
  focusOn(nx, ny, targetScale = null) {
    // The container may have been display:none (hidden tab/screen) when the
    // image first loaded, which would have cached a bogus fitScale of 0 --
    // recompute against the live layout right before using it. This also
    // has to happen before resolving the default targetScale, since that
    // depends on a fresh this.minScale.
    this._recomputeFitScale();
    if (targetScale == null) targetScale = 2 * this.minScale;
    this.scale = Math.max(this.minScale, Math.min(MAX_SCALE, targetScale));
    const vw = this.container.clientWidth;
    const vh = this.container.clientHeight;
    const x = nx * this.naturalW;
    const y = ny * this.naturalH;
    this.panX = vw / 2 - this.totalScale * x;
    this.panY = vh / 2 - this.totalScale * y;
    this._clampPan();
    this._jumpTo(true);
  }

  // The "whole campus" default view -- zooms out as far as the viewport
  // allows (see minScale) and centers the image. Always instant, never
  // animated -- see _jumpTo().
  fitToContain() {
    this._recomputeFitScale();
    this.scale = this.minScale;
    const vw = this.container.clientWidth;
    const vh = this.container.clientHeight;
    this.panX = (vw - this.naturalW * this.totalScale) / 2;
    this.panY = (vh - this.naturalH * this.totalScale) / 2;
    this._clampPan();
    this._jumpTo(false);
  }

  screenToNormalized(clientX, clientY) {
    const rect = this.container.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    const x = (vx - this.panX) / this.totalScale;
    const y = (vy - this.panY) / this.totalScale;
    return { x: x / this.naturalW, y: y / this.naturalH };
  }

  _zoomAround(clientX, clientY, newScale) {
    const rect = this.container.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    const imgX = (vx - this.panX) / this.totalScale;
    const imgY = (vy - this.panY) / this.totalScale;
    this.scale = Math.max(this.minScale, Math.min(MAX_SCALE, newScale));
    this.panX = vx - this.totalScale * imgX;
    this.panY = vy - this.totalScale * imgY;
    this._clampPan();
    this._applyTransform();
  }

  // --- Dots -----------------------------------------------------------
  setDots(dots) {
    this.stage.querySelectorAll(".dot").forEach((el) => el.remove());
    this.dots.clear();
    for (const d of dots) {
      const wrap = document.createElement("div");
      wrap.className = "dot";
      wrap.style.left = d.x * 100 + "%";
      wrap.style.top = d.y * 100 + "%";
      const visual = document.createElement("div");
      visual.className =
        `dot-visual dot-floor-${d.floor}` + (d.current ? " dot-current" : "") + (d.estimated ? " dot-estimated" : "");
      visual.textContent = d.label;
      wrap.appendChild(visual);
      wrap.dataset.id = d.id;
      this.stage.appendChild(wrap);
      this.dots.set(d.id, { el: wrap, x: d.x, y: d.y });

      if (this.draggable) {
        visual.style.cursor = "grab";
        visual.addEventListener("pointerdown", (e) => {
          e.stopPropagation();
          visual.setPointerCapture(e.pointerId);
          this.dragTarget = { id: d.id, el: wrap };
          visual.style.cursor = "grabbing";
        });
      } else {
        visual.style.cursor = "pointer";
        visual.addEventListener("click", () => {
          // Touch browsers synthesize a click after pointerup even when the
          // finger dragged across the screen first. Without this guard, a pan
          // gesture that happens to end on top of a dot re-triggers focusOn()
          // and the map jumps straight back to that dot instead of staying
          // where the user just dragged it.
          if (this._dragMoved) return;
          this._dotClickCb && this._dotClickCb(d.id);
        });
      }
    }
  }

  flashDot(id) {
    const entry = this.dots.get(id);
    if (!entry) return;
    const visual = entry.el.querySelector(".dot-visual");
    visual.classList.remove("dot-selected");
    // force reflow so the animation restarts if it's already mid-flash
    void visual.offsetWidth;
    visual.classList.add("dot-selected");
  }

  // --- "You are here" marker -------------------------------------------
  // Separate from the dots Map/`.dot` elements above so it survives
  // setDots() re-renders (which wipe and rebuild period dots on every
  // schedule change) instead of needing to be re-added after each one.
  setUserLocation(nx, ny) {
    if (!this.userMarker) {
      this.userMarker = document.createElement("div");
      this.userMarker.className = "you-here-wrap";
      const dot = document.createElement("div");
      dot.className = "you-here-dot";
      this.userMarker.appendChild(dot);
      this.stage.appendChild(this.userMarker);
    }
    this.userMarker.style.left = nx * 100 + "%";
    this.userMarker.style.top = ny * 100 + "%";
  }

  clearUserLocation() {
    if (this.userMarker) {
      this.userMarker.remove();
      this.userMarker = null;
    }
  }

  // --- Pointer / gesture handling --------------------------------------
  _bindPointerEvents() {
    const el = this.container;
    el.addEventListener("pointerdown", (e) => {
      if (this.dragTarget) return; // a dot grabbed the pointer instead
      this._cutAnimation(); // a real touch/drag starting takes over from any in-flight jump animation
      el.setPointerCapture(e.pointerId);
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activePointers.size === 1) {
        this.panStart = { x: e.clientX, y: e.clientY, panX: this.panX, panY: this.panY };
        this._dragMoved = false;
      } else if (this.activePointers.size === 2) {
        this.pinchStart = this._snapshotPinch();
      }
    });

    el.addEventListener("pointermove", (e) => {
      if (this.dragTarget) {
        const { x, y } = this.screenToNormalized(e.clientX, e.clientY);
        const nx = Math.max(0, Math.min(1, x));
        const ny = Math.max(0, Math.min(1, y));
        this.dragTarget.el.style.left = nx * 100 + "%";
        this.dragTarget.el.style.top = ny * 100 + "%";
        const entry = this.dots.get(this.dragTarget.id);
        if (entry) { entry.x = nx; entry.y = ny; }
        this._dotDragCb && this._dotDragCb(this.dragTarget.id, nx, ny);
        return;
      }
      if (!this.activePointers.has(e.pointerId)) return;
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activePointers.size === 1 && this.panStart) {
        const dx = e.clientX - this.panStart.x;
        const dy = e.clientY - this.panStart.y;
        if (Math.hypot(dx, dy) > 6) this._dragMoved = true;
        this.panX = this.panStart.panX + dx;
        this.panY = this.panStart.panY + dy;
        this._clampPan();
        this._applyTransform();
      } else if (this.activePointers.size === 2 && this.pinchStart) {
        this._applyPinch();
      }
    });

    const release = (e) => {
      if (this.dragTarget) {
        this.dragTarget.el.querySelector(".dot-visual").style.cursor = "grab";
        this.dragTarget = null;
        return;
      }
      this.activePointers.delete(e.pointerId);
      if (this.activePointers.size === 1) {
        const [[, p]] = this.activePointers;
        this.panStart = { x: p.x, y: p.y, panX: this.panX, panY: this.panY };
        this.pinchStart = null;
      } else if (this.activePointers.size === 0) {
        this.panStart = null;
      }
    };
    el.addEventListener("pointerup", release);
    el.addEventListener("pointercancel", release);

    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const next = this.scale * (1 - e.deltaY * 0.0015);
        this._zoomAround(e.clientX, e.clientY, next);
      },
      { passive: false }
    );

    let lastTap = 0;
    el.addEventListener("pointerup", (e) => {
      const now = Date.now();
      if (now - lastTap < 300) {
        const next = this.scale > this.minScale + 0.4 ? this.minScale : 2.4;
        this._animate();
        this._zoomAround(e.clientX, e.clientY, next);
      }
      lastTap = now;
    });
  }

  _snapshotPinch() {
    const pts = [...this.activePointers.values()];
    const dx = pts[0].x - pts[1].x;
    const dy = pts[0].y - pts[1].y;
    return {
      dist: Math.hypot(dx, dy) || 1,
      scale0: this.scale,
      panX0: this.panX,
      panY0: this.panY,
      midX0: (pts[0].x + pts[1].x) / 2,
      midY0: (pts[0].y + pts[1].y) / 2,
    };
  }

  _applyPinch() {
    const pts = [...this.activePointers.values()];
    const dx = pts[0].x - pts[1].x;
    const dy = pts[0].y - pts[1].y;
    const dist = Math.hypot(dx, dy) || 1;
    const midX = (pts[0].x + pts[1].x) / 2;
    const midY = (pts[0].y + pts[1].y) / 2;

    const { dist: d0, scale0, panX0, panY0, midX0, midY0 } = this.pinchStart;
    const newScale = Math.max(this.minScale, Math.min(MAX_SCALE, scale0 * (dist / d0)));

    // image-space point that was under the gesture's original midpoint
    const rect = this.container.getBoundingClientRect();
    const totalScale0 = this.fitScale * scale0;
    const imgX = (midX0 - rect.left - panX0) / totalScale0;
    const imgY = (midY0 - rect.top - panY0) / totalScale0;

    this.scale = newScale;
    const totalScale1 = this.totalScale;
    this.panX = midX - rect.left - totalScale1 * imgX;
    this.panY = midY - rect.top - totalScale1 * imgY;
    this._clampPan();
    this._applyTransform();
  }
}
