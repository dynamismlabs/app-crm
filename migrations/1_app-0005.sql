CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);
UPDATE job_state SET job = 'update_crm' WHERE job = 'update_people' AND NOT EXISTS (SELECT 1 FROM job_state WHERE job = 'update_crm');


UPDATE job_runs SET job = 'update_crm' WHERE job = 'update_people';
INSERT INTO _migrations (id,checksum,applied_at) VALUES ('app-0005','816d7f75d55217593c4ab6b89a447ddd3f8cf47e630f457ffd767e89b11e5d00',CURRENT_TIMESTAMP);
