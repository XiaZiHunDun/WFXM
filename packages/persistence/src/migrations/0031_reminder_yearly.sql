-- Phase 20：提醒支持年度重复（生日等）。month_of_year / day_of_month 保存
-- 年度锚点的月日；advance_days 表示提前多少天提醒（普通年度提醒为 0）。
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS month_of_year integer;
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS advance_days integer NOT NULL DEFAULT 0;
