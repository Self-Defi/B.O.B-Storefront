PRAGMA foreign_keys = ON;

CREATE TABLE workshops (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 50 CHECK(duration_minutes = 50),
  start_utc INTEGER, end_utc INTEGER, timezone TEXT NOT NULL DEFAULT 'UTC',
  meet_url TEXT, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','cancelled','held')),
  schedule_revision INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
  reminder_drift_seconds INTEGER NOT NULL DEFAULT 600 CHECK(reminder_drift_seconds BETWEEN 60 AND 1800),
  capacity INTEGER NOT NULL DEFAULT 25 CHECK(capacity BETWEEN 1 AND 100),
  automation_paused INTEGER NOT NULL DEFAULT 0 CHECK(automation_paused IN (0,1)),
  approved_at INTEGER, organizer_calendar_id TEXT, organizer_event_id TEXT, conference_request_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK((start_utc IS NULL AND end_utc IS NULL) OR (start_utc IS NOT NULL AND end_utc = start_utc + 3000)),
  CHECK(status NOT IN ('published','held') OR (start_utc IS NOT NULL AND meet_url IS NOT NULL AND approved_at IS NOT NULL))
);
CREATE TABLE registrations (
  id TEXT PRIMARY KEY, workshop_id TEXT NOT NULL REFERENCES workshops(id),
  full_name TEXT NOT NULL, email_original TEXT NOT NULL, email_key TEXT NOT NULL,
  consent_version TEXT NOT NULL, consent_at INTEGER NOT NULL, opt_out_at INTEGER,
  receipt_hash TEXT NOT NULL UNIQUE, receipt_expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  email_hmac TEXT NOT NULL, UNIQUE(workshop_id,email_key)
);
CREATE INDEX registrations_admin ON registrations(workshop_id,created_at);
CREATE TABLE email_jobs (
  id TEXT PRIMARY KEY, workshop_id TEXT NOT NULL REFERENCES workshops(id),
  registration_id TEXT NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('confirmation','reminder24','reminder1','followup','reschedule','cancellation')),
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','accepted','delivered','bounced','complained','permanent_failure','suppressed')),
  due_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL, lease_token TEXT, lease_expires_at INTEGER,
  provider_id TEXT UNIQUE, last_error_code TEXT, accepted_at INTEGER, delivered_at INTEGER,
  first_attempt_at INTEGER, last_attempt_at INTEGER,
  UNIQUE(registration_id,kind,revision)
);
CREATE INDEX email_jobs_due ON email_jobs(state,next_attempt_at,due_at);
CREATE TABLE provider_events (
  provider_event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES email_jobs(id) ON DELETE CASCADE,
  type TEXT NOT NULL, occurred_at INTEGER NOT NULL, received_at INTEGER NOT NULL
);
CREATE TABLE suppressions (email_hmac TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE admin_audit (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, workshop_id TEXT NOT NULL REFERENCES workshops(id),
  revision INTEGER NOT NULL, occurred_at INTEGER NOT NULL, redacted_metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE rate_limits (bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE send_budget (
  job_id TEXT NOT NULL, attempt INTEGER NOT NULL, day TEXT NOT NULL, month TEXT NOT NULL,
  PRIMARY KEY(job_id, attempt)
);
CREATE INDEX send_budget_days ON send_budget(day);
CREATE INDEX send_budget_months ON send_budget(month);

CREATE TRIGGER registration_guard BEFORE INSERT ON registrations
WHEN NOT EXISTS (
  SELECT 1 FROM workshops w
  WHERE w.id=NEW.workshop_id AND w.status='published' AND w.automation_paused=0
  AND w.start_utc>NEW.created_at
  AND w.capacity>(SELECT count(*) FROM registrations WHERE workshop_id=w.id)
  AND NOT EXISTS (SELECT 1 FROM suppressions WHERE email_hmac=NEW.email_hmac)
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER registration_jobs AFTER INSERT ON registrations
BEGIN
  INSERT INTO email_jobs(id,workshop_id,registration_id,revision,kind,due_at,expires_at,next_attempt_at)
  SELECT NEW.id||':confirmation:'||schedule_revision,id,NEW.id,schedule_revision,'confirmation',NEW.created_at,start_utc,NEW.created_at
  FROM workshops WHERE id=NEW.workshop_id;

  INSERT INTO email_jobs(id,workshop_id,registration_id,revision,kind,due_at,expires_at,next_attempt_at)
  SELECT NEW.id||':'||kind||':'||schedule_revision,id,NEW.id,schedule_revision,kind,start_utc-offset,start_utc-offset+reminder_drift_seconds,start_utc-offset
  FROM workshops CROSS JOIN (SELECT 'reminder24' kind,86400 offset UNION ALL SELECT 'reminder1',3600)
  WHERE id=NEW.workshop_id AND start_utc-offset>=NEW.created_at;
END;
