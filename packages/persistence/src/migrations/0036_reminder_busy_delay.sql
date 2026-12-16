-- Phase 20 P1：提醒触发时若本地日历冲突则顺延。
-- delay_if_busy_minutes 为空表示不检查日历；非空时触发时刻有冲突日程则顺延该分钟数。
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS delay_if_busy_minutes integer;
