-- Phase 14 附件一期：文件元数据 + 解析文本；图片只存元数据，不做 OCR。
CREATE TABLE IF NOT EXISTS attachments (
  attachment_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  filename text NOT NULL,
  mime_type text NOT NULL,
  byte_size integer NOT NULL,
  kind text NOT NULL,
  storage_path text NOT NULL,
  extracted_text text NOT NULL DEFAULT '',
  parse_status text NOT NULL,
  parse_error text,
  provenance jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS attachments_subject_created_idx
  ON attachments (subject, created_at DESC);
