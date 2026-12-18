ALTER TABLE ai_asset_versions ADD COLUMN version_id TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_asset_versions ADD COLUMN content_digest TEXT NOT NULL DEFAULT '';
DROP TRIGGER version_immutable_update ON ai_asset_versions;
UPDATE ai_asset_versions SET version_id = id WHERE version_id = '';
UPDATE ai_asset_versions SET content_digest = 'sha256:' || lower(definition_hash) WHERE content_digest = '';
CREATE TRIGGER version_immutable_update BEFORE UPDATE ON ai_asset_versions FOR EACH ROW EXECUTE FUNCTION immutable_version_fn();
CREATE UNIQUE INDEX idx_versions_version_id ON ai_asset_versions(version_id);

CREATE OR REPLACE FUNCTION version_contract_insert_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version_id IS NULL OR length(NEW.version_id) < 8 THEN
    RAISE EXCEPTION 'digest_invalid';
  END IF;
  IF NEW.content_digest <> 'sha256:' || lower(NEW.definition_hash) THEN
    RAISE EXCEPTION 'digest_invalid';
  END IF;
  IF NEW.content_digest !~ '^sha256:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'digest_invalid';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER version_contract_insert BEFORE INSERT ON ai_asset_versions FOR EACH ROW EXECUTE FUNCTION version_contract_insert_fn();

CREATE TABLE ai_asset_latest(asset_id TEXT PRIMARY KEY REFERENCES ai_assets(id), version_id TEXT NOT NULL, version INTEGER NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP);
INSERT INTO ai_asset_latest(asset_id, version_id, version) SELECT v.asset_id, v.version_id, v.version FROM ai_asset_versions v WHERE v.version = (SELECT MAX(version) FROM ai_asset_versions WHERE asset_id = v.asset_id);

CREATE OR REPLACE FUNCTION version_latest_projection_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ai_asset_latest(asset_id, version_id, version, updated_at) VALUES (NEW.asset_id, NEW.version_id, NEW.version, CURRENT_TIMESTAMP)
  ON CONFLICT(asset_id) DO UPDATE SET version_id = EXCLUDED.version_id, version = EXCLUDED.version, updated_at = CURRENT_TIMESTAMP WHERE EXCLUDED.version > ai_asset_latest.version;
  RETURN NEW;
END; $$;
CREATE TRIGGER version_latest_projection AFTER INSERT ON ai_asset_versions FOR EACH ROW EXECUTE FUNCTION version_latest_projection_fn();

CREATE TABLE ai_asset_version_revocations(version_id TEXT PRIMARY KEY REFERENCES ai_asset_versions(id), asset_id TEXT NOT NULL, version INTEGER NOT NULL, reason TEXT NOT NULL CHECK(length(btrim(reason)) > 0), revoked_by TEXT NOT NULL REFERENCES users(id), revoked_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(asset_id, version));
CREATE TRIGGER revocation_immutable_update BEFORE UPDATE ON ai_asset_version_revocations FOR EACH ROW EXECUTE FUNCTION immutable_audit_fn();
CREATE TRIGGER revocation_immutable_delete BEFORE DELETE ON ai_asset_version_revocations FOR EACH ROW EXECUTE FUNCTION immutable_audit_fn();

CREATE OR REPLACE FUNCTION policy_alias_revoked_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM ai_asset_version_revocations r WHERE r.asset_id = NEW.asset_id AND r.version = NEW.version) THEN
    RAISE EXCEPTION 'version_revoked';
  END IF;
  RETURN NEW;
END; $$;
-- Trigger names are ordered so PostgreSQL (alphabetical) fires policy checks before the revocation check, matching SQLite creation order.
CREATE TRIGGER policy_alias_insert_revoked BEFORE INSERT ON ai_asset_aliases FOR EACH ROW EXECUTE FUNCTION policy_alias_revoked_fn();
CREATE TRIGGER policy_alias_update_revoked BEFORE UPDATE ON ai_asset_aliases FOR EACH ROW EXECUTE FUNCTION policy_alias_revoked_fn();
