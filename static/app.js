const byId = (id) => document.getElementById(id);
const video = byId("video");
const cameraPicker = byId("camera-device");
const templateCamera = byId("template-camera");
const templateCameraFrame = byId("template-camera-frame");
const templateVideo = byId("template-video");
const templateCameraPicker = byId("template-camera-device");
const templateZoom = byId("template-zoom");
const templateCapture = byId("capture-template");
const templateRotateLeft = byId("rotate-template-left");
const templateRotateRight = byId("rotate-template-right");
const cameraPreference = "cardscan-webcam";
const templateStage = byId("template-stage");
const templatePaper = byId("template-paper");
const templateImage = byId("template-image");
const templateImageZoom = byId("template-image-zoom");
const templatePan = byId("pan-template-image");
const moveTemplateFieldUp = byId("move-template-field-up");
const moveTemplateFieldDown = byId("move-template-field-down");
const coordinates = [...document.querySelectorAll("[data-coordinate]")];
const fieldTypes = {
  name: "Name", email: "Email", phone: "Phone", text: "Text", checkbox: "Checkbox",
};
const defaultFields = [
  { label: "Full name", type: "name" },
  { label: "Email", type: "email" },
  { label: "Phone", type: "phone" },
];

const state = {
  template: null, templates: [], records: { count: 0, rows: [] },
  view: "scan", capture: null, draft: null, selected: 0, busy: false,
  saving: false, importing: false, switching: false,
};
let noticeTimer;
let drawing;
let panDrag;
let cameraOpening;
let selectedCamera = localStorage.getItem(cameraPreference) || "";
let stream;
let scanStreamBeforeTemplate;
let templatePhoto;
let templateRotation = 0;
let frameTimer;
let emptyTray;
let previousFrame;
let trayOccupied = false;
let stableFrames = 0;
let emptyFrames = 0;
const monitor = document.createElement("canvas");
monitor.width = 64;
monitor.height = 48;
const monitorContext = monitor.getContext("2d", { willReadFrequently: true });

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, action) {
  const node = element("button", className, text);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

async function api(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const message = await response.json().catch(() => ({}));
    throw new Error(message.error || `Request failed (${response.status}). Try again.`);
  }
  return response.json();
}

function templatePath(suffix = "", id = state.template.id) {
  return `/api/templates/${id}${suffix}`;
}

function showNotice(message, error = false) {
  const notice = byId("notice");
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle("error", error);
  if (message && !error) noticeTimer = setTimeout(() => showNotice(""), 4800);
}

