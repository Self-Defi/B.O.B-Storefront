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
  WHERE r.workshop_id=NEW.id AND r.opt_out_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM suppressions WHERE email_hmac=r.email_hmac)
  AND (
    (NEW.status='cancelled' AND j.kind='cancellation')
    OR (NEW.status='held' AND j.kind='followup')
    OR (OLD.status='published' AND NEW.status='published' AND NEW.schedule_revision<>OLD.schedule_revision AND
      ((j.kind='reschedule' AND NEW.start_utc>NEW.updated_at) OR (j.offset>0 AND NEW.start_utc-j.offset>=NEW.updated_at)))
  )
  ON CONFLICT(registration_id,kind,revision) DO NOTHING;
END;

CREATE TRIGGER registration_opt_out AFTER UPDATE OF opt_out_at ON registrations
WHEN NEW.opt_out_at IS NOT NULL
BEGIN
  UPDATE email_jobs SET state='suppressed',last_error_code='opt_out',lease_token=NULL,lease_expires_at=NULL
  WHERE registration_id=NEW.id AND state IN ('queued','leased');
END;

CREATE TRIGGER delivery_event AFTER INSERT ON provider_events
BEGIN
  UPDATE email_jobs SET state=CASE
    WHEN NEW.type='email.complained' OR state='complained' THEN 'complained'
    WHEN NEW.type='email.bounced' OR state='bounced' THEN 'bounced'
    WHEN NEW.type='email.delivered' OR state='delivered' THEN 'delivered'
    ELSE state END,
    delivered_at=CASE WHEN NEW.type='email.delivered' THEN min(coalesce(delivered_at,NEW.occurred_at),NEW.occurred_at) ELSE delivered_at END
  WHERE id=NEW.job_id;
  INSERT INTO suppressions(email_hmac,reason,created_at)
  SELECT r.email_hmac,NEW.type,NEW.received_at FROM registrations r JOIN email_jobs j ON j.registration_id=r.id
  WHERE j.id=NEW.job_id AND NEW.type IN ('email.bounced','email.complained')
  ON CONFLICT(email_hmac) DO NOTHING;
END;
