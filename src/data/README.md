# Service Region Boundaries (`service-regions.geojson`)

GeoJSON `FeatureCollection` defining supported delivery coverage regions for Otlob In.

## Current Regions

1. **Markaz Nabroh (`code: "nabroh"`)**
   - Administrative boundary (`Feature<Polygon>`) for Markaz Nabroh (`shapeName: "Nebro"`, `shapeID: "37247803B57477737935705"`).
   - Reference source: `0badran/khidma-api` (`src/data/nabaroh-boundary.geojson`), originally from geoBoundaries EGY ADM2 (OCHA ROMENA/HDX & CAPMAS, `CC BY 3.0 IGO`).

2. **Sersaq (`code: "nabroh"`, `subRegion: "sersaq"`)**
   - Extended coverage polygon adjacent to Nabroh's southeastern boundary along the Nabroh–Talkha corridor (`lat: 31.062..31.089`, `lng: 31.320..31.350`), stopping before Talkha and Mansoura city limits.

## Adding New Regions (e.g., Talkha, Mansoura)

Append a new `Feature` with `geometry.type` of `"Polygon"` or `"MultiPolygon"` and `properties`:

```json
{
  "type": "Feature",
  "properties": {
    "code": "talkha",
    "name": "مركز طلخا"
  },
  "geometry": {
    "type": "Polygon",
    "coordinates": [[...]]
  }
}
```

No code changes are required in `service-area.service.ts` or `/api/v1/geo/check` — restart the server to reload the updated file.
