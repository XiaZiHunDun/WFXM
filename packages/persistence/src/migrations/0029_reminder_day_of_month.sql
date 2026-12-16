-- Phase 20 P1: monthly reminders keep their intended day-of-month, so a short
-- month (Feb) clamps to the last day without drifting the rest of the series.
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS day_of_month integer;