function showView(view) {
  state.view = view;
  for (const name of ["scan", "template", "records"]) {
    byId(`${name}-view`).hidden = name !== view;
  }
  for (const tab of document.querySelectorAll(".nav-tab")) {
    const active = tab.dataset.view === view;
    tab.classList.toggle("active", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (view === "template") renderTemplate();
  if (view === "records") renderRecords();
}

function renderRecords() {
  if (!state.template) return;
  const { count, rows } = state.records;
  byId("nav-count").textContent = count;
  const description = count
    ? `${count} ${count === 1 ? "record" : "records"} saved for this template`
    : "No records saved for this template";
  byId("workbook-status").textContent = description;
  byId("records-description").textContent = rows.length < count
    ? `Showing the latest ${rows.length} of ${count} records in ${state.template.name}.`
    : `${state.template.name} · ${count} ${count === 1 ? "record" : "records"}`;
  byId("records-empty").hidden = Boolean(count);
  byId("table-wrap").hidden = !count;
  const headings = [...state.template.fields.map((field) => field.label), "Captured at", "Source"];
  const head = element("tr");
  for (const heading of headings) {
    const cell = element("th", null, heading);
    cell.scope = "col";
    head.append(cell);
  }
  byId("records-head").replaceChildren(head);
  byId("records-body").replaceChildren(...rows.map((values) => {
    const row = element("tr");
    for (const [index, value] of values.entries()) {
      const text = typeof value === "boolean" ? (value ? "Checked" : "Empty") : value || "—";
      let shown = text;
      if (index === headings.length - 2 && value) shown = new Date(value).toLocaleString();
      row.append(element("td", null, shown));
    }
    return row;
  }));
}

async function chooseTemplate(id) {
  if (state.switching || state.saving || state.busy) return;
  state.switching = true;
  renderCapture();
  byId("template-select").disabled = true;
  try {
    const [template, records] = await Promise.all([
      api(templatePath("", id)), api(templatePath("/records", id)),
    ]);
    state.template = template;
    state.records = records;
    state.capture = null;
    state.draft = null;
    state.selected = 0;
    localStorage.setItem("cardscan-template", id);
    byId("active-name").textContent = template.name;
    byId("export").href = templatePath("/export");
    renderReview();
    renderRecords();
    renderTemplate();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    state.switching = false;
    renderTemplate();
    renderCapture();
  }
}

function renderCapture() {
  const capture = state.capture;
  const pending = state.busy || state.saving || state.importing || state.switching || Boolean(cameraOpening);
  const demo = state.template?.id === "demo";
  const live = Boolean(stream) && !capture;
  byId("scan-busy").hidden = !state.busy;
  byId("try-sample").hidden = !demo || Boolean(stream);
  byId("camera-tools").hidden = !stream;
  cameraPicker.disabled = pending || Boolean(capture) || !navigator.mediaDevices?.getUserMedia;
  byId("camera").disabled = pending || Boolean(capture) || !state.template;
  byId("upload-card").disabled = pending || Boolean(capture) || !state.template;
  byId("try-sample").disabled = pending || Boolean(capture);
  byId("calibrate").disabled = pending || Boolean(capture);
  byId("stop-camera").disabled = pending;
  byId("open-template-camera").disabled = pending || !state.template;
  byId("camera-label").textContent = cameraOpening ? "Starting camera…" : stream ? "Capture card" : "Enable camera";
  video.hidden = !live;
  byId("card-display").hidden = live;
  const displayedImage = byId("scan-image");
  const imageUrl = capture?.image || (demo ? "/samples/completed.png" : state.template?.image);
  if (imageUrl && displayedImage.getAttribute("src") !== imageUrl) displayedImage.src = imageUrl;
  displayedImage.alt = capture ? "Aligned capture" : demo ? "Example completed contact card" : "Blank template preview";
  byId("scan-window").classList.toggle("preview", !stream && !capture);
  byId("stage-meta").textContent = capture ? "ALIGNED CAPTURE" : live ? "WEBCAM" : demo ? "COMPLETED SAMPLE" : "BLANK TEMPLATE";
  byId("stage-type").textContent = live ? "LIVE" : "PREVIEW";
  const status = byId("capture-status");
  const statusText = capture ? "Template matched" : stream ? "Camera on" : "Camera off";
  status.replaceChildren(element("span", "dot"), document.createTextNode(statusText));
  status.classList.toggle("good", Boolean(stream || capture));
  const activeCamera = stream?.getVideoTracks()[0]?.label;
  byId("capture-subtitle").textContent = capture?.source || activeCamera || "Use the webcam or upload a completed card.";
  let note = "For best results, keep the card flat with all four corners visible.";
  if (stream && byId("auto-capture").checked) {
    if (!emptyTray) note = "Remove the card and select Set empty tray to enable auto-capture.";
    else if (trayOccupied) note = "Remove the card before inserting the next one.";
    else note = "Auto-capture is armed. Insert a card and hold it still.";
  }
  byId("capture-note").textContent = note;
  renderTemplateCamera();
}

function zoomCrop(label, crop) {
  const dialog = element("dialog");
  dialog.setAttribute("aria-label", `Source crop for ${label}`);
  const top = element("header");
  top.append(element("strong", null, label), button("Close", "button button-outline", () => dialog.close()));
  const image = element("img");
  image.src = crop;
  image.alt = `Captured region for ${label}`;
  dialog.append(top, image);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function renderReview() {
  if (!state.template) return;
  const capture = state.capture;
  const fieldMap = new Map(capture?.fields.map((field) => [field.id, field]));
  const container = byId("review-fields");
  const options = element("div", "options-box");
  const optionSection = element("div", "field-block");
  optionSection.append(element("div", "options-heading", "Options"), options);
  let hasOptions = false;
  container.replaceChildren();

  for (const field of state.template.fields) {
    const result = fieldMap.get(field.id);
    if (field.type === "checkbox") {
      hasOptions = true;
      const uncertain = Boolean(result && result.value === null);
      const chip = element("div", uncertain ? "option-check uncertain" : "option-check");
      const input = element("input");
      input.type = "checkbox";
      input.id = `value-${field.id}`;
      input.disabled = !capture;
      input.checked = result?.value === true;
      input.indeterminate = uncertain;
      const label = element("label", null, field.label);
      label.htmlFor = input.id;
      input.addEventListener("change", () => {
        chip.classList.remove("uncertain");
        note.remove();
        updateReviewStatus();
      });
      chip.append(input, label);
      const note = element("span", "field-status warn", "Review");
      if (uncertain) chip.append(note);
      if (result) {
        const zoom = button("⌕", "button button-text option-zoom", () => zoomCrop(field.label, result.crop));
        zoom.setAttribute("aria-label", `View captured ${field.label} checkbox`);
        chip.append(zoom);
      }
      options.append(chip);
      continue;
    }

    const block = element("div", "field-block");
    const input = element("input");
    input.type = "text";
    input.inputMode = { email: "email", phone: "tel" }[field.type] || "text";
    input.id = `value-${field.id}`;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.disabled = !capture;
    input.maxLength = 500;
    input.placeholder = capture ? "Enter value" : "Awaiting capture";
    input.value = result?.value || "";
    const label = element("label", null, field.label);
    label.htmlFor = input.id;
    const line = element("div", "field-line");
    line.append(input);
    if (result) {
      const review = result.status.startsWith("Review") || (result.status === "Blank" && field.type !== "text");
      const fieldStatus = element("span", review ? "field-status warn" : "field-status", result.status);
      label.append(fieldStatus);
      input.addEventListener("input", () => {
        fieldStatus.textContent = "Edited";
        fieldStatus.classList.remove("warn");
        updateReviewStatus();
      });
      const cropButton = button("", "source-crop", () => zoomCrop(field.label, result.crop));
      cropButton.setAttribute("aria-label", `Enlarge captured ${field.label}`);
      const crop = element("img");
      crop.src = result.crop;
      crop.alt = `Handwritten ${field.label}`;
      cropButton.append(crop);
      line.append(cropButton);
    }
    block.append(label, line);
    container.append(block);
  }
  if (hasOptions) container.append(optionSection);

  updateReviewStatus();
  byId("discard").disabled = !capture;
  byId("save-record").disabled = !capture;
}

function updateReviewStatus() {
  const status = byId("review-status");
  const hasCapture = Boolean(state.capture);
  const needsReview = Boolean(byId("review-fields").querySelector(".field-status.warn"));
  status.textContent = hasCapture ? (needsReview ? "Needs review" : "Ready to confirm") : "Waiting for scan";
  status.classList.toggle("good", hasCapture && !needsReview);
  status.classList.toggle("warn", needsReview);
}

function uploadForm(file) {
  const data = new FormData();
  data.set("document", file);
  return data;
}

async function scan(data) {
  if (state.busy || state.capture || state.importing || state.switching || !state.template) return;
  state.busy = true;
  showNotice("");
  renderCapture();
  try {
    state.capture = await api(templatePath("/scan"), { method: "POST", body: data });
    renderReview();
    if (state.capture.warning) showNotice(state.capture.warning, true);
    if (state.view === "scan") {
      const first = byId("review-fields").querySelector("input:not(:disabled)");
      first?.focus({ preventScroll: true });
    }
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    state.busy = false;
    renderCapture();
  }
}

async function saveRecord(event) {
  event.preventDefault();
  if (!state.capture || state.saving) return;
  const values = {};
  for (const field of state.template.fields) {
    const input = byId(`value-${field.id}`);
    if (input.indeterminate) {
      showNotice(`Review the “${field.label}” checkbox before saving. Click it to set it as checked or empty.`, true);
      input.focus();
      return;
    }
    values[field.id] = field.type === "checkbox" ? input.checked : input.value;
  }
  state.saving = true;
  byId("discard").disabled = true;
  byId("save-record").disabled = true;
  try {
    const saved = await api(templatePath("/records"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: state.capture.token, values }),
    });
    state.capture = null;
    state.records.count = saved.count;
    showNotice("Card saved to Excel.");
    try {
      state.records = await api(templatePath("/records"));
    } catch {
      showNotice("Card saved to Excel. Reload to refresh the records list.");
    }
    renderRecords();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    state.saving = false;
    renderReview();
    renderCapture();
    if (!state.capture && state.view === "scan") byId("camera").focus({ preventScroll: true });
  }
}

async function refreshCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices;
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }

  const cameras = devices.filter((device) => device.kind === "videoinput" && device.deviceId);
  const options = [new Option("Default webcam", "")];
  for (const [index, camera] of cameras.entries()) {
    options.push(new Option(camera.label || `Webcam ${index + 1}`, camera.deviceId));
  }
  if (selectedCamera && !cameras.some((camera) => camera.deviceId === selectedCamera)) {
    const label = cameras.length ? "Saved webcam (unavailable)" : "Saved webcam";
    options.push(new Option(label, selectedCamera));
  }
  for (const picker of [cameraPicker, templateCameraPicker]) {
    picker.replaceChildren(...options.map((option) => option.cloneNode(true)));
    picker.value = selectedCamera;
  }
  const showHint = !stream && !cameras.some((camera) => camera.label);
  byId("camera-hint").hidden = !showHint;
  if (showHint) cameraPicker.setAttribute("aria-describedby", "camera-hint");
  else cameraPicker.removeAttribute("aria-describedby");
}

