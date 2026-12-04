import { useEffect } from 'react';
import { useMap } from 'react-leaflet';
import { leafletLayer } from 'protomaps-leaflet';

// The background map: streets, places and water, drawn in the browser from
// one file of UK map data in our own storage bucket (see
// docs/runbooks/map-tiles.md). No map company is asked for anything, so none
// learns a user's IP address or which part of the country they are looking
// at, which for a driver is roughly where they are. The file is read from
// Google Cloud Storage in London, which already hosts the app.
//
// The file is an extract of OpenStreetMap, built by Protomaps and uploaded by
// the Map tiles workflow. Labels use the device's own fonts; nothing else is
// fetched.

// Overridable for local development, e.g. PUBLIC_MAP_TILES_URL=/tiles/dev.pmtiles.
export const MAP_TILES_URL = (import.meta.env.PUBLIC_MAP_TILES_URL as string | undefined) || 'https://storage.googleapis.com/mybackhaul-app-maptiles/uk.pmtiles';

// The deepest zoom the file holds (MAXZOOM in .github/workflows/map-tiles.yml).
// Closer in, the map enlarges that level's shapes rather than asking for more.
export const MAP_DATA_MAXZOOM = 14;

export const MAP_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · <a href="https://protomaps.com">Protomaps</a>';

export default function BaseMap() {
  const map = useMap();
  useEffect(() => {
    const layer = leafletLayer({
      url: MAP_TILES_URL,
      flavor: 'light',
      lang: 'en',
      maxDataZoom: MAP_DATA_MAXZOOM,
      attribution: MAP_ATTRIBUTION,
    });
    layer.addTo(map);
    return () => {
      layer.remove();
    };
  }, [map]);
  return null;
}
