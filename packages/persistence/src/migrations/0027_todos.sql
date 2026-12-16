-- Phase 20 P0：个人待办。纯本地状态，没有外部副作用。
-- 由管家工具 todo_create / todo_update / todo_complete / todo_delete 写入，
-- todo_list 读取；`list_name` 为空表示「默认清单」。
CREATE TABLE IF NOT EXISTS todos (
  todo_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  list_name text NOT NULL DEFAULT '',
  title text NOT NULL,
  notes text NOT NULL DEFAULT '',
  status text NOT NULL,
  priority text NOT NULL DEFAULT 'normal',
  due_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS todos_subject_status_idx
  ON todos (subject, status, due_at);

CREATE INDEX IF NOT EXISTS todos_subject_list_idx
  ON todos (subject, list_name, updated_at DESC);
