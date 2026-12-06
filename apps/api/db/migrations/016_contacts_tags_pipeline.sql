-- Contactos: etiquetas, embudo de ventas y datos de gestión. Todo pertenece a una empresa.

ALTER TABLE contacts
  ADD COLUMN email TEXT CHECK (email IS NULL OR (length(email) <= 254 AND email = lower(email))),
  ADD COLUMN notes TEXT CHECK (notes IS NULL OR length(notes) <= 4000),
  ADD COLUMN source TEXT NOT NULL DEFAULT 'whatsapp' CHECK (source IN ('whatsapp', 'manual', 'import')),
  -- Consentimiento para recibir campañas. Se exige antes de incluir un contacto en una difusión.
  ADD COLUMN marketing_opt_in BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN opt_in_at TIMESTAMPTZ,
  ADD COLUMN stage_id UUID,
  ADD COLUMN stage_changed_at TIMESTAMPTZ;

CREATE TABLE tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  color TEXT NOT NULL DEFAULT '#22c55e' CHECK (color ~ '^#[0-9a-f]{6}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);
CREATE UNIQUE INDEX tags_organization_name_unique ON tags (organization_id, lower(name));

CREATE TABLE contact_tags (
  organization_id UUID NOT NULL,
  contact_id UUID NOT NULL,
  tag_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, tag_id),
  FOREIGN KEY (contact_id, organization_id) REFERENCES contacts (id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id, organization_id) REFERENCES tags (id, organization_id) ON DELETE CASCADE
);
CREATE INDEX contact_tags_tag_idx ON contact_tags (tag_id);

CREATE TABLE pipeline_stages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  color TEXT NOT NULL DEFAULT '#64748b' CHECK (color ~ '^#[0-9a-f]{6}$'),
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);
CREATE INDEX pipeline_stages_organization_idx ON pipeline_stages (organization_id, position, id);

CREATE FUNCTION seed_default_pipeline_stages(target_organization UUID) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO pipeline_stages (organization_id, name, color, position)
  SELECT target_organization, stage.name, stage.color, stage.position
  FROM (VALUES
    ('Nuevo', '#64748b', 0), ('Contactado', '#3b82f6', 1), ('Interesado', '#f59e0b', 2),
    ('Cliente', '#22c55e', 3), ('Perdido', '#ef4444', 4)
  ) AS stage(name, color, position);
$$;

SELECT seed_default_pipeline_stages(id) FROM organizations;

CREATE FUNCTION initialize_organization_pipeline() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM seed_default_pipeline_stages(NEW.id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER organizations_initialize_pipeline AFTER INSERT ON organizations
FOR EACH ROW EXECUTE FUNCTION initialize_organization_pipeline();

ALTER TABLE contacts ADD CONSTRAINT contacts_stage_organization_fkey
  FOREIGN KEY (stage_id, organization_id) REFERENCES pipeline_stages (id, organization_id) ON DELETE SET NULL (stage_id);
CREATE INDEX contacts_organization_stage_idx ON contacts (organization_id, stage_id);
CREATE INDEX contacts_organization_created_idx ON contacts (organization_id, created_at DESC, id DESC);

-- Completa el número de los contactos creados desde chats 549...@s.whatsapp.net,
-- sin pisar un número que ya tenga otro contacto de la misma empresa.
UPDATE contacts c SET phone_number = x.phone
FROM (
  SELECT DISTINCT ON (ci.organization_id, '+' || split_part(ci.external_id, '@', 1))
    ci.contact_id, '+' || split_part(ci.external_id, '@', 1) AS phone
  FROM contact_identities ci
  WHERE ci.external_id ~ '^[1-9][0-9]{6,14}@s\.whatsapp\.net$'
  ORDER BY ci.organization_id, '+' || split_part(ci.external_id, '@', 1), ci.created_at, ci.id
) x
WHERE c.id = x.contact_id AND c.phone_number IS NULL
  AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.organization_id = c.organization_id AND o.phone_number = x.phone);
