export function metricDistance(meters) {
  if (meters > 0 && meters < 1) return '<1 m';
  return Math.round(meters).toLocaleString('en-PH') + ' m';
}

const ROAD_CLASSES = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);
const MAP_CACHE_PADDING = 256;
const ZOOM_SETTLE_MS = 120;

function bounds(points) {
  return points.reduce(([west, south, east, north], [x, y]) => [
    Math.min(west, x), Math.min(south, y), Math.max(east, x), Math.max(north, y),
  ], [Infinity, Infinity, -Infinity, -Infinity]);
}

function distanceToSegment(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / lengthSquared)) : 0;
  return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2;
}

export function createMap(canvas, scaleLabel, site, mapContext, findings, radius, onSelect) {
  const ctx = canvas.getContext('2d');
  const basemap = document.createElement('canvas');
  const basemapCtx = basemap.getContext('2d', { alpha: false });
  if (!ctx || !basemapCtx) throw new Error('The browser could not initialize the map canvas.');

  const [west, south, east, north] = bounds(site?.geometry.coordinates[0] ?? mapContext.city_boundary[0]);
  const longitude = (west + east) / 2;
  const latitude = (south + north) / 2;
  const longitudeScale = 111320 * Math.cos(latitude * Math.PI / 180);
  const latitudeScale = 110760;
  const project = ([lon, lat]) => [(lon - longitude) * longitudeScale, (lat - latitude) * latitudeScale];
  const pathBounds = new WeakMap();
  const path = (positions) => {
    const projected = positions.map(project);
    pathBounds.set(projected, bounds(projected));
    return projected;
  };
  const siteRings = site?.geometry.coordinates.map(path) ?? [];
  const cityBoundary = mapContext.city_boundary.map(path);
  const [cityWest, citySouth, cityEast, cityNorth] = bounds(cityBoundary[0]);
  const [minX, minY, maxX, maxY] = bounds(siteRings[0] ?? cityBoundary[0]);
  const [boundsWest, boundsSouth, boundsEast, boundsNorth] = mapContext.bounds;
  const [edgeLeft, edgeBottom] = project([boundsWest, boundsSouth]);
  const [edgeRight, edgeTop] = project([boundsEast, boundsNorth]);
  const buildings = mapContext.surfaces.buildings.map(path);
  const greenAreas = mapContext.surfaces.green.map(path);
  const waterAreas = mapContext.surfaces.water.map(path);
  const contextWater = [];
  const contextRoads = [];
  const mainRoads = [];
  for (const way of mapContext.ways) {
    const group = way.kind === 'waterway' ? contextWater : ROAD_CLASSES.has(way.class) ? mainRoads : contextRoads;
    group.push(path(way.coordinates));
  }

  const lines = new Map();
  for (const finding of findings) {
    const coordinates = path(finding.geometry.coordinates);
    const anchor = coordinates.reduce((closest, point) =>
      Math.hypot(...point) < Math.hypot(...closest) ? point : closest);
    lines.set(finding.properties.osm_way_id, { finding, coordinates, anchor });
  }

  const view = { x: 0, y: 0, scale: 0, fit: 1, cityFit: 1, width: 0, height: 0, pixelRatio: 1 };
  let cachedView = null;
  let visibleExtent = [edgeLeft, edgeBottom, edgeRight, edgeTop];
  let visible = [...lines.values()];
  let active = null;
  let draft = null;
  let onDrawPoint = null;
  let drag = null;
  let frame = 0;
  let zoomTimer = 0;
  let displayedScale = 0;
  const controls = new AbortController();
  const listen = (type, handler, options) => {
    canvas.addEventListener(type, handler, { ...options, signal: controls.signal });
  };

  function screen([x, y]) {
    return [(x - view.x) * view.scale + view.width / 2, (view.y - y) * view.scale + view.height / 2];
  }

  function world(x, y) {
    return [view.x + (x - view.width / 2) / view.scale, view.y - (y - view.height / 2) / view.scale];
  }

  function paintPath(target, positions, close = false) {
    const [left, bottom, right, top] = pathBounds.get(positions);
    const [visibleLeft, visibleBottom, visibleRight, visibleTop] = visibleExtent;
    if (right < visibleLeft || left > visibleRight || top < visibleBottom || bottom > visibleTop) return;
    positions.forEach((point, index) => {
      const [x, y] = screen(point);
      if (index === 0) target.moveTo(x, y);
      else target.lineTo(x, y);
    });
    if (close) target.closePath();
  }

  function fillAreas(target, areas, color) {
    target.beginPath();
    for (const ring of areas) paintPath(target, ring, true);
    target.fillStyle = color;
    target.fill('nonzero');
  }

  function strokePaths(target, paths, color, width) {
    target.beginPath();
    for (const points of paths) paintPath(target, points);
    target.strokeStyle = color;
    target.lineWidth = width;
    target.stroke();
  }

  function label(text, x, y, style) {
    ctx.font = style.font;
    const maxWidth = Math.min(235, view.width - 38);
    if (maxWidth < 45 || y < 12 || y > view.height - 13) return;
    const width = Math.min(ctx.measureText(text).width, maxWidth - 16) + 16;
    const left = Math.min(view.width - width - 7, Math.max(7, x - width / 2));
    ctx.beginPath();
    ctx.roundRect(left, y - 12, width, 24, 5);
    ctx.fillStyle = style.background;
    ctx.fill();
    ctx.strokeStyle = style.outline;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = style.foreground;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, left + 8, y, width - 16);
  }

  function drawDraft() {
    if (!draft?.length) return;
    ctx.beginPath();
    paintPath(ctx, draft, draft.length >= 3);
    if (draft.length >= 3) {
      ctx.fillStyle = '#e7ae845e';
      ctx.fill();
    }
    ctx.strokeStyle = '#9f4828';
    ctx.lineWidth = 2.4;
    ctx.stroke();
    draft.forEach((point, index) => {
      const [x, y] = screen(point);
      ctx.beginPath();
      ctx.arc(x, y, index === 0 ? 5 : 4, 0, Math.PI * 2);
      ctx.fillStyle = index === 0 ? '#9f4828' : '#fffefa';
      ctx.fill();
      ctx.strokeStyle = index === 0 ? '#fffefa' : '#9f4828';
      ctx.lineWidth = 1.7;
      ctx.stroke();
    });
  }

  function drawMapLayers(target, fullDetail) {
    fillAreas(target, greenAreas, '#dce7d3');
    if (fullDetail && view.scale >= .24) fillAreas(target, buildings, '#deddd2');
    strokePaths(target, contextRoads, '#d6d6c9', 2.5);
    strokePaths(target, contextRoads, '#fffdf4', 1.5);
    strokePaths(target, mainRoads, '#c9c8b9', 5);
    strokePaths(target, mainRoads, '#fffdf1', 3.5);
    strokePaths(target, contextWater, '#9bbfbe', Math.max(2.8, Math.min(12, view.scale * 7)));

    target.beginPath();
    siteRings.forEach((ring) => paintPath(target, ring, true));
    target.fillStyle = '#b6d0a9d6';
    target.fill('evenodd');
    fillAreas(target, waterAreas, '#a5c9c6');

    const visibleRoads = [];
    const visibleWaterways = [];
    for (const line of visible) {
      const group = line.finding.properties.kind === 'road' ? visibleRoads : visibleWaterways;
      group.push(line.coordinates);
    }
    strokePaths(target, visibleRoads, '#787c6b9e', 1.4);
    strokePaths(target, visibleWaterways, '#4f8797', 2.7);

    if (view.scale <= view.cityFit * 1.25) fillAreas(target, cityBoundary, '#9cbd9c30');
    target.setLineDash([5, 4]);
    strokePaths(target, cityBoundary, '#456e56', 1.5);
    target.setLineDash([]);

    target.beginPath();
    siteRings.forEach((ring) => paintPath(target, ring, true));
    target.strokeStyle = '#336a48';
    target.lineWidth = 2.2;
    target.stroke();
  }

  function cachedSection(padPixels) {
    if (!cachedView || (!zoomTimer && (!cachedView.fullDetail || cachedView.scale !== view.scale))) {
      return null;
    }
    const pixelsPerMeter = cachedView.scale * view.pixelRatio;
    const ratio = cachedView.scale / view.scale;
    const width = canvas.width * ratio;
    const height = canvas.height * ratio;
    const left = padPixels + (canvas.width - width) / 2 + (view.x - cachedView.x) * pixelsPerMeter;
    const top = padPixels + (canvas.height - height) / 2 + (cachedView.y - view.y) * pixelsPerMeter;
    const x = ratio === 1 ? Math.round(left) : left;
    const y = ratio === 1 ? Math.round(top) : top;
    if (x < 0 || y < 0 || x + width > basemap.width || y + height > basemap.height) return null;
    return [x, y, width, height];
  }

  function paintBasemap() {
    const { x, y, scale, pixelRatio, width, height } = view;
    const pad = Math.min(MAP_CACHE_PADDING, Math.ceil(Math.min(width, height) / 2));
    const padPixels = Math.round(pad * pixelRatio);
    // Copy a crop during panning and scale it during a zoom gesture.
    let section = cachedSection(padPixels);
    if (!section) {
      // Zooming out can reveal new terrain. Defer building footprints until the zoom settles.
      const fullDetail = !zoomTimer;
      const cacheWidth = canvas.width + 2 * padPixels;
      const cacheHeight = canvas.height + 2 * padPixels;
      if (basemap.width !== cacheWidth) basemap.width = cacheWidth;
      if (basemap.height !== cacheHeight) basemap.height = cacheHeight;
      basemapCtx.resetTransform();
      basemapCtx.fillStyle = '#edece3';
      basemapCtx.fillRect(0, 0, cacheWidth, cacheHeight);
      basemapCtx.setTransform(pixelRatio, 0, 0, pixelRatio, padPixels, padPixels);
      basemapCtx.lineJoin = 'round';
      basemapCtx.lineCap = 'round';
      const margin = padPixels / pixelRatio + 12;
      visibleExtent = [...world(-margin, height + margin), ...world(width + margin, -margin)];
      drawMapLayers(basemapCtx, fullDetail);
      cachedView = { x, y, scale, fullDetail };
      section = [padPixels, padPixels, canvas.width, canvas.height];
    }

    ctx.resetTransform();
    ctx.drawImage(
      basemap, ...section, 0, 0, canvas.width, canvas.height,
    );
  }

  function draw() {
    frame = 0;
    if (!view.scale) return;
    paintBasemap();
    visibleExtent = [...world(-12, view.height + 12), ...world(view.width + 12, -12)];
    ctx.setTransform(view.pixelRatio, 0, 0, view.pixelRatio, 0, 0);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (active) {
      strokePaths(ctx, [active.coordinates], '#fff1e4', 7);
      strokePaths(ctx, [active.coordinates], '#b6532b', 3.5);
    }

    drawDraft();

    const [siteX, siteY] = screen([0, 0]);
    if (site && siteX >= 0 && siteX <= view.width && siteY >= 0 && siteY <= view.height) {
      const siteHeight = (maxY - minY) * view.scale;
      const labelY = siteHeight < 72 ? siteY - siteHeight / 2 - 15 : siteY;
      label(site.properties.name, siteX, Math.max(14, labelY), {
        font: '700 11px "Segoe UI", sans-serif', background: '#eff5e8', outline: '#77987b', foreground: '#244e35',
      });
    }
    if (active && view.scale > view.cityFit * 1.6) {
      const [x, y] = screen(active.anchor);
      if (x >= 0 && x <= view.width) {
        const name = active.finding.properties.name ?? 'Selected segment';
        const yShift = Math.abs(siteY - y) < 32 ? 33 : 17;
        label(name, x, y - yShift, {
          font: '700 11px "Segoe UI", sans-serif', background: '#fff5ed', outline: '#c78664', foreground: '#893e21',
        });
      }
    }

    if (displayedScale !== view.scale) {
      const meters = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000].findLast((value) => value * view.scale <= 105) ?? 10;
      scaleLabel.style.width = Math.max(22, meters * view.scale) + 'px';
      scaleLabel.textContent = metricDistance(meters);
      displayedScale = view.scale;
    }
  }

  function redraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function constrainCenter() {
    view.x = Math.min(edgeRight, Math.max(edgeLeft, view.x));
    view.y = Math.min(edgeTop, Math.max(edgeBottom, view.y));
  }

  function stopZoom() {
    clearTimeout(zoomTimer);
    zoomTimer = 0;
  }

  function fit() {
    if (!site) {
      fitCity();
      return;
    }
    stopZoom();
    view.x = 0;
    view.y = 0;
    view.scale = view.fit;
    redraw();
  }

  function fitCity() {
    stopZoom();
    view.x = (cityWest + cityEast) / 2;
    view.y = (citySouth + cityNorth) / 2;
    view.scale = view.cityFit;
    redraw();
  }

  function zoom(factor, x = view.width / 2, y = view.height / 2) {
    if (!view.scale) return;
    const minimum = Math.min(view.fit * .58, view.cityFit * .8);
    const nextScale = Math.min(Math.max(2.5, view.fit * 8), Math.max(minimum, view.scale * factor));
    if (nextScale === view.scale) return;
    const target = world(x, y);
    view.scale = nextScale;
    const shifted = world(x, y);
    view.x += target[0] - shifted[0];
    view.y += target[1] - shifted[1];
    constrainCenter();
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      zoomTimer = 0;
      redraw();
    }, ZOOM_SETTLE_MS);
    redraw();
  }

  function pick(x, y) {
    const [wx, wy] = world(x, y);
    const margin = 8 / view.scale;
    let best = margin ** 2;
    let match = null;
    for (const line of visible) {
      const [left, bottom, right, top] = pathBounds.get(line.coordinates);
      if (wx < left - margin || wx > right + margin || wy < bottom - margin || wy > top + margin) continue;
      for (let i = 1; i < line.coordinates.length; i++) {
        const distance = distanceToSegment(wx, wy, line.coordinates[i - 1], line.coordinates[i]);
        if (distance < best) {
          best = distance;
          match = line;
        }
      }
    }
    return match?.finding;
  }

  function pointerPosition(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  listen('wheel', (event) => {
    event.preventDefault();
    zoom(event.deltaY < 0 ? 1.2 : 1 / 1.2, ...pointerPosition(event));
  }, { passive: false });

  listen('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    const { clientX: x, clientY: y } = event;
    drag = { x, y, startX: x, startY: y, moved: false, id: event.pointerId };
    canvas.setPointerCapture(event.pointerId);
  });

  listen('pointermove', (event) => {
    if (!drag) {
      canvas.classList.toggle('hovering', !onDrawPoint && Boolean(pick(...pointerPosition(event))));
      return;
    }
    if (event.pointerId !== drag.id) return;
    const { clientX: x, clientY: y } = event;
    if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) > 5) {
      drag.moved = true;
      canvas.classList.add('dragging');
    }
    if (drag.moved) {
      view.x -= (x - drag.x) / view.scale;
      view.y += (y - drag.y) / view.scale;
      constrainCenter();
      redraw();
      drag.x = x;
      drag.y = y;
    }
  });

  listen('pointerup', (event) => {
    if (drag?.id !== event.pointerId) return;
    if (!drag.moved && view.scale) {
      const position = pointerPosition(event);
      if (onDrawPoint) {
        const [x, y] = world(...position);
        onDrawPoint([
          Number((longitude + x / longitudeScale).toFixed(7)),
          Number((latitude + y / latitudeScale).toFixed(7)),
        ]);
      } else {
        const item = pick(...position);
        if (item) onSelect(item);
      }
    }
    drag = null;
    canvas.classList.remove('dragging');
  });
  listen('lostpointercapture', () => {
    drag = null;
    canvas.classList.remove('dragging');
  });

  const observer = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    if (!width || !height) return;
    const previousFit = view.fit;
    view.width = width;
    view.height = height;
    view.pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    cachedView = null;
    canvas.width = Math.round(width * view.pixelRatio);
    canvas.height = Math.round(height * view.pixelRatio);
    view.cityFit = Math.min(
      (width - 44) / (cityEast - cityWest),
      (height - 44) / (cityNorth - citySouth),
    );
    view.fit = site ? Math.min(
      (width - 26) / (maxX - minX + radius * 2),
      (height - 24) / (maxY - minY + radius * 2),
    ) : view.cityFit;
    if (view.scale) view.scale *= view.fit / previousFit;
    else fit();
    redraw();
  });
  observer.observe(canvas);

  return {
    fit,
    fitCity,
    zoom,
    destroy() {
      controls.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
      stopZoom();
      if (drag && canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
      canvas.classList.remove('hovering', 'dragging', 'drawing');
    },
    drawOutline(points, placePoint = null) {
      draft = points ? path(points) : null;
      onDrawPoint = placePoint;
      canvas.classList.toggle('drawing', Boolean(placePoint));
      canvas.classList.remove('hovering');
      redraw();
    },
    show(items) {
      visible = items.map(({ properties }) => lines.get(properties.osm_way_id));
      cachedView = null;
      redraw();
    },
    select(id, recenter = false) {
      active = lines.get(id) ?? null;
      if (active && recenter && view.scale) {
        const [x, y] = screen(active.anchor);
        if (x < 30 || x > view.width - 30 || y < 30 || y > view.height - 30) {
          [view.x, view.y] = active.anchor;
          constrainCenter();
        }
      }
      redraw();
    },
  };
}