function selectCamera(event) {
  selectedCamera = event.target.value;
  localStorage.setItem(cameraPreference, selectedCamera);
  cameraPicker.value = selectedCamera;
  templateCameraPicker.value = selectedCamera;
  if (templateCamera.open) startCamera(templateVideo);
  else if (stream) startCamera();
}

function showCameraError(message) {
  if (templateCamera.open) byId("template-camera-status").textContent = message;
  else showNotice(message, true);
}

async function startCamera(preview = video) {
  if (cameraOpening) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showCameraError("This browser cannot use a webcam here. Open the local page in a browser or upload a photo.");
    renderTemplateCamera();
    return;
  }
  stopCamera();
  const opening = Symbol();
  cameraOpening = opening;
  const deviceId = selectedCamera;
  showNotice("");
  if (templateCamera.open) byId("template-camera-status").textContent = "Starting camera…";
  renderCapture();
  try {
    const activeStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } }),
      },
    });
    if (cameraOpening !== opening) {
      activeStream.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = activeStream;
    preview.srcObject = activeStream;
    activeStream.getVideoTracks()[0].addEventListener("ended", () => {
      if (stream !== activeStream) return;
      stopCamera();
      refreshCameras();
      showCameraError("The webcam disconnected. Choose a webcam and try again.");
    }, { once: true });
    renderCapture();
    await preview.play();
    if (stream === activeStream) {
      if (preview === video) frameTimer = setInterval(monitorCamera, 180);
      else byId("template-camera-status").textContent = "";
    }
  } catch (error) {
    if (cameraOpening !== opening) return;
    stopCamera();
    const missing = deviceId && ["NotFoundError", "OverconstrainedError"].includes(error.name);
    const message = missing
      ? "The selected webcam is unavailable. Choose another webcam."
      : "Could not open the webcam. Check camera permission and whether another app is using it.";
    showCameraError(message);
  } finally {
    if (cameraOpening === opening) {
      cameraOpening = undefined;
      renderCapture();
    }
    refreshCameras();
  }
}

