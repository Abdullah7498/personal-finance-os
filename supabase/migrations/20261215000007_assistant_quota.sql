-- Shared assistant usage is capped before calling the model.
CREATE TABLE pfos.assistant_daily_usage (
  day date NOT NULL,
  user_id uuid NOT NULL,
  requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0),
  PRIMARY KEY (day, user_id)
);
CREATE TABLE pfos.assistant_daily_total (
  day date PRIMARY KEY,
  requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0)
);
ALTER TABLE pfos.assistant_daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.assistant_daily_total ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pfos.assistant_daily_usage, pfos.assistant_daily_total FROM PUBLIC, anon, authenticated;

CREATE FUNCTION api.consume_assistant_quota_v1(p_user_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_day date := (now() AT TIME ZONE 'UTC')::date;
  v_total integer;
BEGIN
  IF p_user_id IS NULL THEN RETURN false; END IF;
  INSERT INTO pfos.assistant_daily_total(day, requests) VALUES (v_day, 0)
    ON CONFLICT (day) DO NOTHING;
  SELECT requests INTO v_total FROM pfos.assistant_daily_total WHERE day = v_day FOR UPDATE;
  IF v_total >= 500 THEN RETURN false; END IF;
  INSERT INTO pfos.assistant_daily_usage(day, user_id, requests) VALUES (v_day, p_user_id, 1)
    ON CONFLICT (day, user_id) DO UPDATE SET requests = pfos.assistant_daily_usage.requests + 1
    WHERE pfos.assistant_daily_usage.requests < 20;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE pfos.assistant_daily_total SET requests = requests + 1 WHERE day = v_day;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION api.consume_assistant_quota_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.consume_assistant_quota_v1(uuid) TO service_role;
