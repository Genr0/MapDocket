import assert from 'node:assert/strict';
import test from 'node:test';

const origin = process.env.MAPDOCKET_TEST_URL ?? 'http://localhost:4173/';
const request = (path, options) => fetch(new URL(path, origin), options);

test('serves the dashboard and browser assets', async () => {
  const home = await request('/');
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /id="site-map"/);
  assert.match(html, /<h1[^>]*>Screen a property<\/h1>/);
  assert.match(html, /id="screening-summary"[^>]* hidden/);
  assert.match(html, /id="begin-drawing"[^>]*>/);

  const assets = await Promise.all(
    ['/styles.css', '/app.js', '/map.js', '/intake.js', '/favicon.ico'].map((path) => request(path, { method: 'HEAD' })),
  );
  for (const asset of assets) {
    assert.equal(asset.status, 200);
    assert.equal((await asset.text()).length, 0);
  }
});

test('serves a Rust report and an identical GeoJSON download', async () => {
  const [response, download, map] = await Promise.all([
    request('/api/report'), request('/download/mapdocket-report.geojson'), request('/api/map-context'),
  ]);
  assert.equal(response.status, 200);
  assert.equal(download.status, 200);
  assert.equal(map.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment/);
  const report = await response.json();
  assert.deepEqual(await download.json(), report);
  assert.equal(report.type, 'FeatureCollection');
  assert.equal(report.features[0].properties.osm_relation_id, 3319945);
  const { roads_found, waterways_found, ways_examined } = report.metadata;
  assert.equal(report.features.length, roads_found + waterways_found + 1);
  const context = await map.json();
  assert.deepEqual(context.radius_settings, { default_m: 500, min_m: 1, max_m: 800 });
  assert.equal(context.ways.length, ways_examined);
  assert.ok(context.ways.length > 20000);
  assert.ok(context.city_boundary[0].length > 400);
  assert.equal(report.metadata.sources.city_boundary.url, 'https://www.openstreetmap.org/relation/131703');
  assert.ok(context.surfaces.buildings.length > 0);
});

function intakeRequest(path, input) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

test('previews and screens a real uploaded outline', async () => {
  const outline = await (await request('/api/lagoon-outline')).json();
  const input = {
    name: outline.properties.name,
    boundary_source: outline.properties.boundary_source,
    outline,
  };
  const previewResponse = await intakeRequest('/api/intake/preview', input);
  assert.equal(previewResponse.status, 200);
  const { site, search_radius_m } = await previewResponse.json();
  assert.equal(search_radius_m, 500);
  assert.deepEqual(site.geometry, outline.geometry);

  const screenResponse = await intakeRequest('/api/intake/screen', input);
  assert.equal(screenResponse.status, 200);
  const report = await screenResponse.json();
  assert.deepEqual(report.features[0], site);
  assert.equal(report.features[0].properties.boundary_source, outline.properties.boundary_source);
  assert.ok(report.features.length > 1);

  input.search_radius_m = 150;
  const updated = await intakeRequest('/api/intake/screen', input);
  assert.equal(updated.status, 200);
  const narrow = await updated.json();
  assert.equal(narrow.metadata.search_radius_m, 150);
  assert.ok(narrow.features.length > 1 && narrow.features.length < report.features.length);
  assert.deepEqual(narrow.features[0], site);
});

test('reruns the park demo with its original site and validates the radius', async () => {
  const defaultReport = await (await request('/api/report')).json();
  const response = await intakeRequest('/api/demo/screen', { search_radius_m: 250 });
  assert.equal(response.status, 200);
  const updated = await response.json();
  assert.equal(updated.metadata.search_radius_m, 250);
  assert.deepEqual(updated.metadata.sources.park, defaultReport.metadata.sources.park);
  assert.deepEqual(updated.features[0], defaultReport.features[0]);
  assert.ok(updated.features.length > 1 && updated.features.length < defaultReport.features.length);
  assert.ok(updated.features.slice(1).every(({ properties }) => properties.distance_m <= 250));

  const invalid = await intakeRequest('/api/demo/screen', { search_radius_m: 801 });
  assert.equal(invalid.status, 422);
  assert.match((await invalid.json()).error, /from 1 to 800 m/);
});

test('returns validation feedback for a point and enforces the size limit', async () => {
  const point = await intakeRequest('/api/intake/preview', {
    name: 'A point', boundary_source: 'Test', outline: { type: 'Point', coordinates: [121.098, 14.574] },
  });
  assert.equal(point.status, 422);
  assert.match((await point.json()).error, /GeoJSON Polygon/);
  const large = await intakeRequest('/api/intake/preview', { padding: 'x'.repeat(128 * 1024) });
  assert.equal(large.status, 413);
});

test('accepts a property outside the previous map extent and rejects a property beyond Pasig', async () => {
  const cityHall = await (await request('/api/city-hall-outline')).json();
  assert.ok(cityHall.geometry.coordinates[0].every(([, latitude]) => latitude > 14.582));
  const input = {
    name: cityHall.properties.name,
    boundary_source: cityHall.properties.boundary_source,
    outline: cityHall,
  };
  const response = await intakeRequest('/api/intake/screen', input);
  assert.equal(response.status, 200);
  assert.ok((await response.json()).features.length > 1);

  input.outline = {
    type: 'Polygon',
    coordinates: [[[121.114, 14.573], [121.115, 14.573], [121.115, 14.574],
      [121.114, 14.574], [121.114, 14.573]]],
  };
  const outside = await intakeRequest('/api/intake/preview', input);
  assert.equal(outside.status, 422);
  assert.match((await outside.json()).error, /within the mapped Pasig City boundary/);
});
