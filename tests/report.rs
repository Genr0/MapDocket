use mapdocket::{PARK_SNAPSHOT, ReportError, analyze};
use serde_json::{Value, json};

#[test]
fn real_snapshot_produces_source_linked_findings() {
    let report = serde_json::to_value(analyze(PARK_SNAPSHOT).unwrap()).unwrap();
    assert_eq!(report["type"], "FeatureCollection");
    assert_eq!(report["metadata"]["measurement_crs"], "EPSG:32651");
    assert_eq!(report["metadata"]["search_radius_m"], 500.0);
    assert!(report["metadata"]["roads_found"].as_u64().unwrap() > 0);
    assert!(report["metadata"]["waterways_found"].as_u64().unwrap() > 0);

    let features = report["features"].as_array().unwrap();
    assert_eq!(
        features[0]["properties"]["source_url"],
        "https://www.openstreetmap.org/relation/3319945"
    );
    assert_eq!(features[0]["geometry"]["type"], "Polygon");
    let distances: Vec<_> = features[1..]
        .iter()
        .map(|feature| {
            let properties = &feature["properties"];
            let id = properties["osm_way_id"].as_u64().unwrap();
            assert_eq!(
                properties["source_url"],
                format!("https://www.openstreetmap.org/way/{id}")
            );
            properties["distance_m"].as_f64().unwrap()
        })
        .collect();
    assert!(
        distances
            .iter()
            .all(|distance| (0.0..=500.0).contains(distance))
    );
    assert!(distances.is_sorted());
    assert_eq!(
        report,
        serde_json::to_value(analyze(PARK_SNAPSHOT).unwrap()).unwrap()
    );
}

#[test]
fn screening_distinguishes_crossing_interior_and_nearby_lines() {
    let snapshot = square_snapshot(json!([
        road(4, [[121.104, 14.573], [121.104, 14.574]]),
        road(3, [[121.099, 14.573], [121.099, 14.574]]),
        road(2, [[121.0972, 14.5732], [121.0978, 14.5738]]),
        road(1, [[121.0965, 14.5735], [121.099, 14.5735]])
    ]));
    let report = parse(&snapshot);
    let features = report["features"].as_array().unwrap();
    assert_eq!(features.len(), 4);
    assert_eq!(features[1]["properties"]["osm_way_id"], 1);
    assert_eq!(
        features[1]["properties"]["relationship"],
        "intersects_outline"
    );
    assert_eq!(features[1]["properties"]["distance_m"], 0.0);
    assert_eq!(features[2]["properties"]["relationship"], "within_outline");
    assert_eq!(features[2]["properties"]["distance_m"], 0.0);
    assert_eq!(features[3]["properties"]["relationship"], "nearby");
    let distance = features[3]["properties"]["distance_m"].as_f64().unwrap();
    assert!((107.0..109.0).contains(&distance));
}

#[test]
fn rejects_invalid_park_coordinates_and_open_rings() {
    let mut snapshot = square_snapshot(json!([]));
    snapshot["park"]["rings"][0][1] = json!([14.573, 121.098]);
    let input = serde_json::to_vec(&snapshot).unwrap();
    assert!(matches!(
        analyze(input.as_slice()),
        Err(ReportError::Park(_))
    ));

    snapshot["park"]["rings"][0][1] = json!([121.098, 14.573]);
    snapshot["park"]["rings"][0].as_array_mut().unwrap().pop();
    let input = serde_json::to_vec(&snapshot).unwrap();
    assert!(matches!(
        analyze(input.as_slice()),
        Err(ReportError::Park(_))
    ));
}

#[test]
fn rejects_an_oversized_snapshot_before_parsing() {
    let source = std::io::repeat(b' ');
    assert!(matches!(
        analyze(source),
        Err(ReportError::SnapshotTooLarge)
    ));
}

fn parse(snapshot: &Value) -> Value {
    let input = serde_json::to_vec(snapshot).unwrap();
    serde_json::to_value(analyze(input.as_slice()).unwrap()).unwrap()
}

fn square_snapshot(ways: Value) -> Value {
    json!({
        "schema_version": 1,
        "park": {
            "osm_relation_id": 1,
            "name": "Test square",
            "rings": [[[121.097, 14.573], [121.098, 14.573], [121.098, 14.574],
                      [121.097, 14.574], [121.097, 14.573]]]
        },
        "sources": {
            "park": {"url": "https://example.com/park", "retrieved_utc": "2026-12-08T00:00:00Z"},
            "surroundings": {"url": "https://example.com/ways", "retrieved_utc": "2026-12-08T00:00:00Z"},
            "query_bbox": [121.089, 14.566, 121.107, 14.582]
        },
        "ways": ways
    })
}

fn road(id: u64, coordinates: [[f64; 2]; 2]) -> Value {
    json!({
        "osm_way_id": id, "kind": "road", "class": "residential", "coordinates": coordinates
    })
}
