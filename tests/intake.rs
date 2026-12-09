use mapdocket::{
    IntakeError, PARK_SNAPSHOT, ReportError, analyze, preview_property, screen_demo,
    screen_property,
};
use serde_json::{Value, json};

const LAGOON: &str = include_str!("../web/data/lagoon-outline.geojson");

fn request(outline: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "name": "Boating Lagoon",
        "boundary_source": "OpenStreetMap way 558701036",
        "outline": outline
    }))
    .unwrap()
}

fn request_with_radius(outline: Value, radius: Value) -> Vec<u8> {
    let mut input: Value = serde_json::from_slice(&request(outline)).unwrap();
    input["search_radius_m"] = radius;
    serde_json::to_vec(&input).unwrap()
}

#[test]
fn uploaded_site_uses_its_own_boundary_and_provenance() {
    let outline: Value = serde_json::from_str(LAGOON).unwrap();
    let input = request(outline.clone());
    let preview = serde_json::to_value(preview_property(input.as_slice()).unwrap()).unwrap();
    let report = serde_json::to_value(screen_property(input.as_slice()).unwrap()).unwrap();

    let site = &report["features"][0];
    assert_eq!(site, &preview["site"]);
    assert_eq!(site["geometry"], outline["geometry"]);
    assert_eq!(
        site["properties"]["boundary_source"],
        "OpenStreetMap way 558701036"
    );
    assert!(site["properties"].get("osm_relation_id").is_none());
    assert!(report["metadata"]["sources"].get("park").is_none());
    assert_eq!(preview["search_radius_m"], 500.0);
    let demo = serde_json::to_value(analyze(PARK_SNAPSHOT).unwrap()).unwrap();
    assert_ne!(
        report["metadata"]["roads_found"],
        demo["metadata"]["roads_found"]
    );
    assert!(report["metadata"]["waterways_found"].as_u64().unwrap() > 0);
}

#[test]
fn accepts_a_polygon_or_single_feature_collection() {
    let feature: Value = serde_json::from_str(LAGOON).unwrap();
    let collection = json!({"type": "FeatureCollection", "features": [feature]});
    for outline in [collection["features"][0]["geometry"].clone(), collection] {
        assert!(preview_property(request(outline).as_slice()).is_ok());
    }
}

#[test]
fn accepts_the_previous_edge_and_rejects_an_outline_outside_pasig() {
    let feature: Value = serde_json::from_str(LAGOON).unwrap();
    let collection = request(json!({"type": "FeatureCollection", "features": [feature, feature]}));
    assert!(matches!(
        preview_property(collection.as_slice()),
        Err(ReportError::Intake(IntakeError::MultipleFeatures))
    ));

    let near_previous_edge = request(json!({
        "type": "Polygon",
        "coordinates": [[[121.090,14.573],[121.091,14.573],[121.091,14.574],
                          [121.090,14.574],[121.090,14.573]]]
    }));
    assert!(preview_property(near_previous_edge.as_slice()).is_ok());

    let outside_city = request(json!({
        "type": "Polygon",
        "coordinates": [[[121.114,14.573],[121.115,14.573],[121.115,14.574],
                          [121.114,14.574],[121.114,14.573]]]
    }));
    for result in [
        preview_property(outside_city.as_slice()).map(|_| ()),
        screen_property(outside_city.as_slice()).map(|_| ()),
    ] {
        assert!(matches!(
            result,
            Err(ReportError::Intake(IntakeError::OutsideCity))
        ));
    }
}

#[test]
fn the_complete_city_outline_has_800_m_of_saved_coverage() {
    let snapshot: Value = serde_json::from_slice(PARK_SNAPSHOT).unwrap();
    let input = request_with_radius(
        json!({"type": "Polygon", "coordinates": snapshot["city_boundary"]}),
        json!(800),
    );
    let preview = serde_json::to_value(preview_property(input.as_slice()).unwrap()).unwrap();
    assert_eq!(preview["search_radius_m"], 800.0);
    assert_eq!(
        preview["site"]["geometry"]["coordinates"],
        snapshot["city_boundary"]
    );
}

#[test]
fn preview_and_report_use_the_selected_radius() {
    let outline: Value = serde_json::from_str(LAGOON).unwrap();
    let input = request_with_radius(outline.clone(), json!(150));
    let preview = serde_json::to_value(preview_property(input.as_slice()).unwrap()).unwrap();
    let narrow = serde_json::to_value(screen_property(input.as_slice()).unwrap()).unwrap();
    let wide = serde_json::to_value(screen_property(request(outline).as_slice()).unwrap()).unwrap();

    assert_eq!(preview["search_radius_m"], 150.0);
    assert_eq!(narrow["metadata"]["search_radius_m"], 150.0);
    let narrow_features = narrow["features"].as_array().unwrap();
    let wide_features = wide["features"].as_array().unwrap();
    assert_eq!(narrow_features[0], preview["site"]);
    assert!(narrow_features.len() > 1 && narrow_features.len() < wide_features.len());
    assert!(wide_features.starts_with(narrow_features));
    assert!(
        narrow_features[1..]
            .iter()
            .all(|feature| { feature["properties"]["distance_m"].as_f64().unwrap() <= 150.0 })
    );
}

#[test]
fn rejects_invalid_radii_for_both_property_and_demo() {
    let outline: Value = serde_json::from_str(LAGOON).unwrap();
    for radius in [
        json!(0),
        json!(801),
        json!(-1),
        json!(2.5),
        json!("5"),
        Value::Null,
    ] {
        let property = request_with_radius(outline.clone(), radius.clone());
        let demo = serde_json::to_vec(&json!({ "search_radius_m": radius })).unwrap();
        for result in [
            preview_property(property.as_slice()).map(|_| ()),
            screen_demo(demo.as_slice()).map(|_| ()),
        ] {
            assert!(matches!(
                result,
                Err(ReportError::Intake(IntakeError::Radius))
            ));
        }
    }
}

#[test]
fn rejects_invalid_polygon_and_oversized_input() {
    let unclosed = request(json!({
        "type": "Polygon",
        "coordinates": [[[121.097,14.573],[121.098,14.573],[121.098,14.574],[121.097,14.574]]]
    }));
    assert!(matches!(
        preview_property(unclosed.as_slice()),
        Err(ReportError::Intake(IntakeError::Geometry(_)))
    ));
    assert!(matches!(
        preview_property(std::io::repeat(b' ')),
        Err(ReportError::Intake(IntakeError::TooLarge))
    ));
}
