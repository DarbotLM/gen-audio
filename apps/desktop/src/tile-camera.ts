/** Each card keeps a separate orthographic camera and layer selection. */
export function tileCamera(canvas: HTMLCanvasElement, refresh: () => void, signal: AbortSignal) {
  let yaw = -.55, elevation = .48, zoom = 1, panX = 0, panY = 0, spread = 1;
  let drag: { id: number; x: number; y: number; pan: boolean } | undefined;
  const hidden = new Set<string>();
  const bar = document.createElement("div");
  bar.className = "av-camera";
  const preset = document.createElement("select");
  preset.setAttribute("aria-label", "Cube camera");
  for (const name of ["Rotated", "From start", "From end", "Head on", "Top down", "Exploded", "Custom"]) {
    const item = new Option(name, name);
    item.disabled = name === "Custom";
    preset.add(item);
  }
  bar.append(preset);
  function change() {
    preset.value = "Custom";
    refresh();
  }
  function setView(name: string) {
    preset.value = name;
    yaw = name === "Rotated" || name === "Exploded" ? -.55 : 0;
    elevation = name === "Top down" ? Math.PI / 2 : name === "Head on" ? 0 : name === "Exploded" ? .23 : .48;
    spread = name === "Exploded" ? 2.4 : 1;
    if (name === "From start" || name === "From end") {
      yaw = name === "From start" ? Math.PI / 2 : -Math.PI / 2;
      elevation = 0;
    }
    zoom = 1;
    panX = panY = 0;
    refresh();
  }
  preset.onchange = () => setView(preset.value);
  function scale(factor: number) {
    zoom = Math.max(.45, Math.min(8, zoom * factor));
    change();
  }
  function action(name: string, title: string, fn: () => void) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.onclick = event => { event.stopPropagation(); fn(); };
    bar.append(button);
  }
  action("−", "Zoom out", () => scale(.8));
  action("+", "Zoom in", () => scale(1.25));
  action("Fit", "Reset camera", () => setView("Rotated"));
  action("All", "Show every layer", () => { hidden.clear(); refresh(); });
  canvas.tabIndex = 0;
  canvas.title = "Drag to orbit · Shift + drag to pan · Scroll to zoom · Double-click to fit";
  canvas.setAttribute("aria-description", canvas.title + " · Arrow keys rotate · Home resets");
  canvas.addEventListener("pointerdown", event => {
    if (drag || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, pan: event.shiftKey };
    event.stopPropagation();
  }, { signal });
  canvas.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    drag.x = event.clientX; drag.y = event.clientY;
    if (drag.pan) { panX += dx / canvas.clientWidth; panY += dy / canvas.clientHeight; }
    else { yaw += dx * .013; elevation += dy * .013; }
    change();
  }, { signal });
  canvas.addEventListener("lostpointercapture", event => { if (drag?.id === event.pointerId) drag = undefined; }, { signal });
  canvas.addEventListener("wheel", event => {
    event.preventDefault();
    event.stopPropagation();
    scale(Math.exp(-Math.sign(event.deltaY) * .14));
  }, { signal, passive: false });
  canvas.addEventListener("dblclick", () => setView("Rotated"), { signal });
  canvas.addEventListener("keydown", event => {
    if (!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","+","=","-","Home"].includes(event.key)) return;
    event.stopPropagation(); event.preventDefault();
    if (event.key === "Home") return setView("Rotated");
    if (event.key.length === 1) return scale(event.key === "-" ? .8 : 1.25);
    const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
    const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
    if (event.shiftKey) { panX += dx * .06; panY += dy * .06; }
    else { yaw += dx * .13; elevation += dy * .13; }
    change();
  }, { signal });
  function projection(width: number, height: number) {
    const c = Math.cos(yaw), s = Math.sin(yaw), ce = Math.cos(elevation), se = Math.sin(elevation);
    const span = 1.9 * Math.abs(c) + (16 / 9) * Math.abs(s);
    const depth = 1.9 * Math.abs(s) + (16 / 9) * Math.abs(c);
    const size = .92 * zoom * Math.min(width / span, height / (Math.abs(ce) * spread + Math.abs(se) * depth));
    return (t: number, f: number, z: number) => {
      const x = (t - .5) * 1.9, y = (f - .5) * (16 / 9), h = (z - .5) * spread;
      const d = x * s + y * c;
      return [width * (.5 + panX) + size * (x * c - y * s),
              height * (.5 + panY) - size * (h * ce + d * se), d * ce - h * se];
    };
  }
  return { bar, hidden, projection };
}
