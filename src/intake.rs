use std::io::{self, Read};

use geo::{Contains, Distance, Euclidean, Polygon};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use super::{
    DEFAULT_RADIUS_M, Feature, LonLat, MAX_RADIUS_M, MIN_RADIUS_M, PARK_SNAPSHOT, Report,
    ReportError, SiteOrigin, Snapshot, analyze_at_radius, project_polygon, read_snapshot, screen,
    site_feature,
};

const MAX_BYTES: u64 = 128 * 1024;
const MAX_POSITIONS: usize = 2000;

#[derive(Debug, Error)]
pub enum IntakeError {
    #[error("could not read the screening request: {0}")]
    Read(#[from] io::Error),
    #[error("the property request exceeds 128 KiB")]
    TooLarge,
    #[error("expected a 2D GeoJSON Polygon, Polygon Feature, or single-Polygon FeatureCollection")]
    InvalidInput(#[source] serde_json::Error),
    #[error("expected a JSON object for the demo screening request")]
    InvalidDemo(#[source] serde_json::Error),
    #[error("enter a whole-number search radius from {MIN_RADIUS_M} to {MAX_RADIUS_M} m")]
    Radius,
    #[error("enter a {0} between 1 and {1} characters")]
    TextField(&'static str, usize),
    #[error("the GeoJSON collection must contain exactly one Polygon Feature")]
    MultipleFeatures,
    #[error("the outline exceeds {MAX_POSITIONS} coordinate positions")]
    TooManyPositions,
    #[error("invalid outline: {0}")]
    Geometry(&'static str),
    #[error("the property outline must be within the mapped Pasig City boundary")]
    OutsideCity,
    #[error("the saved map data does not extend {0} m around this outline")]
    OutsideCoverage(u16),
}

#[derive(Deserialize)]
struct Intake {
    name: String,
    boundary_source: String,
    outline: Outline,
    #[serde(flatten)]
    options: SearchOptions,
}

#[derive(Deserialize)]
struct SearchOptions {
    #[serde(default = "default_radius")]
    search_radius_m: Value,
}

fn default_radius() -> Value {
    Value::from(DEFAULT_RADIUS_M)
}

impl SearchOptions {
    fn radius_m(&self) -> Result<u16, IntakeError> {
        self.search_radius_m
            .as_u64()
            .and_then(|radius| u16::try_from(radius).ok())
            .filter(|radius| (MIN_RADIUS_M..=MAX_RADIUS_M).contains(radius))
            .ok_or(IntakeError::Radius)
    }
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum Outline {
    Polygon { coordinates: Vec<Vec<LonLat>> },
    Feature { geometry: PolygonGeometry },
    FeatureCollection { features: Vec<PolygonFeature> },
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum PolygonFeature {
    Feature { geometry: PolygonGeometry },
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum PolygonGeometry {
    Polygon { coordinates: Vec<Vec<LonLat>> },
}

#[derive(Serialize)]
pub struct Preview {
    site: Feature,
    search_radius_m: f64,
}

struct ValidatedOutline {
    site: Feature,
    polygon: Polygon<f64>,
    radius_m: u16,
}

/// Screen the saved park outline at the requested radius.
pub fn screen_demo(input: impl Read) -> Result<Report, ReportError> {
    let options: SearchOptions =
        serde_json::from_slice(&read_request(input)?).map_err(IntakeError::InvalidDemo)?;
    analyze_at_radius(PARK_SNAPSHOT, options.radius_m()?)
}

/// Validate an uploaded outline against the saved coverage and return its preview.
pub fn preview_property(input: impl Read) -> Result<Preview, ReportError> {
    let snapshot = read_snapshot(PARK_SNAPSHOT)?;
    let outline = read_outline(input, &snapshot)?;
    Ok(Preview {
        site: outline.site,
        search_radius_m: f64::from(outline.radius_m),
    })
}

/// Screen an uploaded outline against the saved Pasig roads and waterways.
pub fn screen_property(input: impl Read) -> Result<Report, ReportError> {
    let mut snapshot = read_snapshot(PARK_SNAPSHOT)?;
    let outline = read_outline(input, &snapshot)?;
    snapshot.sources.park = None;
    screen(
        snapshot.ways,
        snapshot.sources,
        &outline.polygon,
        outline.site,
        outline.radius_m,
    )
}

fn read_outline(input: impl Read, snapshot: &Snapshot) -> Result<ValidatedOutline, ReportError> {
    let outline = parse_outline(input)?;
    let city_rings = snapshot
        .city_boundary
        .as_deref()
        .ok_or(ReportError::Coverage("missing mapped city boundary"))?;
    let city = project_polygon(city_rings).map_err(ReportError::Coverage)?;
    if !city.contains(&outline.polygon) {
        return Err(IntakeError::OutsideCity.into());
    }
    let [west, south, east, north] = snapshot.sources.query_bbox;
    let coverage = project_polygon(&[vec![
        [west, south],
        [east, south],
        [east, north],
        [west, north],
        [west, south],
    ]])
    .map_err(ReportError::Coverage)?;
    if !coverage.contains(&outline.polygon)
        || Euclidean.distance(&outline.polygon, coverage.exterior()) < f64::from(outline.radius_m)
    {
        return Err(IntakeError::OutsideCoverage(outline.radius_m).into());
    }
    Ok(outline)
}

fn read_request(input: impl Read) -> Result<Vec<u8>, IntakeError> {
    let mut bytes = Vec::new();
    input.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(IntakeError::TooLarge);
    }
    Ok(bytes)
}

fn parse_outline(input: impl Read) -> Result<ValidatedOutline, IntakeError> {
    let input: Intake =
        serde_json::from_slice(&read_request(input)?).map_err(IntakeError::InvalidInput)?;
    let radius_m = input.options.radius_m()?;
    let name = validate_text(&input.name, "property name", 100)?;
    let boundary_source = validate_text(&input.boundary_source, "boundary source", 160)?;
    let rings = match input.outline {
        Outline::Polygon { coordinates }
        | Outline::Feature {
            geometry: PolygonGeometry::Polygon { coordinates },
        } => coordinates,
        Outline::FeatureCollection { mut features } if features.len() == 1 => {
            let PolygonFeature::Feature {
                geometry: PolygonGeometry::Polygon { coordinates },
            } = features.remove(0);
            coordinates
        }
        Outline::FeatureCollection { .. } => return Err(IntakeError::MultipleFeatures),
    };
    if rings.iter().map(Vec::len).sum::<usize>() > MAX_POSITIONS {
        return Err(IntakeError::TooManyPositions);
    }
    let polygon = project_polygon(&rings).map_err(IntakeError::Geometry)?;
    let site = site_feature(name, rings, SiteOrigin::Upload { boundary_source });
    Ok(ValidatedOutline {
        site,
        polygon,
        radius_m,
    })
}

fn validate_text(value: &str, field: &'static str, limit: usize) -> Result<String, IntakeError> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > limit || value.chars().any(char::is_control) {
        return Err(IntakeError::TextField(field, limit));
    }
    Ok(value.to_owned())
}