function stopCamera() {
  cameraOpening = undefined;
  clearInterval(frameTimer);
  const previousStream = stream;
  stream = null;
  video.srcObject = null;
  templateVideo.srcObject = null;
  previousStream?.getTracks().forEach((track) => track.stop());
  emptyTray = undefined;
  previousFrame = undefined;
  trayOccupied = false;
  stableFrames = 0;
  emptyFrames = 0;
  renderCapture();
}

function cameraFingerprint() {
  const width = video.videoWidth;
  const height = video.videoHeight;
  monitorContext.drawImage(video, width * .14, height * .14, width * .72, height * .72, 0, 0, 64, 48);
  const pixels = monitorContext.getImageData(0, 0, 64, 48).data;
  const gray = new Uint8Array(64 * 48);
  for (let index = 0; index < gray.length; index++) {
    const offset = index * 4;
    gray[index] = (pixels[offset] * 77 + pixels[offset + 1] * 150 + pixels[offset + 2] * 29) / 256;
  }
  return gray;
}

function changedFraction(first, second, threshold) {
  let differences = 0;
  for (let index = 0; index < first.length; index++) {
    if (Math.abs(first[index] - second[index]) > threshold) differences++;
  }
  return differences / first.length;
}

function monitorCamera() {
  if (!emptyTray || !video.videoWidth || !byId("auto-capture").checked || state.view !== "scan") return;
  const frame = cameraFingerprint();
  const present = changedFraction(frame, emptyTray, 28) > .14;
  const steady = previousFrame && changedFraction(frame, previousFrame, 13) < .04;
  previousFrame = frame;
  stableFrames = present && steady ? stableFrames + 1 : 0;
  emptyFrames = present ? 0 : emptyFrames + 1;
  if (trayOccupied && emptyFrames >= 3) {
    trayOccupied = false;
    renderCapture();
  }
  if (!trayOccupied && stableFrames >= 5 && !state.capture && !state.busy && !state.saving && !state.importing && !state.switching) {
    trayOccupied = true;
    stableFrames = 0;
    captureFrame();
  }
}

function calibrate() {
  if (!video.videoWidth) return;
  emptyTray = cameraFingerprint();
  previousFrame = emptyTray;
  trayOccupied = false;
  stableFrames = 0;
  emptyFrames = 0;
  renderCapture();
  showNotice("Empty tray set. Insert a card to scan automatically.");
}

