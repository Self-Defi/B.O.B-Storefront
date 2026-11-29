CREATE TABLE registration_diagnostics (
  minute INTEGER NOT NULL,
  reason TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count > 0),
  PRIMARY KEY(minute,reason)
);
