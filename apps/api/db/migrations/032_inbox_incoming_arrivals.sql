CREATE INDEX messages_incoming_arrivals_idx ON messages (organization_id, created_at DESC, id DESC)
  WHERE direction='incoming';
