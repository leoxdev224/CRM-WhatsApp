ALTER TABLE conversations
  ADD COLUMN lead_stage TEXT NOT NULL DEFAULT 'incoming'
    CHECK (lead_stage IN ('incoming', 'converted', 'lost'));

ALTER TABLE conversation_activity
  DROP CONSTRAINT conversation_activity_field_check,
  ADD CONSTRAINT conversation_activity_field_check
    CHECK (field IN ('status', 'assigned_user_id', 'lead_stage'));
