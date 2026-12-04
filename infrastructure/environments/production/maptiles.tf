# The UK background map (docs/runbooks/map-tiles.md).
#
# One file, uk.pmtiles (about 1.4 GB), that every map in the app reads in
# small byte ranges and draws in the browser. It lives in its own bucket, in
# London next to the users, because:
#   - Firebase Hosting cannot serve a file this size in ranges: it answered
#     503 to a plain range request and compressed the rest (#84, reverted in #87);
#   - the Firebase Storage bucket is in the US and also holds private files
#     (proof-of-delivery photos), so it must never be made public.
#
# Nothing here is private: it is OpenStreetMap data. So the bucket is publicly
# readable, and only the deploy account may write to it. Users' browsers fetch
# from storage.googleapis.com (Google, already our processor), not from any
# map company.

resource "google_storage_bucket" "maptiles" {
  name                        = "${var.project_id}-maptiles"
  location                    = "EUROPE-WEST2"
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "inherited"
  force_destroy               = true # nothing here that cannot be cut again

  # Only the app's own pages may read it from a browser, with Range requests
  # and the headers the map library needs to see.
  cors {
    origin          = ["https://${var.site_url}", "https://${var.project_id}.firebaseapp.com"]
    method          = ["GET", "HEAD"]
    response_header = ["Content-Range", "Content-Length", "Accept-Ranges", "ETag", "Range"]
    max_age_seconds = 3600
  }
}

resource "google_storage_bucket_iam_member" "maptiles_public_read" {
  bucket = google_storage_bucket.maptiles.name
  role   = "roles/storage.objectViewer"
  member = "allUsers"
}

resource "google_storage_bucket_iam_member" "maptiles_deployer_write" {
  bucket = google_storage_bucket.maptiles.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.deployer.email}"
}

output "maptiles_url" {
  value       = "https://storage.googleapis.com/${google_storage_bucket.maptiles.name}/uk.pmtiles"
  description = "Where the app reads the UK map from (MAP_TILES_URL in apps/web/src/app/BaseMap.tsx)."
}
