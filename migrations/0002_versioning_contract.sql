ALTER TABLE ai_asset_versions ADD COLUMN version_id TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_asset_versions ADD COLUMN content_digest TEXT NOT NULL DEFAULT '';
DROP TRIGGER version_immutable_update;
UPDATE ai_asset_versions SET version_id = id WHERE version_id = '';
UPDATE ai_asset_versions SET content_digest = 'sha256:' || lower(definition_hash) WHERE content_digest = '';
CREATE TRIGGER version_immutable_update BEFORE UPDATE ON ai_asset_versions BEGIN SELECT RAISE(ABORT,'immutable_version'); END;
CREATE UNIQUE INDEX idx_versions_version_id ON ai_asset_versions(version_id);
CREATE TRIGGER version_contract_insert BEFORE INSERT ON ai_asset_versions BEGIN
 SELECT CASE WHEN NEW.version_id IS NULL OR length(NEW.version_id) < 8 THEN RAISE(ABORT,'digest_invalid') END;
 SELECT CASE WHEN NEW.content_digest <> 'sha256:' || lower(NEW.definition_hash) THEN RAISE(ABORT,'digest_invalid') END;
 SELECT CASE WHEN substr(NEW.content_digest,1,7) <> 'sha256:' OR length(NEW.content_digest) <> 71 OR substr(NEW.content_digest,8) GLOB '*[^0-9a-f]*' THEN RAISE(ABORT,'digest_invalid') END;
END;
CREATE TABLE ai_asset_latest(asset_id TEXT PRIMARY KEY REFERENCES ai_assets(id), version_id TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
INSERT INTO ai_asset_latest(asset_id, version_id, version) SELECT v.asset_id, v.version_id, v.version FROM ai_asset_versions v WHERE v.version = (SELECT MAX(version) FROM ai_asset_versions WHERE asset_id = v.asset_id);
CREATE TRIGGER version_latest_projection AFTER INSERT ON ai_asset_versions BEGIN
 INSERT INTO ai_asset_latest(asset_id, version_id, version, updated_at) VALUES (NEW.asset_id, NEW.version_id, NEW.version, CURRENT_TIMESTAMP)
 ON CONFLICT(asset_id) DO UPDATE SET version_id=excluded.version_id, version=excluded.version, updated_at=CURRENT_TIMESTAMP WHERE excluded.version > ai_asset_latest.version;
END;
CREATE TABLE ai_asset_version_revocations(version_id TEXT PRIMARY KEY REFERENCES ai_asset_versions(id), asset_id TEXT NOT NULL, version INTEGER NOT NULL, reason TEXT NOT NULL CHECK(length(trim(reason)) > 0), revoked_by TEXT NOT NULL REFERENCES users(id), revoked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(asset_id, version));
CREATE TRIGGER revocation_immutable_update BEFORE UPDATE ON ai_asset_version_revocations BEGIN SELECT RAISE(ABORT,'immutable_audit'); END;
CREATE TRIGGER revocation_immutable_delete BEFORE DELETE ON ai_asset_version_revocations BEGIN SELECT RAISE(ABORT,'immutable_audit'); END;
CREATE TRIGGER policy_alias_revoked_insert BEFORE INSERT ON ai_asset_aliases BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM ai_asset_version_revocations r WHERE r.asset_id=NEW.asset_id AND r.version=NEW.version) THEN RAISE(ABORT,'version_revoked') END;
END;
CREATE TRIGGER policy_alias_revoked_update BEFORE UPDATE ON ai_asset_aliases BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM ai_asset_version_revocations r WHERE r.asset_id=NEW.asset_id AND r.version=NEW.version) THEN RAISE(ABORT,'version_revoked') END;
END;
