ALTER TABLE contacts ADD COLUMN opted_out_at TIMESTAMPTZ;
ALTER TABLE contacts ADD CONSTRAINT contacts_campaign_consent_check
  CHECK (opted_out_at IS NULL OR NOT marketing_opt_in);

ALTER TABLE messages ADD CONSTRAINT messages_id_organization_key UNIQUE (id, organization_id);

CREATE TABLE campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  channel_account_id UUID NOT NULL,
  body TEXT NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 1000),
  tag_ids UUID[] NOT NULL DEFAULT '{}' CHECK (cardinality(tag_ids) <= 50),
  stage_id UUID,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','running','paused','completed','cancelled')),
  scheduled_at TIMESTAMPTZ,
  rate_per_minute INTEGER NOT NULL DEFAULT 6 CHECK (rate_per_minute BETWEEN 1 AND 15),
  daily_limit INTEGER NOT NULL DEFAULT 200 CHECK (daily_limit BETWEEN 1 AND 500),
  send_window_start TIME NOT NULL DEFAULT '09:00',
  send_window_end TIME NOT NULL DEFAULT '21:00',
  pause_reason TEXT CHECK (pause_reason IN ('manual','channel_disconnected','daily_limit','consecutive_failures')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  created_by UUID NOT NULL,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (send_window_start < send_window_end),
  UNIQUE (id, organization_id),
  FOREIGN KEY (channel_account_id, organization_id) REFERENCES channel_accounts(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (stage_id, organization_id) REFERENCES pipeline_stages(id, organization_id) ON DELETE SET NULL (stage_id),
  FOREIGN KEY (created_by, organization_id) REFERENCES users(id, organization_id) ON DELETE RESTRICT
);
CREATE INDEX campaigns_organization_idx ON campaigns(organization_id, created_at DESC, id);
CREATE INDEX campaigns_worker_idx ON campaigns(status, scheduled_at, created_at) WHERE status IN ('scheduled','running');
CREATE INDEX campaigns_channel_idx ON campaigns(channel_account_id, organization_id);
CREATE TRIGGER campaigns_set_updated_at BEFORE UPDATE ON campaigns FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Un arreglo no admite FK por elemento. Validar cada etiqueta con su organización.
CREATE FUNCTION check_campaign_tags_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM unnest(NEW.tag_ids) AS selected(id) WHERE NOT EXISTS (
    SELECT 1 FROM tags t WHERE t.id=selected.id AND t.organization_id=NEW.organization_id
  )) THEN
    RAISE foreign_key_violation USING MESSAGE = 'Campaign tag does not belong to its organization';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER campaigns_check_tag_scope BEFORE INSERT OR UPDATE OF tag_ids, organization_id ON campaigns
FOR EACH ROW EXECUTE FUNCTION check_campaign_tags_scope();

CREATE TABLE campaign_recipients (
  campaign_id UUID NOT NULL,
  organization_id UUID NOT NULL,
  contact_id UUID,
  phone TEXT NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','skipped','unknown')),
  message_id UUID,
  error_code TEXT,
  attempted_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  PRIMARY KEY (campaign_id, phone),
  UNIQUE (campaign_id, contact_id),
  FOREIGN KEY (campaign_id, organization_id) REFERENCES campaigns(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (contact_id, organization_id) REFERENCES contacts(id, organization_id) ON DELETE SET NULL (contact_id),
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE SET NULL (message_id)
);
CREATE INDEX campaign_recipients_work_idx ON campaign_recipients(campaign_id, status, phone);
CREATE INDEX campaign_recipients_attempt_idx ON campaign_recipients(campaign_id, attempted_at DESC) WHERE attempted_at IS NOT NULL;
CREATE INDEX campaign_recipients_consent_idx ON campaign_recipients(organization_id, contact_id) WHERE status='pending';

-- Confirmaciones transaccionales de baja, independientes de los mensajes promocionales.
CREATE TABLE campaign_opt_out_replies (
  contact_id UUID NOT NULL,
  organization_id UUID NOT NULL,
  phone TEXT CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  channel_account_id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','unknown')),
  message_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, organization_id),
  FOREIGN KEY (contact_id, organization_id) REFERENCES contacts(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id, channel_account_id, organization_id)
    REFERENCES conversations(id, channel_account_id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE SET NULL (message_id)
);
CREATE INDEX campaign_opt_out_replies_work_idx ON campaign_opt_out_replies(status, created_at) WHERE status IN ('pending','sending');
CREATE UNIQUE INDEX campaign_opt_out_phone_idx ON campaign_opt_out_replies(organization_id, phone) WHERE phone IS NOT NULL;
