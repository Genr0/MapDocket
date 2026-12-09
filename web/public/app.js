import { createMap, metricDistance } from './map.js';
import { postScreening, setRadiusBounds, setupIntake } from './intake.js';

const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Asia/Manila' });
const numberFormat = new Intl.NumberFormat('en-PH');
const relationLabel = {
  intersects_outline: 'Intersects the outline',
  within_outline: 'Inside the outline',
  nearby: 'Near the outline',
};

const byId = (id) => document.getElementById(id);
const labelFor = (properties) => properties.name ?? (properties.kind === 'road' ? 'Unnamed road' : 'Unnamed waterway');
const classFor = (properties) => properties.class.replaceAll('_', ' ').replace(/^\w/, (first) => first.toUpperCase());

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function sourceLink(label, url) {
  const link = element('a', '', label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

async function getJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error('Could not load ' + path);
  return response.json();
}

function renderSources(sources, site, measurementCrs) {
  const paragraphs = [];
  if (site) {
    const outline = element('p');
    if (sources.park && site.properties.source_url) {
      outline.append(
        sourceLink(site.properties.name + ' outline', site.properties.source_url),
        ' · retrieved ' + dateFormat.format(new Date(sources.park.retrieved_utc)),
      );
    } else {
      outline.textContent = 'Boundary source · ' + site.properties.boundary_source;
    }
    paragraphs.push(outline);
  }
  const surroundings = element('p');
  surroundings.append(
    sourceLink('Regional OpenStreetMap extracts', sources.surroundings.url),
    ' · retrieved ' + dateFormat.format(new Date(sources.surroundings.retrieved_utc)),
  );
  const city = element('p');
  city.append(
    sourceLink('Mapped Pasig City boundary', sources.city_boundary.url),
    ' · retrieved ' + dateFormat.format(new Date(sources.city_boundary.retrieved_utc)),
  );
  paragraphs.push(city, surroundings);
  if (measurementCrs) {
    paragraphs.push(element('p', '', 'Rust calculated distances in meters using ' + measurementCrs + '.'));
  }
  const credits = element('p');
  credits.append(sourceLink('© OpenStreetMap contributors', 'https://www.openstreetmap.org/copyright'));
  byId('sources-content').replaceChildren(...paragraphs, credits);
}

async function initialize() {
  const context = await getJson('/api/map-context');
  let map;
  let demoReport;
  let currentDownload;
  let currentScreening;
  let radiusRequest;
  let findings = [];
  let draft = null;
  const pageSize = 150;
  let visibleLimit = pageSize;
  let filter = 'all';
  let selected = null;
  const search = byId('findings-search');
  const sort = byId('findings-sort');
  const list = byId('findings-list');
  const details = byId('selected-feature');
  const rows = new Map();
  const filters = [...document.querySelectorAll('[data-filter]')];
  const dashboard = byId('dashboard');
  const title = byId('site-title');
  const instructions = byId('map-instructions');
  const exportLink = byId('export-report');
  const beginDrawing = byId('begin-drawing');
  const startCard = byId('start-screening');
  const radius = byId('metric-radius');
  const radiusStatus = byId('radius-status');
  const applyRadius = byId('apply-radius');
  const settings = context.radius_settings;
  setRadiusBounds(radius, settings);
  radius.title = settings.min_m + '–' + settings.max_m + ' m';

  function showWorkspace() {
    radiusRequest?.abort();
    radiusRequest = undefined;
    currentScreening = undefined;
    radius.disabled = false;
    applyRadius.disabled = false;
    radiusStatus.textContent = '';
    draft = null;
    selected = null;
    findings = [];
    rows.clear();
    list.replaceChildren();
    details.replaceChildren();
    if (currentDownload) URL.revokeObjectURL(currentDownload);
    currentDownload = undefined;
    dashboard.dataset.screen = 'workspace';
    dashboard.hidden = false;
    byId('loading-status').hidden = true;
    title.textContent = 'Screen a property';
    byId('site-location').textContent = 'Pasig City';
    byId('site-summary').textContent = 'Check mapped roads and waterways near a property outline.';
    byId('map-title').textContent = 'Pasig map';
    byId('screening-summary').hidden = true;
    byId('report-findings').hidden = true;
    byId('fit-map').hidden = true;
    byId('new-screening').hidden = true;
    exportLink.hidden = true;
    exportLink.removeAttribute('href');
    startCard.hidden = false;
    map?.destroy();
    map = createMap(byId('site-map'), document.querySelector('#scale span'), null, context, [], settings.default_m, () => {});
    renderSources(context.sources);
    updateDrawing();
  }

  function updateDrawing(message) {
    byId('start-options').hidden = Boolean(draft);
    byId('drawing-options').hidden = !draft;
    startCard.setAttribute('aria-labelledby', draft ? 'drawing-title' : 'start-title');
    instructions.textContent = draft ? 'Click or tap to place a corner. Drag to pan.' : 'Zoom in to locate a property.';
    byId('undo-drawing').disabled = !draft?.length;
    byId('finish-drawing').disabled = (draft?.length ?? 0) < 3;
    const count = draft?.length ?? 0;
    byId('drawing-status').textContent = message ?? (count === 1 ? '1 point placed' : count + ' points placed');
    map.drawOutline(draft, draft ? placePoint : null);
  }

  function placePoint(position) {
    if (draft.length >= 100) {
      updateDrawing('100 points placed. Finish the outline or undo a point.');
      return;
    }
    if (draft.some(([longitude, latitude]) => longitude === position[0] && latitude === position[1])) {
      updateDrawing('That point is already placed. Choose another corner or finish the outline.');
      return;
    }
    draft.push(position);
    updateDrawing();
  }

  function showReport(report, kind, focusTitle = true) {
    const site = report.features.find(({ properties }) => properties.role === 'study_site');
    const { metadata } = report;
    if (!site || metadata.schema_version !== 1) throw new Error('Unexpected report format.');
    const demo = kind === 'demo';
    draft = null;
    findings = report.features.filter(({ properties }) => properties.role === 'finding');
    selected = findings.find(({ properties }) => properties.kind === 'waterway' && properties.name)
      ?? findings[0] ?? null;
    filter = 'all';
    visibleLimit = pageSize;
    filters.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.filter === 'all')));
    search.value = '';

    title.textContent = site.properties.name;
    byId('site-location').textContent = demo ? 'Demo site · Pasig City' : 'Pasig City screening';
    byId('site-summary').textContent = demo
      ? 'Explore the public map data around the park’s mapped outline.'
      : (kind === 'drawn' ? 'Drawn outline · ' : 'Uploaded outline · ') + site.properties.boundary_source;
    byId('map-title').textContent = 'Site map';
    instructions.textContent = 'Click a mapped segment to inspect it.';
    currentScreening = { site, kind, radius: metadata.search_radius_m };
    radius.value = metadata.search_radius_m;
    radiusStatus.textContent = '';
    byId('metric-roads').textContent = numberFormat.format(metadata.roads_found);
    byId('metric-waterways').textContent = numberFormat.format(metadata.waterways_found);
    byId('metric-date').textContent = dateFormat.format(new Date(metadata.sources.surroundings.retrieved_utc));
    dashboard.dataset.screen = 'report';
    byId('screening-summary').hidden = false;
    byId('report-findings').hidden = false;
    byId('fit-map').hidden = false;
    byId('new-screening').hidden = false;
    startCard.hidden = true;

    map?.destroy();
    map = createMap(
      byId('site-map'), document.querySelector('#scale span'), site, context, findings,
      metadata.search_radius_m, (finding) => chooseFinding(finding, { scrollList: true }),
    );
    if (currentDownload) URL.revokeObjectURL(currentDownload);
    currentDownload = report === demoReport ? undefined : URL.createObjectURL(new Blob(
      [JSON.stringify(report, null, 2) + '\n'], { type: 'application/geo+json' },
    ));
    exportLink.hidden = false;
    exportLink.href = currentDownload ?? '/download/mapdocket-report.geojson';
    exportLink.download = demo ? 'mapdocket-report.geojson' : 'mapdocket-property-report.geojson';
    renderSources(metadata.sources, site, metadata.measurement_crs);
    renderFindings();
    if (focusTitle) requestAnimationFrame(() => title.focus());
  }

  radius.addEventListener('input', () => {
    if (!currentScreening) return;
    radiusStatus.textContent = radius.valueAsNumber === currentScreening.radius
      ? ''
      : 'Showing ' + currentScreening.radius + ' m results.';
  });

  byId('radius-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const search_radius_m = radius.valueAsNumber;
    if (!currentScreening || radiusRequest || search_radius_m === currentScreening.radius) return;
    const { site, kind } = currentScreening;
    const operation = new AbortController();
    radiusRequest = operation;
    radius.disabled = true;
    applyRadius.disabled = true;
    radiusStatus.textContent = 'Screening at ' + search_radius_m + ' m…';
    const demo = kind === 'demo';
    const input = demo ? { search_radius_m } : {
      search_radius_m,
      name: site.properties.name,
      boundary_source: site.properties.boundary_source,
      outline: site.geometry,
    };
    try {
      const report = await postScreening(demo ? '/api/demo/screen' : '/api/intake/screen', input, operation.signal);
      if (operation.signal.aborted) return;
      showReport(report, kind, false);
      radiusStatus.textContent = 'Screened at ' + search_radius_m + ' m.';
    } catch (error) {
      if (operation.signal.aborted) return;
      radius.value = currentScreening.radius;
      radiusStatus.textContent = error.message + ' Showing ' + currentScreening.radius + ' m results.';
    } finally {
      if (radiusRequest === operation) {
        radiusRequest = undefined;
        radius.disabled = false;
        applyRadius.disabled = false;
      }
    }
  });

  function renderDetails() {
    details.replaceChildren();
    if (!selected) return;
    const { properties } = selected;
    const caption = element('div', 'selected-caption');
    caption.append(
      element('span', '', 'Selected ' + properties.kind),
      element('strong', '', metricDistance(properties.distance_m)),
    );
    details.append(
      caption,
      element('h3', '', labelFor(properties)),
      element('p', 'selected-details', classFor(properties) + ' · ' + relationLabel[properties.relationship]),
      sourceLink('View OpenStreetMap entry ↗', properties.source_url),
    );
  }

  function chooseFinding(finding, { scrollList = false, recenter = false } = {}) {
    rows.get(selected?.properties.osm_way_id)?.setAttribute('aria-pressed', 'false');
    selected = finding;
    const row = rows.get(finding?.properties.osm_way_id);
    row?.setAttribute('aria-pressed', 'true');
    if (row && scrollList) {
      const scrollArea = list.getBoundingClientRect();
      const rowArea = row.getBoundingClientRect();
      if (rowArea.top < scrollArea.top) list.scrollTop -= scrollArea.top - rowArea.top;
      if (rowArea.bottom > scrollArea.bottom) list.scrollTop += rowArea.bottom - scrollArea.bottom;
    }
    map.select(finding?.properties.osm_way_id, recenter);
    renderDetails();
  }

  function renderFindings(keepScroll = false) {
    const term = search.value.trim().toLocaleLowerCase('en-PH');
    const visible = findings.filter(({ properties }) => {
      const matchesKind = filter === 'all' || filter === properties.kind;
      const searchable = [labelFor(properties), properties.kind, classFor(properties), properties.osm_way_id].join(' ');
      return matchesKind && searchable.toLocaleLowerCase('en-PH').includes(term);
    });
    if (sort.value === 'named') {
      // The report is already distance-sorted, so ties retain that order.
      visible.sort((a, b) => Number(Boolean(b.properties.name)) - Number(Boolean(a.properties.name)));
    }

    map.show(visible);
    byId('finding-count').textContent = visible.length === findings.length
      ? numberFormat.format(visible.length) + ' mapped'
      : numberFormat.format(visible.length) + ' of ' + numberFormat.format(findings.length);
    rows.clear();
    const scrollTop = keepScroll ? list.scrollTop : 0;
    const fragment = document.createDocumentFragment();
    for (const finding of visible.slice(0, visibleLimit)) {
      const { properties } = finding;
      const item = element('li');
      const button = element('button', 'finding ' + properties.kind);
      button.type = 'button';
      button.setAttribute('aria-pressed', 'false');
      const swatch = element('span', 'feature-line');
      swatch.setAttribute('aria-hidden', 'true');
      const copy = element('span', 'feature-copy');
      copy.append(element('span', 'feature-title', labelFor(properties)), element('span', 'feature-class', classFor(properties)));
      button.append(swatch, copy, element('span', 'feature-distance', metricDistance(properties.distance_m)));
      button.addEventListener('click', () => chooseFinding(finding, { recenter: true }));
      rows.set(properties.osm_way_id, button);
      item.append(button);
      fragment.append(item);
    }
    if (!visible.length) fragment.append(element('li', 'empty', 'No matching findings.'));
    if (visible.length > visibleLimit) {
      const item = element('li', 'more-findings');
      const more = element('button', 'text-button', 'Show more findings');
      more.type = 'button';
      more.addEventListener('click', () => {
        const nextId = visible[visibleLimit].properties.osm_way_id;
        visibleLimit += pageSize;
        renderFindings(true);
        rows.get(nextId)?.focus({ preventScroll: true });
      });
      item.append(more);
      fragment.append(item);
    }
    list.replaceChildren(fragment);
    list.scrollTop = scrollTop;
    chooseFinding(visible.includes(selected) ? selected : visible[0] ?? null);
  }

  function resetFindings() {
    visibleLimit = pageSize;
    renderFindings();
  }

  for (const button of filters) {
    button.addEventListener('click', () => {
      filter = button.dataset.filter;
      filters.forEach((candidate) => candidate.setAttribute('aria-pressed', String(candidate === button)));
      resetFindings();
    });
  }
  search.addEventListener('input', resetFindings);
  sort.addEventListener('change', resetFindings);
  byId('fit-map').addEventListener('click', () => map.fit());
  byId('fit-city').addEventListener('click', () => map.fitCity());
  byId('zoom-in').addEventListener('click', () => map.zoom(1.4));
  byId('zoom-out').addEventListener('click', () => map.zoom(1 / 1.4));
  byId('sources-button').addEventListener('click', () => byId('sources-dialog').showModal());
  byId('new-screening').addEventListener('click', () => {
    showWorkspace();
    title.focus();
  });
  const intake = setupIntake(context, showReport);
  const upload = byId('upload-outline');
  upload.addEventListener('click', intake.openUpload);
  beginDrawing.addEventListener('click', () => {
    draft = [];
    updateDrawing();
    byId('drawing-title').focus({ preventScroll: true });
    if (matchMedia('(max-width: 900px)').matches) byId('map-stage').scrollIntoView({ block: 'nearest' });
  });
  byId('undo-drawing').addEventListener('click', () => {
    draft?.pop();
    updateDrawing();
  });
  byId('cancel-drawing').addEventListener('click', () => {
    draft = null;
    updateDrawing();
    beginDrawing.focus();
  });
  byId('finish-drawing').addEventListener('click', () => {
    if (!draft || draft.length < 3) return;
    const [first] = draft;
    intake.openDrawing({ type: 'Polygon', coordinates: [[...draft, first]] });
  });

  const demo = byId('open-demo');
  const demoStatus = byId('demo-status');
  demo.addEventListener('click', async () => {
    for (const control of [demo, upload, beginDrawing]) control.disabled = true;
    demoStatus.textContent = 'Loading the park demo…';
    try {
      demoReport ??= await getJson('/api/report');
      showReport(demoReport, 'demo');
      demoStatus.textContent = '';
    } catch {
      demoStatus.textContent = 'The demo could not be loaded. Try again.';
    } finally {
      for (const control of [demo, upload, beginDrawing]) control.disabled = false;
    }
  });
  showWorkspace();
  byId('sources-button').disabled = false;
}

initialize().catch((error) => {
  console.error(error);
  byId('dashboard').hidden = true;
  byId('loading-status').hidden = false;
  byId('loading-status').textContent = 'The Pasig map could not be loaded. Reload to try again.';
});
