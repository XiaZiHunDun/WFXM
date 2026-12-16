-- Phase 20 P1：条件触发本地子集（预算超支提醒）。
-- alert_on_overspend 为 true 时，记账后当月该预算首次被突破会创建一次性提醒。
ALTER TABLE ledger_budgets ADD COLUMN IF NOT EXISTS alert_on_overspend boolean NOT NULL DEFAULT false;
