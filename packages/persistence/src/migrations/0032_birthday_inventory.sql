-- Phase 20：本地生日档案与冰箱/库存过期记录。纯本地状态，没有外部副作用。
CREATE TABLE IF NOT EXISTS birthdays (
  birthday_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  name text NOT NULL,
  month integer NOT NULL,
  day integer NOT NULL,
  birth_year integer,
  advance_days integer NOT NULL DEFAULT 3,
  notes text NOT NULL DEFAULT '',
  reminder_id uuid,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS birthdays_subject_birthday_idx
  ON birthdays (subject, month, day);

CREATE TABLE IF NOT EXISTS inventory_items (
  item_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  name text NOT NULL,
  quantity integer NOT NULL DEFAULT 1,
  unit text NOT NULL DEFAULT '份',
  category text NOT NULL DEFAULT '',
  expires_at timestamptz,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS inventory_items_subject_expires_idx
  ON inventory_items (subject, expires_at);
