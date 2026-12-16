-- Phase 20 P1：本地记账 / 预算 / 订阅。纯本地状态，没有外部副作用。
-- 金额一律以「分」整数存储（避免浮点误差）；category 为空表示未分类，
-- 预算里 category 为空表示「总预算」。
CREATE TABLE IF NOT EXISTS ledger_entries (
  entry_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  direction text NOT NULL,
  amount_cents integer NOT NULL,
  category text NOT NULL DEFAULT '',
  merchant text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS ledger_entries_subject_occurred_idx
  ON ledger_entries (subject, occurred_at DESC);

CREATE INDEX IF NOT EXISTS ledger_entries_subject_category_idx
  ON ledger_entries (subject, category, occurred_at DESC);

CREATE TABLE IF NOT EXISTS ledger_budgets (
  subject text NOT NULL,
  period text NOT NULL,
  category text NOT NULL DEFAULT '',
  amount_cents integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (subject, period, category)
);

CREATE TABLE IF NOT EXISTS ledger_subscriptions (
  subscription_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  name text NOT NULL,
  amount_cents integer NOT NULL,
  cycle text NOT NULL,
  next_charge_at timestamptz,
  status text NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS ledger_subscriptions_subject_status_idx
  ON ledger_subscriptions (subject, status, next_charge_at);