function cameraFrame(preview, zoom = 1, rotation = 0) {
  const canvas = document.createElement("canvas");
  const width = preview.videoWidth / zoom;
  const height = preview.videoHeight / zoom;
  const scale = Math.min(1, 1800 / Math.max(width, height));
  const outputWidth = Math.round(width * scale);
  const outputHeight = Math.round(height * scale);
  const sideways = rotation % 180 !== 0;
  canvas.width = sideways ? outputHeight : outputWidth;
  canvas.height = sideways ? outputWidth : outputHeight;
  const context = canvas.getContext("2d");
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate(rotation * Math.PI / 180);
  context.drawImage(
    preview, (preview.videoWidth - width) / 2, (preview.videoHeight - height) / 2,
    width, height, -outputWidth / 2, -outputHeight / 2, outputWidth, outputHeight,
  );
  return canvas;
}

function captureFrame() {
  if (!video.videoWidth || state.busy || state.capture) return;
  const canvas = cameraFrame(video);
  trayOccupied = true;
  stableFrames = 0;
  canvas.toBlob((blob) => {
    if (!blob) {
      showNotice("Could not capture the webcam frame. Try again.", true);
      return;
    }
    scan(uploadForm(new File([blob], "Webcam capture.jpg", { type: "image/jpeg" })));
  }, "image/jpeg", .94);
}

function setTemplateZoom() {
  const zoom = templateZoom.value;
  templateVideo.style.setProperty("--camera-zoom", zoom);
  byId("template-zoom-value").textContent = `${zoom}×`;
  templateZoom.setAttribute("aria-valuetext", `${zoom} times`);
}

function rotateTemplatePreview(degrees) {
  templateRotation = (templateRotation + degrees + 360) % 360;
  renderTemplateCamera();
}

function renderTemplateCamera() {
  if (!templateCamera.open) return;
  const ready = Boolean(templateVideo.srcObject)
    && templateVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  const pending = Boolean(cameraOpening || templatePhoto);
  templateCameraPicker.disabled = pending || !navigator.mediaDevices?.getUserMedia;
  templateCapture.disabled = !ready || pending;
  templateZoom.disabled = !ready || pending;
  templateRotateLeft.disabled = !ready || pending;
  templateRotateRight.disabled = !ready || pending;
  const sideways = templateRotation % 180 !== 0;
  templateCameraFrame.classList.toggle("sideways", sideways);
  templateVideo.style.setProperty("--camera-rotation", `${templateRotation}deg`);
  if (ready) {
    const { videoWidth, videoHeight } = templateVideo;
    const aspect = sideways ? videoHeight / videoWidth : videoWidth / videoHeight;
    templateCameraFrame.style.setProperty("--camera-aspect", aspect);
    // Template imports need at least 100 pixels on the shorter side.
    templateZoom.max = Math.max(1, Math.min(3, Math.floor(Math.min(videoWidth, videoHeight) / 10) / 10));
    setTemplateZoom();
  }
}

async function openTemplateCamera() {
  if (byId("open-template-camera").disabled || templateCamera.open) return;
  scanStreamBeforeTemplate = stream;
  templateRotation = 0;
  templateZoom.value = "1";
  setTemplateZoom();
  byId("template-camera-status").textContent = "";
  templateCamera.showModal();
  if (!stream) return startCamera(templateVideo);
  const activeStream = stream;
  templateVideo.srcObject = activeStream;
  renderTemplateCamera();
  try {
    await templateVideo.play();
    renderTemplateCamera();
  } catch {
    if (templateVideo.srcObject === activeStream) showCameraError("Could not start the webcam preview. Try another webcam.");
  }
}

function closeTemplateCamera() {
  templatePhoto = undefined;
  templateCamera.close();
  templateVideo.srcObject = null;
  if (!stream || stream !== scanStreamBeforeTemplate) stopCamera();
  scanStreamBeforeTemplate = undefined;
}

function captureTemplateFrame() {
  if (templateCapture.disabled) return;
  const canvas = cameraFrame(templateVideo, Number(templateZoom.value), templateRotation);
  const photo = Symbol();
  templatePhoto = photo;
  renderTemplateCamera();
  canvas.toBlob((blob) => {
    if (templatePhoto !== photo) return;
    templatePhoto = undefined;
    if (!blob) {
      renderTemplateCamera();
      showCameraError("Could not capture the webcam frame. Try again.");
      return;
    }
    closeTemplateCamera();
    const file = new File([blob], "Webcam template.jpg", { type: "image/jpeg" });
    importTemplate(file, "Blank template captured. Map its text fields and checkboxes.");
  }, "image/jpeg", .94);
}

function renderRegions(temporary) {
  const fields = state.draft?.fields || state.template?.fields || [];
  const selected = state.selected;
  const regionNodes = [];
  for (const [index, field] of fields.entries()) {
    const rect = temporary && index === selected ? temporary : field.rect;
    if (!rect) continue;
    const box = element("span", index === selected ? "region selected" : "region");
    const [left, top, width, height] = rect.map((value) => `${value * 100}%`);
    Object.assign(box.style, { left, top, width, height });
    box.append(element("i", null, index + 1));
    regionNodes.push(box);
  }
  byId("regions").replaceChildren(...regionNodes);
}

