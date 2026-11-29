ALTER TABLE google_connections ADD COLUMN preparation_scan_token uuid;
CREATE INDEX google_preparation_scan_due ON google_connections(next_preparation_scan,user_id);
