BEGIN;
CREATE TABLE IF NOT EXISTS integration_prints (
  id uuid PRIMARY KEY,
  machine_id uuid NOT NULL,
  requested_mm bigint NOT NULL CHECK (requested_mm > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE TABLE IF NOT EXISTS integration_events (
  print_id uuid NOT NULL REFERENCES integration_prints(id),
  event_id varchar(100) NOT NULL,
  mm integer NOT NULL CHECK (mm BETWEEN 1 AND 1000),
  confirmed_at timestamptz,
  PRIMARY KEY (print_id, event_id)
);
CREATE TABLE IF NOT EXISTS integration_calls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  request_id text NOT NULL,
  direction text NOT NULL,
  operation text NOT NULL,
  machine_id uuid,
  print_id uuid,
  status integer NOT NULL,
  duration_ms integer NOT NULL
);
CREATE INDEX IF NOT EXISTS integration_calls_machine_idx ON integration_calls(machine_id, id DESC);
ALTER TABLE integration_calls ADD COLUMN IF NOT EXISTS result_code text;
ALTER TABLE integration_calls ADD COLUMN IF NOT EXISTS request_json jsonb;
ALTER TABLE integration_calls ADD COLUMN IF NOT EXISTS response_json jsonb;
CREATE INDEX IF NOT EXISTS integration_calls_direction_idx ON integration_calls(direction, id DESC);
COMMIT;