function syncCoordinateInputs() {
  const rect = state.draft?.fields[state.selected]?.rect;
  for (const [index, input] of coordinates.entries()) {
    input.value = rect ? (rect[index] * 100).toFixed(1) : "";
  }
  byId("apply-region").disabled = !state.draft?.fields[state.selected];
}

function selectField(index) {
  state.selected = index;
  const cards = byId("mapping-fields").children;
  for (const [position, card] of [...cards].entries()) {
    card.classList.toggle("selected", position === index);
    card.firstElementChild.setAttribute("aria-pressed", String(position === index));
  }
  const fields = state.draft?.fields;
  moveTemplateFieldUp.disabled = state.importing || !fields?.[index] || index === 0;
  moveTemplateFieldDown.disabled = state.importing || !fields?.[index] || index === fields.length - 1;
  syncCoordinateInputs();
  renderRegions();
}

function moveTemplateField(offset) {
  const fields = state.draft?.fields;
  const nextIndex = state.selected + offset;
  if (!fields?.[state.selected] || !fields[nextIndex] || state.importing) return;
  const [field] = fields.splice(state.selected, 1);
  fields.splice(nextIndex, 0, field);
  state.selected = nextIndex;
  renderTemplate();
}

function renderTemplate() {
  if (!state.template) return;
  const draft = state.draft;
  const source = draft || state.template;
  const select = byId("template-select");
  select.replaceChildren(...state.templates.map((template) => {
    const option = element("option", null, template.name);
    option.value = template.id;
    return option;
  }));
  select.value = state.template.id;
  if (templateImage.getAttribute("src") !== source.image) {
    templateImage.src = source.image;
    templateImageZoom.value = "1";
    setTemplateImageZoom();
  }
  byId("template-editor").hidden = !draft;
  byId("template-edit-actions").hidden = !draft;
  byId("template-ready").hidden = Boolean(draft);
  select.disabled = Boolean(draft) || state.switching || state.busy || state.saving;
  byId("edit-template").disabled = Boolean(draft) || state.importing || state.busy || state.saving;
  byId("import-template").disabled = state.importing || state.busy || state.saving;
  byId("save-template").disabled = state.importing;
  byId("coordinates").hidden = !draft;
  templatePaper.classList.toggle("editor", Boolean(draft));
  byId("map-description").textContent = draft
    ? "Select a field, then drag a box over its writing area. For a checkbox, outline the square."
    : "Import a straight, tightly cropped image or a single-page PDF.";
  byId("mapping-description").textContent = draft
    ? "Map only the writing area. Leave the printed labels outside your boxes."
    : "These labels become the Excel column headers.";
  if (draft) byId("template-name").value = draft.name;

  const cards = [];
  for (const [index, field] of source.fields.entries()) {
    const card = element("div", "mapping-card");
    const choose = button(String(index + 1), "button mapping-select", () => selectField(index));
    choose.setAttribute("aria-label", `Select field ${index + 1}: ${field.label}`);
    card.append(choose);
    if (draft) {
      const label = element("input");
      label.type = "text";
      label.value = field.label;
      label.required = true;
      label.maxLength = 90;
      label.setAttribute("aria-label", `Field ${index + 1} label`);
      label.addEventListener("input", () => {
        field.label = label.value;
        choose.setAttribute("aria-label", `Select field ${index + 1}: ${field.label}`);
      });
      label.addEventListener("focus", () => selectField(index));
      const type = element("select");
      type.setAttribute("aria-label", `Field ${index + 1} type`);
      for (const [key, value] of Object.entries(fieldTypes)) {
        const option = element("option", null, value);
        option.value = key;
        type.append(option);
      }
      type.value = field.type;
      type.addEventListener("change", () => { field.type = type.value; });
      const remove = button("×", "button button-text remove-field", () => {
        draft.fields.splice(index, 1);
        state.selected = Math.min(index, draft.fields.length - 1);
        renderTemplate();
      });
      remove.setAttribute("aria-label", `Remove field ${index + 1}`);
      card.append(label, type, remove);
    } else {
      card.append(element("strong", null, field.label), element("span", "status-tag", fieldTypes[field.type]));
    }
    cards.push(card);
  }
  byId("mapping-fields").replaceChildren(...cards);
  selectField(state.selected);
}

function fitTemplateImage() {
  if (!templateImage.naturalHeight) return;
  const ratio = templateImage.naturalWidth / templateImage.naturalHeight;
  templatePaper.style.setProperty("--paper-aspect", ratio);
}

