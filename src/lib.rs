use std::collections::HashSet;
use std::io::{self, Read};

use geo::{
    BoundingRect, Coord, Distance, Euclidean, Intersects, LineString, Polygon, PreparedGeometry,
    Rect, Relate, Validation,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

mod intake;
pub use intake::{IntakeError, Preview, preview_property, screen_demo, screen_property};

pub const PARK_SNAPSHOT: &[u8] = include_bytes!("../fixtures/pasig.json");
const MAX_SNAPSHOT_BYTES: u64 = 16 * 1024 * 1024;
const DEFAULT_RADIUS_M: u16 = 500;
const MIN_RADIUS_M: u16 = 1;
const MAX_RADIUS_M: u16 = 800;
const UTM_ZONE: u8 = 51;
const ATTRIBUTION: &str = "© OpenStreetMap contributors";
const DATA_LICENSE_URL: &str = "https://www.openstreetmap.org/copyright";

type LonLat = [f64; 2];

#[derive(Debug, Error)]
pub enum ReportError {
    #[error("could not read snapshot: {0}")]
    Read(#[from] io::Error),
    #[error("snapshot exceeds {MAX_SNAPSHOT_BYTES} bytes")]
    SnapshotTooLarge,
    #[error("invalid snapshot JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("unsupported snapshot schema version {0}")]
    Version(u32),
    #[error("invalid park geometry: {0}")]
    Park(&'static str),
    #[error("invalid Pasig coverage data: {0}")]
    Coverage(&'static str),
    #[error("invalid geometry for OpenStreetMap way {0}: {1}")]
    Way(u64, &'static str),
    #[error("duplicate OpenStreetMap way {0}")]
    DuplicateWay(u64),
    #[error(transparent)]
    Intake(#[from] IntakeError),
}

#[derive(Deserialize)]
struct Snapshot {
    schema_version: u32,
    sources: Sources,
    park: Park,
    city_boundary: Option<Vec<Vec<LonLat>>>,
    ways: Vec<Way>,
}

#[derive(Deserialize, Serialize)]
struct Sources {
    #[serde(skip_serializing_if = "Option::is_none")]
    park: Option<Source>,
    surroundings: Source,
    #[serde(skip_serializing_if = "Option::is_none")]
    city_boundary: Option<Source>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    regional_extracts: Vec<Source>,
    query_bbox: [f64; 4],
}

#[derive(Deserialize, Serialize)]
struct Source {
    url: String,
    retrieved_utc: String,
}

#[derive(Deserialize)]
struct Park {
    osm_relation_id: u64,
    name: String,
    rings: Vec<Vec<LonLat>>,
}

#[derive(Deserialize)]
struct Way {
    osm_way_id: u64,
    kind: WayKind,
    class: String,
    name: Option<String>,
    coordinates: Vec<LonLat>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum WayKind {
    Road,
    Waterway,
}

#[derive(Serialize)]
pub struct Report {
    #[serde(rename = "type")]
    geojson_type: &'static str,
    metadata: ReportMetadata,
    features: Vec<Feature>,
}

#[derive(Serialize)]
struct ReportMetadata {
    schema_version: u32,
    search_radius_m: f64,
    search_radius_limits_m: [u16; 2],
    measurement_crs: &'static str,
    scope: &'static str,
    attribution: &'static str,
    data_license_url: &'static str,
    sources: Sources,
    ways_examined: usize,
    roads_found: usize,
    waterways_found: usize,
}

#[derive(Serialize)]
struct Feature {
    #[serde(rename = "type")]
    geojson_type: &'static str,
    geometry: Geometry,
    properties: Properties,
}

#[derive(Serialize)]
#[serde(tag = "type", content = "coordinates")]
enum Geometry {
    Polygon(Vec<Vec<LonLat>>),
    LineString(Vec<LonLat>),
}

#[derive(Serialize)]
#[serde(tag = "role", rename_all = "snake_case")]
enum Properties {
    StudySite {
        name: String,
        #[serde(flatten)]
        origin: SiteOrigin,
    },
    Finding {
        kind: WayKind,
        class: String,
        name: Option<String>,
        osm_way_id: u64,
        source_url: String,
        relationship: Relationship,
        distance_m: f64,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum SiteOrigin {
    OpenStreetMap {
        osm_relation_id: u64,
        source_url: String,
    },
    Upload {
        boundary_source: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Relationship {
    IntersectsOutline,
    WithinOutline,
    Nearby,
}

/// Analyze a saved public snapshot and return a GeoJSON FeatureCollection.
pub fn analyze(snapshot: impl Read) -> Result<Report, ReportError> {
    analyze_at_radius(snapshot, DEFAULT_RADIUS_M)
}

fn analyze_at_radius(snapshot: impl Read, radius_m: u16) -> Result<Report, ReportError> {
    let Snapshot {
        park,
        ways,
        sources,
        ..
    } = read_snapshot(snapshot)?;
    let site = project_polygon(&park.rings).map_err(ReportError::Park)?;
    let site_feature = site_feature(
        park.name,
        park.rings,
        SiteOrigin::OpenStreetMap {
            osm_relation_id: park.osm_relation_id,
            source_url: format!(
                "https://www.openstreetmap.org/relation/{}",
                park.osm_relation_id
            ),
        },
    );
    screen(ways, sources, &site, site_feature, radius_m)
}

fn read_snapshot(snapshot: impl Read) -> Result<Snapshot, ReportError> {
    let mut bytes = Vec::new();
    snapshot
        .take(MAX_SNAPSHOT_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
        return Err(ReportError::SnapshotTooLarge);
    }
    let snapshot: Snapshot = serde_json::from_slice(&bytes)?;
    if snapshot.schema_version != 1 {
        return Err(ReportError::Version(snapshot.schema_version));
    }

    Ok(snapshot)
}

fn site_feature(name: String, rings: Vec<Vec<LonLat>>, origin: SiteOrigin) -> Feature {
    Feature {
        geojson_type: "Feature",
        geometry: Geometry::Polygon(rings),
        properties: Properties::StudySite { name, origin },
    }
}

fn screen(
    ways: Vec<Way>,
    sources: Sources,
    site: &Polygon<f64>,
    site_feature: Feature,
    radius_m: u16,
) -> Result<Report, ReportError> {
    let search_radius_m = f64::from(radius_m);
    let bounds = site
        .bounding_rect()
        .ok_or(ReportError::Coverage("site has no spatial extent"))?;
    let search_envelope = Rect::new(
        Coord {
            x: bounds.min().x - search_radius_m,
            y: bounds.min().y - search_radius_m,
        },
        Coord {
            x: bounds.max().x + search_radius_m,
            y: bounds.max().y + search_radius_m,
        },
    );
    let prepared_site = PreparedGeometry::from(site);
    let mut findings = Vec::new();
    let mut seen_ways = HashSet::new();
    let ways_examined = ways.len();
    let mut roads_found = 0;
    let mut waterways_found = 0;

    for way in ways {
        let id = way.osm_way_id;
        if !seen_ways.insert(id) {
            return Err(ReportError::DuplicateWay(id));
        }
        let line = project_line(&way.coordinates).map_err(|reason| ReportError::Way(id, reason))?;
        if !line.is_valid() {
            return Err(ReportError::Way(
                id,
                "line needs at least two distinct positions",
            ));
        }
        // A way beyond this rectangle cannot be within the search radius.
        if line
            .bounding_rect()
            .is_some_and(|bounds| !search_envelope.intersects(&bounds))
        {
            continue;
        }
        let topology = prepared_site.relate(&line);
        let (distance_m, relationship) = if topology.is_contains_properly() {
            (0.0, Relationship::WithinOutline)
        } else if topology.is_intersects() {
            (0.0, Relationship::IntersectsOutline)
        } else {
            let distance = Euclidean.distance(site, &line);
            if distance > search_radius_m {
                continue;
            }
            (distance, Relationship::Nearby)
        };
        match way.kind {
            WayKind::Road => roads_found += 1,
            WayKind::Waterway => waterways_found += 1,
        }
        let feature = Feature {
            geojson_type: "Feature",
            geometry: Geometry::LineString(way.coordinates),
            properties: Properties::Finding {
                kind: way.kind,
                class: way.class,
                name: way.name,
                osm_way_id: id,
                source_url: format!("https://www.openstreetmap.org/way/{id}"),
                relationship,
                distance_m,
            },
        };
        findings.push((distance_m, id, feature));
    }

    findings.sort_unstable_by(
        |(left_distance, left_id, _), (right_distance, right_id, _)| {
            left_distance
                .total_cmp(right_distance)
                .then(left_id.cmp(right_id))
        },
    );
    let features = std::iter::once(site_feature)
        .chain(findings.into_iter().map(|(_, _, feature)| feature))
        .collect();
    Ok(Report {
        geojson_type: "FeatureCollection",
        metadata: ReportMetadata {
            schema_version: 1,
            search_radius_m,
            search_radius_limits_m: [MIN_RADIUS_M, MAX_RADIUS_M],
            measurement_crs: "EPSG:32651",
            scope: "Proximity to the submitted site polygon in a saved public map snapshot. Road and waterway distances use mapped lines.",
            attribution: ATTRIBUTION,
            data_license_url: DATA_LICENSE_URL,
            sources,
            ways_examined,
            roads_found,
            waterways_found,
        },
        features,
    })
}

fn project_polygon(rings: &[Vec<LonLat>]) -> Result<Polygon<f64>, &'static str> {
    let mut projected_rings = rings.iter().map(|ring| {
        if ring.len() < 4 || ring.first() != ring.last() {
            return Err("expected a closed ring with at least four positions");
        }
        project_line(ring)
    });
    let exterior = projected_rings.next().ok_or("missing exterior ring")??;
    let holes = projected_rings.collect::<Result<_, _>>()?;
    let polygon = Polygon::new(exterior, holes);
    if !polygon.is_valid() {
        return Err("invalid polygon topology");
    }
    Ok(polygon)
}

fn project_line(coordinates: &[LonLat]) -> Result<LineString<f64>, &'static str> {
    let meters = coordinates
        .iter()
        .map(|&[longitude, latitude]| {
            if !(120.0..=126.0).contains(&longitude) || !(0.0..=84.0).contains(&latitude) {
                return Err("expected longitude and latitude in northern UTM Zone 51");
            }
            let (northing, easting, _) = utm::to_utm_wgs84(latitude, longitude, UTM_ZONE);
            Ok(Coord {
                x: easting,
                y: northing,
            })
        })
        .collect::<Result<_, _>>()?;
    Ok(LineString::new(meters))
}
