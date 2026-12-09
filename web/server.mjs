import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer from 1 to 65535.');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const executable = process.platform === 'win32' ? 'mapdocket.exe' : 'mapdocket';
const engine = join(root, 'target', 'debug', executable);
const engineOptions = {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  timeout: 45000,
  windowsHide: true,
};
let report;
try {
  report = execFileSync(engine, engineOptions);
} catch (error) {
  console.error('Could not run the MapDocket Rust CLI. Run cargo build --locked first.');
  throw error;
}

const snapshot = JSON.parse(readFileSync(join(root, 'fixtures', 'pasig.json'), 'utf8'));
const surfaceData = JSON.parse(readFileSync(new URL('./data/basemap.json', import.meta.url), 'utf8'));
const { search_radius_m: defaultRadius, search_radius_limits_m: [minRadius, maxRadius] } =
  JSON.parse(report).metadata;
const context = JSON.stringify({
  bounds: snapshot.sources.query_bbox,
  city_boundary: snapshot.city_boundary,
  radius_settings: { default_m: defaultRadius, min_m: minRadius, max_m: maxRadius },
  sources: {
    surroundings: snapshot.sources.surroundings,
    city_boundary: snapshot.sources.city_boundary,
  },
  ways: snapshot.ways.map(({ kind, class: category, coordinates }) => ({
    kind, class: category, coordinates,
  })),
  surfaces: surfaceData,
});

const html = 'text/html; charset=utf-8';
const json = 'application/geo+json; charset=utf-8';
const applicationJson = 'application/json; charset=utf-8';
const assets = new Map([
  ['/', [html, readFileSync(new URL('./public/index.html', import.meta.url))]],
  ['/styles.css', ['text/css; charset=utf-8', readFileSync(new URL('./public/styles.css', import.meta.url))]],
  ['/favicon.ico', ['image/x-icon', readFileSync(new URL('./public/favicon.ico', import.meta.url))]],
  ['/app.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./public/app.js', import.meta.url))]],
  ['/map.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./public/map.js', import.meta.url))]],
  ['/intake.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./public/intake.js', import.meta.url))]],
  ['/api/report', [json, report]],
  ['/api/map-context', [applicationJson, context]],
  ['/api/lagoon-outline', [json, readFileSync(new URL('./data/lagoon-outline.geojson', import.meta.url))]],
  ['/api/city-hall-outline', [json, readFileSync(new URL('./data/city-hall-outline.geojson', import.meta.url))]],
  ['/download/mapdocket-report.geojson', [json, report]],
]);

const intakeRoutes = new Map([
  ['/api/intake/preview', '--preview-intake'],
  ['/api/intake/screen', '--screen-intake'],
  ['/api/demo/screen', '--screen-demo'],
]);
const localHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
const maxIntakeBytes = 128 * 1024;
let intakeInProgress = 0;

function sendError(response, status, message) {
  response.writeHead(status, { 'Content-Type': applicationJson });
  response.end(JSON.stringify({ error: message }));
}

// Spawn a bounded worker with a fixed argument. The request is data on stdin.
function runIntake(mode, input, response) {
  return new Promise((resolve) => {
    const child = execFile(engine, [mode], engineOptions, (error, stdout, stderr) => {
      if (!response.destroyed) {
        if (!error) {
          response.writeHead(200, {
            'Content-Type': mode === '--preview-intake' ? applicationJson : json,
          }).end(stdout);
        } else if (error.code === 2) {
          sendError(response, 422, stderr.trim().replace(/^mapdocket:\s*/, ''));
        } else {
          sendError(response, 500, 'The Rust intake engine could not finish the request.');
        }
      }
      resolve();
    });
    child.stdin.on('error', () => {}); // The callback reports an early worker exit.
    child.stdin.end(input);
  });
}

async function handleIntake(request, response, mode, host) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    sendError(response, 405, 'Use POST for screening requests.');
    return;
  }
  if (request.headers.origin && request.headers.origin !== `http://${host}`) {
    sendError(response, 403, 'Open MapDocket on localhost to run a screening.');
    return;
  }
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    sendError(response, 415, 'The property request must be JSON.');
    return;
  }
  if (Number(request.headers['content-length']) > maxIntakeBytes) {
    response.setHeader('Connection', 'close');
    sendError(response, 413, 'The property request exceeds 128 KiB.');
    return;
  }
  if (intakeInProgress >= 2) {
    response.setHeader('Connection', 'close');
    sendError(response, 503, 'Intake is busy. Try again shortly.');
    return;
  }

  intakeInProgress++;
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxIntakeBytes) {
        response.setHeader('Connection', 'close');
        sendError(response, 413, 'The property request exceeds 128 KiB.');
        return;
      }
      chunks.push(chunk);
    }
    await runIntake(mode, Buffer.concat(chunks, size), response);
  } catch {
    if (!response.destroyed && !response.headersSent) {
      sendError(response, 400, 'Could not read the property request.');
    }
  } finally {
    intakeInProgress--;
  }
}

const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (request, response) => {
  response.setHeader('Content-Security-Policy',
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cache-Control', 'no-store');
  const host = request.headers.host?.toLowerCase();
  if (!localHosts.has(host)) {
    sendError(response, 400, 'MapDocket accepts local requests only.');
    return;
  }
  const path = (request.url ?? '/').split('?', 1)[0];
  const intake = intakeRoutes.get(path);
  if (intake) {
    void handleIntake(request, response, intake, host);
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const asset = assets.get(path);
  if (!asset) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(request.method === 'HEAD' ? undefined : 'Page not found.');
    return;
  }
  const [contentType, body] = asset;
  response.setHeader('Content-Type', contentType);
  response.setHeader('Content-Length', Buffer.byteLength(body));
  if (path === '/download/mapdocket-report.geojson') {
    response.setHeader('Content-Disposition', 'attachment; filename="mapdocket-report.geojson"');
  }
  response.end(request.method === 'HEAD' ? undefined : body);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`MapDocket is running at http://localhost:${port}/`);
});