function setTemplatePan(active) {
  templatePan.setAttribute("aria-pressed", String(active));
  templateStage.classList.toggle("panning", active);
}

function setTemplateImageZoom() {
  const zoom = Number(templateImageZoom.value);
  const prevPaper = templatePaper.getBoundingClientRect();
  const viewport = templateStage.getBoundingClientRect();
  templatePaper.style.setProperty("--paper-zoom", zoom);
  const percent = Math.round(zoom * 100);
  byId("template-image-zoom-value").textContent = `${percent}%`;
  templateImageZoom.setAttribute("aria-valuetext", `${percent} percent`);
  templatePan.disabled = zoom === 1;
  if (zoom === 1) {
    setTemplatePan(false);
    templateStage.scrollTo(0, 0);
    return;
  }
  if (!prevPaper.width || !prevPaper.height) return;
  // Keep the center of the visible image in view as the zoom changes.
  const centerX = (Math.max(prevPaper.left, viewport.left) + Math.min(prevPaper.right, viewport.right)) / 2;
  const centerY = (Math.max(prevPaper.top, viewport.top) + Math.min(prevPaper.bottom, viewport.bottom)) / 2;
  const x = (centerX - prevPaper.left) / prevPaper.width;
  const y = (centerY - prevPaper.top) / prevPaper.height;
  const paper = templatePaper.getBoundingClientRect();
  templateStage.scrollBy(
    paper.left + x * paper.width - (viewport.left + viewport.width / 2),
    paper.top + y * paper.height - (viewport.top + viewport.height / 2),
  );
}

async function importTemplate(file, success = "Blank template imported. Map its text fields and checkboxes.") {
  if (state.importing || state.busy || state.saving) return;
  state.importing = true;
  showNotice("");
  renderCapture();
  renderTemplate();
  try {
    const preview = await api("/api/template-preview", { method: "POST", body: uploadForm(file) });
    state.draft = { ...preview, fields: defaultFields.map((field) => ({ ...field })) };
    state.selected = 0;
    showView("template");
    showNotice(success);
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    state.importing = false;
    renderTemplate();
    renderCapture();
  }
}

async function saveTemplate(event) {
  event.preventDefault();
  const draft = state.draft;
  if (!draft || state.importing || state.busy) return;
  const missing = draft.fields.findIndex((field) => !field.rect);
  if (missing >= 0) {
    selectField(missing);
    showNotice(`Draw a region for “${draft.fields[missing].label}”.`, true);
    return;
  }
  state.importing = true;
  renderCapture();
  renderTemplate();
  try {
    const template = await api("/api/templates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draft),
    });
    state.templates.unshift({ id: template.id, name: template.name, fields: template.fields.length });
    await chooseTemplate(template.id);
    showView("scan");
    showNotice("Template saved. Capture or upload a completed card.");
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    state.importing = false;
    renderTemplate();
    renderCapture();
  }
}

function pointerPosition(event) {
  const rect = templatePaper.getBoundingClientRect();
  const inside = (value) => Math.min(1, Math.max(0, value));
  return [inside((event.clientX - rect.left) / rect.width), inside((event.clientY - rect.top) / rect.height)];
}

function rectangle(start, end) {
  return [Math.min(start[0], end[0]), Math.min(start[1], end[1]),
    Math.abs(end[0] - start[0]), Math.abs(end[1] - start[1])];
}

function setRegion(rect) {
  const field = state.draft?.fields[state.selected];
  if (!field) return;
  const [x, y, w, h] = rect;
  if (x < 0 || y < 0 || w < .008 || h < .008 || x + w > 1.000001 || y + h > 1.000001) {
    showNotice("Draw a larger region fully inside the template.", true);
    renderRegions();
    return;
  }
  field.rect = rect;
  showNotice("");
  syncCoordinateInputs();
  renderRegions();
}

