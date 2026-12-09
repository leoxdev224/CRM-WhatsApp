ALTER TABLE channel_diffusions
  ADD COLUMN name text NOT NULL DEFAULT 'Difusión' CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  ADD COLUMN min_seconds integer NOT NULL DEFAULT 30 CHECK (min_seconds BETWEEN 10 AND 86400),
  ADD COLUMN max_seconds integer NOT NULL DEFAULT 180 CHECK (max_seconds BETWEEN 10 AND 86400),
  ADD COLUMN start_minute integer NOT NULL DEFAULT 0 CHECK (start_minute BETWEEN 0 AND 1439),
  ADD COLUMN end_minute integer NOT NULL DEFAULT 1440 CHECK (end_minute BETWEEN 1 AND 1440),
  ADD COLUMN active_days smallint[] NOT NULL DEFAULT '{1,2,3,4,5,6,7}'
    CHECK (cardinality(active_days) BETWEEN 1 AND 7 AND active_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  ADD COLUMN rotation text NOT NULL DEFAULT 'sequential' CHECK (rotation IN ('sequential','random')),
  ADD COLUMN message_cursor bigint NOT NULL DEFAULT 0 CHECK (message_cursor >= 0),
  ADD CONSTRAINT diffusion_seconds_order CHECK (min_seconds <= max_seconds),
  ADD CONSTRAINT diffusion_hours_order CHECK (start_minute < end_minute),
  ALTER COLUMN message DROP NOT NULL,
  ALTER COLUMN interval_minutes SET DEFAULT 1;

UPDATE channel_diffusions SET min_seconds=interval_minutes*60,max_seconds=interval_minutes*60;

CREATE TABLE channel_diffusion_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('text','image','video','document','audio')),
  content text NOT NULL DEFAULT '' CHECK (length(content) <= 4096),
  mime_type text,
  file_name text,
  file_data bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (kind='text' AND length(btrim(content)) > 0 AND mime_type IS NULL AND file_name IS NULL AND file_data IS NULL)
    OR (kind<>'text' AND mime_type IS NOT NULL AND file_name IS NOT NULL AND file_data IS NOT NULL
      AND octet_length(file_data) BETWEEN 1 AND 8388608)
  )
);

CREATE INDEX channel_diffusion_messages_order ON channel_diffusion_messages(organization_id,created_at,id);

INSERT INTO channel_diffusion_messages (organization_id,kind,content)
SELECT organization_id,'text',message FROM channel_diffusions WHERE message IS NOT NULL;

CREATE FUNCTION next_channel_diffusion_slot(
  candidate timestamptz, start_minute integer, end_minute integer, days smallint[]
) RETURNS timestamptz LANGUAGE sql STABLE SET search_path = pg_catalog
RETURN (
  WITH local_candidate AS (
    SELECT candidate AT TIME ZONE 'America/Argentina/Buenos_Aires' AS local_time
  ), windows AS (
    SELECT local_time,
      date_trunc('day',local_time)+make_interval(days=>n,mins=>start_minute) AS starts_at,
      date_trunc('day',local_time)+make_interval(days=>n,mins=>end_minute) AS ends_at
    FROM local_candidate CROSS JOIN generate_series(0,7) n
  )
  SELECT min(GREATEST(local_time,starts_at)) AT TIME ZONE 'America/Argentina/Buenos_Aires'
  FROM windows
  WHERE ends_at>local_time AND extract(isodow FROM starts_at)::smallint=ANY(days)
);

REVOKE ALL ON FUNCTION next_channel_diffusion_slot(timestamptz,integer,integer,smallint[]) FROM PUBLIC;
