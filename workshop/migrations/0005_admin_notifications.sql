CREATE TABLE admin_email_jobs (
  id TEXT PRIMARY KEY,
  workshop_id TEXT NOT NULL REFERENCES workshops(id),
  registration_id TEXT NOT NULL UNIQUE REFERENCES registrations(id) ON DELETE CASCADE,
  workshop_title TEXT NOT NULL,
  active_registrations INTEGER NOT NULL,
  remaining_seats INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','accepted','delivered','bounced','complained','permanent_failure','suppressed')),
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_expires_at INTEGER,
  provider_id TEXT UNIQUE,
  last_error_code TEXT,
  accepted_at INTEGER,
  delivered_at INTEGER,
  first_attempt_at INTEGER,
  last_attempt_at INTEGER
);
CREATE INDEX admin_email_jobs_due ON admin_email_jobs(state,next_attempt_at,due_at);
CREATE INDEX admin_email_jobs_workshop ON admin_email_jobs(workshop_id,state);

-- Each committed registration holds one seat, even when the participant opts out of email.
CREATE TRIGGER registration_admin_notification AFTER INSERT ON registrations
BEGIN
  INSERT INTO admin_email_jobs(id,workshop_id,registration_id,workshop_title,active_registrations,remaining_seats,due_at,expires_at,next_attempt_at)
  SELECT NEW.id||':admin-registration',w.id,NEW.id,w.title,totals.seats,w.capacity-totals.seats,NEW.created_at,NEW.created_at+86400,NEW.created_at
  FROM workshops w
  JOIN (SELECT count(*) AS seats FROM registrations WHERE workshop_id=NEW.workshop_id) totals
  WHERE w.id=NEW.workshop_id;
END;

CREATE TABLE admin_email_events (
  provider_event_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES admin_email_jobs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE TRIGGER admin_email_delivery_event AFTER INSERT ON admin_email_events
BEGIN
  UPDATE admin_email_jobs SET state=CASE
    WHEN NEW.type='email.complained' OR state='complained' THEN 'complained'
    WHEN NEW.type='email.bounced' OR state='bounced' THEN 'bounced'
    WHEN NEW.type='email.delivered' OR state='delivered' THEN 'delivered'
    ELSE state END,
    delivered_at=CASE WHEN NEW.type='email.delivered' THEN min(coalesce(delivered_at,NEW.occurred_at),NEW.occurred_at) ELSE delivered_at END
  WHERE id=NEW.job_id;
END;