for (const trigger of document.querySelectorAll("[data-view]")) {
  trigger.addEventListener("click", () => showView(trigger.dataset.view));
}
byId("camera").addEventListener("click", () => stream ? captureFrame() : startCamera());
cameraPicker.addEventListener("change", selectCamera);
templateCameraPicker.addEventListener("change", selectCamera);
navigator.mediaDevices?.addEventListener("devicechange", refreshCameras);
window.addEventListener("focus", refreshCameras);
byId("calibrate").addEventListener("click", calibrate);
byId("stop-camera").addEventListener("click", stopCamera);
byId("auto-capture").addEventListener("change", () => {
  stableFrames = 0;
  emptyFrames = 0;
  renderCapture();
});
window.addEventListener("pagehide", stopCamera);
byId("upload-card").addEventListener("click", () => byId("card-file").click());
byId("card-file").addEventListener("change", (event) => {
  if (event.target.files[0]) scan(uploadForm(event.target.files[0]));
  event.target.value = "";
});
byId("try-sample").addEventListener("click", () => {
  const data = new FormData();
  data.set("sample", "yes");
  scan(data);
});
byId("discard").addEventListener("click", () => {
  state.capture = null;
  showNotice("");
  renderCapture();
  renderReview();
  byId("camera").focus({ preventScroll: true });
});
byId("review-form").addEventListener("submit", saveRecord);
byId("open-template-camera").addEventListener("click", openTemplateCamera);
byId("close-template-camera").addEventListener("click", closeTemplateCamera);
templateCamera.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeTemplateCamera();
});
templateZoom.addEventListener("input", setTemplateZoom);
templateRotateLeft.addEventListener("click", () => rotateTemplatePreview(-90));
templateRotateRight.addEventListener("click", () => rotateTemplatePreview(90));
templateVideo.addEventListener("loadeddata", renderTemplateCamera);
templateVideo.addEventListener("resize", renderTemplateCamera);
templateCapture.addEventListener("click", captureTemplateFrame);
byId("import-template").addEventListener("click", () => byId("template-file").click());
byId("template-file").addEventListener("change", (event) => {
  if (event.target.files[0]) importTemplate(event.target.files[0]);
  event.target.value = "";
});
byId("template-select").addEventListener("change", (event) => chooseTemplate(event.target.value));
byId("edit-template").addEventListener("click", () => {
  state.draft = {
    ...structuredClone(state.template),
    name: `${state.template.name} copy`,
  };
  state.selected = 0;
  renderTemplate();
});
byId("template-name").addEventListener("input", (event) => { state.draft.name = event.target.value; });
moveTemplateFieldUp.addEventListener("click", () => moveTemplateField(-1));
moveTemplateFieldDown.addEventListener("click", () => moveTemplateField(1));
byId("add-field").addEventListener("click", () => {
  if (state.draft.fields.length >= 30) {
    showNotice("A template can have up to 30 fields.", true);
    return;
  }
  const label = state.draft.fields.some((field) => field.type === "checkbox") ? "New option" : "Option";
  state.draft.fields.push({ type: "checkbox", label });
  state.selected = state.draft.fields.length - 1;
  renderTemplate();
  byId("mapping-fields").lastElementChild.querySelector("input").select();
});
byId("cancel-template").addEventListener("click", () => {
  state.draft = null;
  state.selected = 0;
  showNotice("");
  renderTemplate();
});
byId("template-form").addEventListener("submit", saveTemplate);
byId("apply-region").addEventListener("click", () => {
  setRegion(coordinates.map((input) => Number(input.value) / 100));
});
templateImage.addEventListener("load", fitTemplateImage);
templateImage.addEventListener("dragstart", (event) => event.preventDefault());
templateImageZoom.addEventListener("input", setTemplateImageZoom);
templatePan.addEventListener("click", () => setTemplatePan(templatePan.getAttribute("aria-pressed") !== "true"));
templatePaper.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !event.isPrimary) return;
  if (templateStage.classList.contains("panning")) {
    panDrag = {
      id: event.pointerId, x: event.clientX, y: event.clientY,
      left: templateStage.scrollLeft, top: templateStage.scrollTop,
    };
    templatePaper.setPointerCapture(event.pointerId);
    return;
  }
  if (!state.draft?.fields[state.selected]) return;
  drawing = { id: event.pointerId, start: pointerPosition(event) };
  templatePaper.setPointerCapture(event.pointerId);
});
templatePaper.addEventListener("pointermove", (event) => {
  if (panDrag?.id === event.pointerId) {
    templateStage.scrollTo(panDrag.left + panDrag.x - event.clientX, panDrag.top + panDrag.y - event.clientY);
    return;
  }
  if (drawing?.id === event.pointerId) renderRegions(rectangle(drawing.start, pointerPosition(event)));
});
templatePaper.addEventListener("pointerup", (event) => {
  if (panDrag?.id === event.pointerId) panDrag = null;
  if (drawing?.id !== event.pointerId) return;
  setRegion(rectangle(drawing.start, pointerPosition(event)));
  drawing = null;
});
templatePaper.addEventListener("lostpointercapture", (event) => {
  if (panDrag?.id === event.pointerId) panDrag = null;
  if (drawing?.id === event.pointerId) {
    drawing = null;
    renderRegions();
  }
});

async function start() {
  try {
    state.templates = await api("/api/templates");
    const saved = localStorage.getItem("cardscan-template");
    const selected = state.templates.find((template) => template.id === saved) || state.templates[0];
    await chooseTemplate(selected.id);
    fitTemplateImage();
  } catch (error) {
    showNotice(error.message, true);
  }
}

start();
refreshCameras();
