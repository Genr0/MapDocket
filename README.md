# MapDocket

MapDocket is a Rust-first property screening prototype for preliminary review. The first case uses Maybunga Rainforest Park in Pasig City and nearby roads and waterways from a dated OpenStreetMap snapshot.

## Open the local dashboard

From the project folder with Rust and Node.js installed, run:

```powershell
cargo build --locked
node web/server.mjs
```

Open [MapDocket on localhost](http://localhost:4173/). It starts on the Pasig map with no property selected. Choose **Draw on map** or **Upload GeoJSON** to begin, or select **Maybunga Rainforest Park** to open the demo. After screening, select a mapped road or waterway to see its distance and original OpenStreetMap entry. **Fit Pasig** shows the full city boundary and **Fit site** returns to the property. Press Ctrl+C in the server terminal to stop it. Set `PORT` before launching if port 4173 is in use.

The Node.js server runs the Rust CLI at startup and for submitted outlines. The map uses the screening snapshot and display-only OpenStreetMap building and land-cover context. The dashboard runs without tile requests or an internet connection after the initial Rust build.

With the dashboard running, use `node --test web/server.test.mjs` in another terminal to check the dashboard routes and GeoJSON download.

### Draw or upload an outline

To draw, zoom to the property and click or tap its corners in order. Use **Undo point** to fix the last corner. **Finish outline** closes the polygon and opens the preview. The report records that the outline was drawn on the map.

To upload, choose **Upload GeoJSON**, enter a property name and boundary source, and select one 2D WGS 84 GeoJSON polygon. Select **Preview outline**. After checking the location, choose **Run screening**. The Boating Lagoon and Temporary Pasig City Hall samples use real public map outlines. [Boating Lagoon](https://www.openstreetmap.org/way/558701036) · [Temporary Pasig City Hall](https://www.openstreetmap.org/way/1336852682)

Set **Search radius** in the preview, or change it in the results and click **Apply** to rerun the same outline. You can use any whole number from 1 to 800 m, with a default of 500 m. Each GeoJSON download records the radius and source data used for the displayed results.

Intake accepts a Polygon, a Polygon Feature, or a FeatureCollection containing one Polygon Feature. The property outline must lie within the mapped Pasig City boundary. The saved data extends at least 800 m beyond the boundary, so properties near the edge can include roads and waterways in neighboring areas. The upload stays in the local browser session and the loopback worker. Download the property report to keep it and the entered boundary source when the tab closes or reloads. [Mapped Pasig City boundary](https://www.openstreetmap.org/relation/131703)

## Run the first case

```powershell
cargo run --locked -- mapdocket-report.geojson
```

The first build downloads the locked Rust dependencies. The program then uses the saved data and runs offline. It writes a GeoJSON feature collection with a study-site polygon, a source link and measured distance for each finding, and report metadata with the snapshot dates and counts. Use a new filename for another export or omit the filename to print the GeoJSON to the terminal.

```powershell
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

## What the Rust code does

- `src/main.rs` is the command-line entry point. It passes the saved snapshot to the analysis and writes the output to a new file or stdout.
- `src/lib.rs` defines the expected input and output as Rust structs. Serde turns JSON into those structs, and a `Result` lets the analysis return a typed error when input is invalid.
- The engine measures the minimum distance from each mapped line to the site polygon in meters. It projects longitude and latitude into WGS 84 / UTM Zone 51N (EPSG:32651) for the calculation and keeps the original longitude and latitude in the map export. A line that touches or crosses an edge is marked `intersects_outline`. A line wholly inside the site scores zero meters and is marked `within_outline`. Other lines within the selected radius are marked `nearby`. [Coordinate reference system](https://epsg.io/32651)

## Data and scope

`fixtures/pasig.json` records when its sources were retrieved and the extent used to select features. The study-site and city outlines came from one-time lookups of OpenStreetMap relations 3319945 and 131703. The screening snapshot combines Metro Manila and Calabarzon extracts downloaded December 8, 2026. Ways with overlapping regional coverage are merged by OpenStreetMap ID. The fixture includes selected road classes and mapped river, stream, canal, drain, and ditch lines. [Regional OpenStreetMap extracts](https://download.openstreetmap.fr/extracts/asia/philippines/) · [OpenStreetMap park entry](https://www.openstreetmap.org/relation/3319945)

Map data © OpenStreetMap contributors, available under the Open Database License. The program uses the saved lookup and has no runtime geocoding or network calls. [OpenStreetMap attribution and license](https://www.openstreetmap.org/copyright) · [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/)

Measurements apply to the submitted outline and mapped road and waterway lines in the saved search area. The OpenStreetMap city boundary defines app coverage. Survey boundaries, access rights, zoning, and hazard assessments require their own records. The Rust reader limits snapshots to 16 MiB and expects positions in northern UTM Zone 51. This case uses public data and needs no client records.
