import { createMap } from './map.js';

const fileLimit = 120 * 1024;
const originalStatus = 'The search area can extend beyond Pasig City.';
const id = (name) => document.getElementById(name);

export async function postScreening(path, input, signal) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'The screening request could not be completed.');
  return result;
}

export function setRadiusBounds(input, { default_m, min_m, max_m }) {
  input.min = min_m;
  input.max = max_m;
  input.defaultValue = default_m;
}

async function readFile(file) {
  if (!file) throw new Error('Choose a GeoJSON file or use a public sample.');
  if (file.size > fileLimit) throw new Error('Choose a GeoJSON file up to 120 KiB.');
  try {
    return JSON.parse(await file.text());
  } catch {
    throw new Error('The selected file does not contain valid JSON.');
  }
}

export function setupIntake(context, onReport) {
  const dialog = id('intake-dialog');
  const form = id('intake-form');
  const name = id('property-name');
  const source = id('boundary-source');
  const radius = id('intake-radius');
  const settings = context.radius_settings;
  setRadiusBounds(radius, settings);
  id('intake-radius-help').textContent = settings.min_m + '–' + settings.max_m + ' m from the outline.';
  const file = id('outline-file');
  const help = id('outline-help');
  const sampleButtons = [...dialog.querySelectorAll('[data-outline]')];
  const runButton = id('screen-outline');
  const previewButton = id('preview-outline');
  const backToDrawing = id('back-to-drawing');
  const placeholder = id('preview-placeholder');
  const previewWrap = id('preview-map-wrap');
  const status = id('intake-status');
  const normalHelp = help.textContent;
  let sample;
  let drawnOutline;
  let lastPreview;
  let map;
  let pending;

  function announce(message, state = '') {
    status.textContent = message;
    status.dataset.state = state;
  }

  function updateControls() {
    const busy = Boolean(pending);
    for (const control of [name, source, radius, file, ...sampleButtons, previewButton]) control.disabled = busy;
    runButton.disabled = busy || !lastPreview;
  }

  function clearPreview() {
    lastPreview = undefined;
    map?.destroy();
    map = undefined;
    placeholder.hidden = false;
    previewWrap.hidden = true;
    updateControls();
  }

  async function perform(task) {
    if (pending) return;
    const operation = new AbortController();
    pending = operation;
    updateControls();
    try {
      await task(operation.signal);
    } catch (error) {
      if (!operation.signal.aborted) announce(error.message, 'error');
    } finally {
      if (pending === operation) {
        pending = undefined;
        updateControls();
      }
    }
  }

  async function preview(signal) {
    clearPreview();
    announce('Validating the outline…');
    const outline = drawnOutline ?? sample ?? await readFile(file.files[0]);
    signal.throwIfAborted();
    const input = { name: name.value, boundary_source: source.value, outline, search_radius_m: radius.valueAsNumber };
    const previewResult = await postScreening('/api/intake/preview', input, signal);
    signal.throwIfAborted();
    placeholder.hidden = true;
    previewWrap.hidden = false;
    map = createMap(
      id('preview-map'), document.querySelector('#preview-scale span'),
      previewResult.site, context, [], previewResult.search_radius_m, () => {},
    );
    lastPreview = input;
    announce('Outline validated for a ' + previewResult.search_radius_m + ' m search. Confirm its position, then run screening.', 'ready');
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void perform(preview);
  });
  runButton.addEventListener('click', () => {
    if (!lastPreview) return;
    const input = lastPreview;
    void perform(async (signal) => {
      announce('Screening nearby roads and waterways…');
      const report = await postScreening('/api/intake/screen', input, signal);
      signal.throwIfAborted();
      onReport(report, drawnOutline ? 'drawn' : 'upload');
      dialog.close();
    });
  });
  for (const button of sampleButtons) {
    button.addEventListener('click', () => {
      if (!radius.reportValidity()) return;
      void perform(async (signal) => {
        const result = await fetch(button.dataset.outline, { signal });
        if (!result.ok) throw new Error('The sample outline could not be loaded.');
        sample = await result.json();
        signal.throwIfAborted();
        name.value = sample.properties.name;
        source.value = sample.properties.boundary_source;
        file.value = '';
        help.textContent = 'Using the public ' + name.value + ' outline.';
        await preview(signal);
      });
    });
  }

  function revisePreview() {
    clearPreview();
    announce(originalStatus);
  }

  name.addEventListener('input', revisePreview);
  source.addEventListener('input', revisePreview);
  radius.addEventListener('input', revisePreview);
  file.addEventListener('change', () => {
    sample = undefined;
    help.textContent = normalHelp;
    revisePreview();
  });
  dialog.addEventListener('close', () => {
    pending?.abort();
    pending = undefined;
    sample = undefined;
    drawnOutline = undefined;
    form.reset();
    help.textContent = normalHelp;
    clearPreview();
    announce(originalStatus);
  });
  id('close-intake').addEventListener('click', () => dialog.close());
  backToDrawing.addEventListener('click', () => dialog.close());

  function open(geometry) {
    drawnOutline = geometry;
    id('intake-title').textContent = geometry ? 'Review drawn outline' : 'Upload a property outline';
    id('intake-description').textContent = geometry
      ? 'Check the sketch before screening. You can rename the property here.'
      : 'Preview a property within Pasig City before screening nearby roads and waterways.';
    id('file-options').hidden = Boolean(geometry);
    id('preview-prompt').textContent = geometry
      ? 'The drawn outline will appear here after validation.'
      : 'Upload a file or try a public sample.';
    backToDrawing.hidden = !geometry;
    dialog.showModal();
    if (geometry) {
      name.value = 'Drawn property';
      source.value = 'Manually drawn on the MapDocket map';
      void perform(preview);
    } else {
      name.focus();
    }
  }

  return { openUpload: () => open(), openDrawing: open };
}
