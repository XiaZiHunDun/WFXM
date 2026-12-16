-- Phase 20 P1：条件触发本地子集（久坐/固定间隔提醒）。
-- interval_minutes 仅 repeat=interval 使用，表示两次提醒之间的分钟数。
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS interval_minutes integer;
