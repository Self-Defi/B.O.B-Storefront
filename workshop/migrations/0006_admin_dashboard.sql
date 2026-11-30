ALTER TABLE workshops ADD COLUMN registration_paused INTEGER NOT NULL DEFAULT 0 CHECK(registration_paused IN (0,1));
ALTER TABLE registrations ADD COLUMN removed_at INTEGER;

DROP TRIGGER registration_guard;
CREATE TRIGGER registration_guard BEFORE INSERT ON registrations
WHEN NOT EXISTS (
  SELECT 1 FROM workshops w
  WHERE w.id=NEW.workshop_id AND w.status='published' AND w.automation_paused=0 AND w.registration_paused=0
  AND w.start_utc>NEW.created_at
  AND w.capacity>(SELECT count(*) FROM registrations WHERE workshop_id=w.id AND removed_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM suppressions WHERE email_hmac=NEW.email_hmac)
)
BEGIN
  SELECT RAISE(IGNORE);
END;

DROP TRIGGER registration_admin_notification;
CREATE TRIGGER registration_admin_notification AFTER INSERT ON registrations
BEGIN
  INSERT INTO admin_email_jobs(id,workshop_id,registration_id,workshop_title,active_registrations,remaining_seats,due_at,expires_at,next_attempt_at)
  SELECT NEW.id||':admin-registration',w.id,NEW.id,w.title,totals.seats,w.capacity-totals.seats,NEW.created_at,NEW.created_at+86400,NEW.created_at
  FROM workshops w
  JOIN (SELECT count(*) AS seats FROM registrations WHERE workshop_id=NEW.workshop_id AND removed_at IS NULL) totals
  WHERE w.id=NEW.workshop_id;
END;

DROP TRIGGER workshop_lifecycle;
CREATE TRIGGER workshop_lifecycle AFTER UPDATE ON workshops
WHEN NEW.schedule_revision<>OLD.schedule_revision OR NEW.status<>OLD.status
BEGIN
  UPDATE email_jobs SET state='suppressed', last_error_code='event_changed', lease_token=NULL, lease_expires_at=NULL
  WHERE workshop_id=NEW.id AND state IN ('queued','leased') AND
    ((NEW.schedule_revision<>OLD.schedule_revision) OR (NEW.status='held' AND kind<>'followup'));

  INSERT INTO email_jobs(id,workshop_id,registration_id,revision,kind,due_at,expires_at,next_attempt_at)
  SELECT r.id||':'||j.kind||':'||NEW.schedule_revision,NEW.id,r.id,NEW.schedule_revision,j.kind,
    CASE WHEN j.offset=0 THEN NEW.updated_at ELSE NEW.start_utc-j.offset END,
    CASE WHEN j.offset=0 THEN NEW.updated_at+j.ttl ELSE NEW.start_utc-j.offset+NEW.reminder_drift_seconds END,
    CASE WHEN j.offset=0 THEN NEW.updated_at ELSE NEW.start_utc-j.offset END
  FROM registrations r CROSS JOIN (
    SELECT 'reschedule' kind,0 offset,86400 ttl UNION ALL SELECT 'cancellation',0,172800
    UNION ALL SELECT 'followup',0,604800 UNION ALL SELECT 'reminder24',86400,1800 UNION ALL SELECT 'reminder1',3600,900
  ) j
  WHERE r.workshop_id=NEW.id AND r.opt_out_at IS NULL AND r.removed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM suppressions WHERE email_hmac=r.email_hmac)
  AND (
    (NEW.status='cancelled' AND j.kind='cancellation')
    OR (NEW.status='held' AND j.kind='followup')
    OR (OLD.status='published' AND NEW.status='published' AND NEW.schedule_revision<>OLD.schedule_revision AND
      ((j.kind='reschedule' AND NEW.start_utc>NEW.updated_at) OR (j.offset>0 AND NEW.start_utc-j.offset>=NEW.updated_at)))
  )
  ON CONFLICT(registration_id,kind,revision) DO NOTHING;
END;

CREATE TRIGGER registration_removed AFTER UPDATE OF removed_at ON registrations
WHEN OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL
BEGIN
  UPDATE email_jobs SET state='suppressed',last_error_code='test_registration_removed',lease_token=NULL,lease_expires_at=NULL
  WHERE registration_id=NEW.id AND state IN ('queued','leased');
  UPDATE admin_email_jobs SET state='suppressed',last_error_code='test_registration_removed',lease_token=NULL,lease_expires_at=NULL
  WHERE registration_id=NEW.id AND state IN ('queued','leased');
END;
