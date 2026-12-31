-- PostgreSQL baseline of the Fleetward schema, for NEW installs (one file in place of 0001..0015).
--
-- Generated from the former 15-file chain: pg_dump --schema-only of a fully provisioned database with the chain applied,
-- the names renamed by the declared map (scripts/pg-catalog-compare/rename-map.json), then hand-cleaned:
--   - the extensions (vector, unaccent) removed: provisioning step 3 creates them, the baseline does not;
--   - pg_dump noise removed (\restrict lines, SET statements, the search_path reset);
--   - the grants and default privileges of the backup role removed: provisioning gives them, not the baseline;
--   - DEFAULT 'marveen' removed from memories.agent_id and idea_box.source (the writer names the agent explicitly);
--   - two private egress rows of the former seed are not carried over (declared as removed in the map).
-- The seed block is the chain's own INSERTs (they are the only seed), text renamed through the same map.
-- Existing installs do not run this file: they keep the old chain (see the cutover notes in docs/pg-provisioning.md).

--
--




--
-- Name: app; Type: SCHEMA; Schema: -; Owner: fleet_owner
--

CREATE SCHEMA app;


ALTER SCHEMA app OWNER TO fleet_owner;

--
--



--
--



--
--



--
--



--
-- Name: agent(); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.agent() RETURNS text
    LANGUAGE sql STABLE
    AS $$ SELECT NULLIF(current_setting('app.agent_id', true), '') $$;


ALTER FUNCTION app.agent() OWNER TO fleet_owner;

--
-- Name: auth_login_user(text); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.auth_login_user(p_username text) RETURNS TABLE(id bigint, username text, password_hash text, disabled smallint)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_prev text;
BEGIN
  v_prev := coalesce(current_setting('app.role', true), '');
  PERFORM set_config('app.role', 'system', true);
  RETURN QUERY SELECT u.id, u.username, u.password_hash, u.disabled
                 FROM public.dashboard_users u
                WHERE translate(u.username, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
                    = translate(p_username, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
                ORDER BY u.id
                LIMIT 1;
  PERFORM set_config('app.role', v_prev, true);
  RETURN;
END
$$;


ALTER FUNCTION app.auth_login_user(p_username text) OWNER TO fleet_owner;

--
-- Name: auth_session_create(text, bigint, text, bigint, text, text); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.auth_session_create(p_id_hash text, p_user_id bigint, p_username text, p_now bigint, p_user_agent text, p_remote_note text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_prev text;
  v_rows bigint;
BEGIN
  v_prev := coalesce(current_setting('app.role', true), '');
  PERFORM set_config('app.role', 'system', true);
  -- The session is minted only for an enabled user that exists under exactly this id AND this name: the gate reads the role
  -- from the session's username, so a caller must not be able to name an admin it is not. One static statement.
  INSERT INTO public.auth_sessions (id_hash, user_id, username, created_at, last_seen_at, user_agent, remote_note)
  SELECT p_id_hash, u.id, u.username, p_now, p_now, p_user_agent, p_remote_note
    FROM public.dashboard_users u
   WHERE u.id = p_user_id AND u.username = p_username AND u.disabled = 0;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  PERFORM set_config('app.role', v_prev, true);
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'no enabled user matches this id and name' USING ERRCODE = '28000';
  END IF;
END
$$;


ALTER FUNCTION app.auth_session_create(p_id_hash text, p_user_id bigint, p_username text, p_now bigint, p_user_agent text, p_remote_note text) OWNER TO fleet_owner;

--
-- Name: auth_session_revoke(text); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.auth_session_revoke(p_id_hash text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_prev text;
BEGIN
  v_prev := coalesce(current_setting('app.role', true), '');
  PERFORM set_config('app.role', 'system', true);
  DELETE FROM public.auth_sessions WHERE id_hash = p_id_hash;
  PERFORM set_config('app.role', v_prev, true);
END
$$;


ALTER FUNCTION app.auth_session_revoke(p_id_hash text) OWNER TO fleet_owner;

--
-- Name: auth_user_counts(); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.auth_user_counts() RETURNS TABLE(enabled bigint, total bigint)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_prev text;
BEGIN
  v_prev := coalesce(current_setting('app.role', true), '');
  PERFORM set_config('app.role', 'system', true);
  RETURN QUERY SELECT count(*) FILTER (WHERE u.disabled = 0), count(*) FROM public.dashboard_users u;
  PERFORM set_config('app.role', v_prev, true);
  RETURN;
END
$$;


ALTER FUNCTION app.auth_user_counts() OWNER TO fleet_owner;

--
-- Name: job(); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.job() RETURNS text
    LANGUAGE sql STABLE
    AS $$ SELECT NULLIF(current_setting('app.job', true), '') $$;


ALTER FUNCTION app.job() OWNER TO fleet_owner;

--
-- Name: role(); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.role() RETURNS text
    LANGUAGE sql STABLE
    AS $$ SELECT NULLIF(current_setting('app.role', true), '') $$;


ALTER FUNCTION app.role() OWNER TO fleet_owner;

--
-- Name: privileged(); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.privileged() RETURNS boolean
    LANGUAGE sql STABLE
    AS $$ SELECT app.role() IN ('system', 'admin') $$;


ALTER FUNCTION app.privileged() OWNER TO fleet_owner;

--
-- Name: tenant(); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.tenant() RETURNS text
    LANGUAGE sql STABLE
    AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '') $$;


ALTER FUNCTION app.tenant() OWNER TO fleet_owner;

--
-- Name: user_id(); Type: FUNCTION; Schema: app; Owner: fleet_owner
--

CREATE FUNCTION app.user_id() RETURNS bigint
    LANGUAGE sql STABLE
    AS $_$ SELECT CASE WHEN NULLIF(current_setting('app.user_id', true), '') ~ '^[0-9]{1,18}$'
                    THEN NULLIF(current_setting('app.user_id', true), '')::bigint END $_$;


ALTER FUNCTION app.user_id() OWNER TO fleet_owner;

--
-- Name: approvals_decision_guard(); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.approvals_decision_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF COALESCE((SELECT app.privileged()), false) THEN
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['consumed_at', 'consumed_by', 'consumed_ref', 'used_at', 'used_ref'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['consumed_at', 'consumed_by', 'consumed_ref', 'used_at', 'used_ref']) THEN
    RAISE EXCEPTION 'approvals: only a privileged context changes more than the consume columns'
      USING ERRCODE = '42501';
  END IF;
  -- A consume column is set once: NULL to a value, on an approved row. A value already there is never changed or cleared
  -- (clearing consumed_at or used_at would use a single-use approval a second time).
  IF (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
     OR (OLD.consumed_by IS NOT NULL AND NEW.consumed_by IS DISTINCT FROM OLD.consumed_by)
     OR (OLD.consumed_ref IS NOT NULL AND NEW.consumed_ref IS DISTINCT FROM OLD.consumed_ref)
     OR (OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at)
     OR (OLD.used_ref IS NOT NULL AND NEW.used_ref IS DISTINCT FROM OLD.used_ref) THEN
    RAISE EXCEPTION 'approvals: a consume column that is set cannot be changed or cleared'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.status <> 'approved'
     AND (NEW.consumed_at IS DISTINCT FROM OLD.consumed_at OR NEW.consumed_by IS DISTINCT FROM OLD.consumed_by
          OR NEW.consumed_ref IS DISTINCT FROM OLD.consumed_ref OR NEW.used_at IS DISTINCT FROM OLD.used_at
          OR NEW.used_ref IS DISTINCT FROM OLD.used_ref) THEN
    RAISE EXCEPTION 'approvals: a consume column is written on an approved row only'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION public.approvals_decision_guard() OWNER TO fleet_owner;

--
-- Name: fts_bytes_text(bytea); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.fts_bytes_text(b bytea) RETURNS text
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
BEGIN
  IF b IS NULL THEN
    RETURN '';
  END IF;
  RETURN convert_from(b, 'UTF8');
EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN
  -- only the invalid-byte-sequence errors (SQLSTATE 22021, 22P05) are the body's case; anything else (out of memory,
  -- cancelled statement) must still fail the statement
  RETURN '';
END
$$;


ALTER FUNCTION public.fts_bytes_text(b bytea) OWNER TO fleet_owner;

--
-- Name: fts_norm(text); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.fts_norm(t text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT regexp_replace(left(coalesce(t, ''), 300000), '[^[:alnum:]]+', ' ', 'g') $$;


ALTER FUNCTION public.fts_norm(t text) OWNER TO fleet_owner;

--
-- Name: fleet_agent_messages_delivered_needs_ts(); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.fleet_agent_messages_delivered_needs_ts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.status = 'delivered' AND NEW.delivered_at IS NULL THEN
    NEW.delivered_at := floor(extract(epoch from now()))::bigint;
    NEW.result := COALESCE(NEW.result, 'closed-without-delivery');
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION public.fleet_agent_messages_delivered_needs_ts() OWNER TO fleet_owner;

--
-- Name: fleet_artifacts_updated_at(); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.fleet_artifacts_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at := floor(extract(epoch from now()))::bigint;
  RETURN NEW;
END
$$;


ALTER FUNCTION public.fleet_artifacts_updated_at() OWNER TO fleet_owner;

--
-- Name: fleet_homoglyph_kanban_cards_ai(); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.fleet_homoglyph_kanban_cards_ai() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.title ~ '[абеијклмнопрстух]' THEN
    INSERT INTO homoglyph_findings (src_table, src_id, sample, found_at)
    VALUES ('kanban_cards', NEW.id, substr(NEW.title, 1, 120), floor(extract(epoch from now()))::bigint);
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION public.fleet_homoglyph_kanban_cards_ai() OWNER TO fleet_owner;

--
-- Name: fleet_homoglyph_kanban_comments_ai(); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.fleet_homoglyph_kanban_comments_ai() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.content ~ '[абеијклмнопрстух]' THEN
    INSERT INTO homoglyph_findings (src_table, src_id, sample, found_at)
    VALUES ('kanban_comments', NEW.id, substr(NEW.content, 1, 120), floor(extract(epoch from now()))::bigint);
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION public.fleet_homoglyph_kanban_comments_ai() OWNER TO fleet_owner;

--
-- Name: fleet_kanban_cards_status_bumps_updated_at(); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.fleet_kanban_cards_status_bumps_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.status <> OLD.status AND NEW.updated_at = OLD.updated_at THEN
    NEW.updated_at := floor(extract(epoch from now()))::bigint;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION public.fleet_kanban_cards_status_bumps_updated_at() OWNER TO fleet_owner;

--
-- Name: unixepoch(); Type: FUNCTION; Schema: public; Owner: fleet_owner
--

CREATE FUNCTION public.unixepoch() RETURNS bigint
    LANGUAGE sql STABLE
    AS $$
  SELECT floor(extract(epoch from now()))::bigint
$$;


ALTER FUNCTION public.unixepoch() OWNER TO fleet_owner;

--
-- Name: fleet_fts; Type: TEXT SEARCH CONFIGURATION; Schema: public; Owner: fleet_owner
--

CREATE TEXT SEARCH CONFIGURATION public.fleet_fts (
    PARSER = pg_catalog."default" );

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR asciiword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR word WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR numword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR email WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR url WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR host WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR sfloat WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR version WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR hword_numpart WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR hword_part WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR hword_asciipart WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR numhword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR asciihword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR hword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR url_path WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR file WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR "float" WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR "int" WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.fleet_fts
    ADD MAPPING FOR uint WITH simple;


ALTER TEXT SEARCH CONFIGURATION public.fleet_fts OWNER TO fleet_owner;



--
-- Name: agent_active_plans; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_active_plans (
    agent_id text NOT NULL,
    plan_id text NOT NULL,
    activated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    last_heartbeat bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    source text NOT NULL,
    CONSTRAINT agent_active_plans_source_check CHECK ((source = ANY (ARRAY['manual'::text, 'rotation'::text, 'handoff-recovery'::text])))
);

ALTER TABLE ONLY public.agent_active_plans FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_active_plans OWNER TO fleet_owner;

--
-- Name: agent_audit_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_audit_log (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    entity text NOT NULL,
    action text NOT NULL,
    entity_id text,
    detail text,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    tenant_id text,
    trace_id text,
    span_id text
);

ALTER TABLE ONLY public.agent_audit_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_audit_log OWNER TO fleet_owner;

--
-- Name: agent_audit_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_audit_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.agent_audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: agent_blackboard_tier; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_blackboard_tier (
    agent_id text NOT NULL,
    tier text DEFAULT 'default'::text NOT NULL,
    CONSTRAINT agent_blackboard_tier_tier_check CHECK ((tier = ANY (ARRAY['orchestrator'::text, 'interactive'::text, 'short-running'::text, 'default'::text])))
);

ALTER TABLE ONLY public.agent_blackboard_tier FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_blackboard_tier OWNER TO fleet_owner;

--
-- Name: agent_inflight_turns; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_inflight_turns (
    agent_id text NOT NULL,
    turn_id text NOT NULL,
    source text NOT NULL,
    msg_id text,
    preview text,
    prompt_hash text NOT NULL,
    started_at bigint NOT NULL,
    consumed_at bigint,
    tenant_id text
);

ALTER TABLE ONLY public.agent_inflight_turns FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_inflight_turns OWNER TO fleet_owner;

--
-- Name: agent_messages; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_messages (
    id bigint NOT NULL,
    from_agent text NOT NULL,
    to_agent text NOT NULL,
    content text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    result text,
    created_at bigint NOT NULL,
    delivered_at bigint,
    completed_at bigint,
    origin_note text,
    trace_id text,
    span_id text,
    parent_span_id text,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    refused_reason text,
    no_session_at bigint,
    envelope text,
    CONSTRAINT agent_messages_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'done'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.agent_messages FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_messages OWNER TO fleet_owner;

--
-- Name: agent_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_messages ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.agent_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: agent_settings; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_settings (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    setting_key text NOT NULL,
    setting_value text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    CONSTRAINT agent_settings_setting_key_check CHECK ((setting_key = ANY (ARRAY['context_guard'::text, 'auto_restart'::text, 'context_restart_gate'::text])))
);

ALTER TABLE ONLY public.agent_settings FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_settings OWNER TO fleet_owner;

--
-- Name: agent_settings_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_settings ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.agent_settings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: agent_state; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_state (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    state_key text NOT NULL,
    state_value text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL
);

ALTER TABLE ONLY public.agent_state FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_state OWNER TO fleet_owner;

--
-- Name: agent_state_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_state ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.agent_state_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: agent_tenant_context; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.agent_tenant_context (
    agent_id text NOT NULL,
    tenant_id text NOT NULL,
    status text NOT NULL,
    source text DEFAULT ''::text NOT NULL,
    session_id text DEFAULT ''::text NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    CONSTRAINT agent_tenant_context_status_check CHECK ((status = ANY (ARRAY['bound'::text, 'default'::text, 'unknown'::text, 'conflict'::text])))
);

ALTER TABLE ONLY public.agent_tenant_context FORCE ROW LEVEL SECURITY;


ALTER TABLE public.agent_tenant_context OWNER TO fleet_owner;

--
-- Name: api_tokens; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.api_tokens (
    id bigint NOT NULL,
    token_hash text NOT NULL,
    name text NOT NULL,
    role text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    created_at bigint NOT NULL,
    expires_at bigint,
    revoked_at bigint,
    last_used_at bigint,
    rotated_from bigint,
    agent_id text,
    CONSTRAINT api_tokens_check CHECK (((role <> 'fleet_agent'::text) OR ((agent_id IS NOT NULL) AND (agent_id <> ''::text)))),
    CONSTRAINT api_tokens_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'agent'::text, 'read_only'::text, 'viewer'::text, 'fleet_agent'::text])))
);

ALTER TABLE ONLY public.api_tokens FORCE ROW LEVEL SECURITY;


ALTER TABLE public.api_tokens OWNER TO fleet_owner;

--
-- Name: api_tokens_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.api_tokens ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.api_tokens_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: approval_events; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.approval_events (
    id bigint NOT NULL,
    approval_id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    event text NOT NULL,
    reason text,
    actor text,
    ref text,
    created_at bigint NOT NULL,
    trace_id text,
    span_id text
);

ALTER TABLE ONLY public.approval_events FORCE ROW LEVEL SECURITY;


ALTER TABLE public.approval_events OWNER TO fleet_owner;

--
-- Name: approval_events_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.approval_events ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.approval_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: approvals; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.approvals (
    id text NOT NULL,
    agent_id text NOT NULL,
    category text NOT NULL,
    action_description text NOT NULL,
    action_payload text,
    status text DEFAULT 'pending'::text NOT NULL,
    timeout_at bigint,
    telegram_message_id bigint,
    requested_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    resolved_at bigint,
    resolved_by text,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    human_only smallint DEFAULT 0 NOT NULL,
    resolved_via text,
    content_hash text,
    consumed_at bigint,
    consumed_by text,
    consumed_ref text,
    used_at bigint,
    used_ref text,
    CONSTRAINT approvals_human_only_check CHECK ((human_only = ANY (ARRAY[0, 1]))),
    CONSTRAINT approvals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'timeout'::text])))
);

ALTER TABLE ONLY public.approvals FORCE ROW LEVEL SECURITY;


ALTER TABLE public.approvals OWNER TO fleet_owner;

--
-- Name: artifact_embeddings; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.artifact_embeddings (
    artifact_id text NOT NULL,
    embedding public.vector(768) NOT NULL
);

ALTER TABLE ONLY public.artifact_embeddings FORCE ROW LEVEL SECURITY;


ALTER TABLE public.artifact_embeddings OWNER TO fleet_owner;

--
-- Name: artifacts; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.artifacts (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    agent_id text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL,
    mime text DEFAULT 'application/octet-stream'::text NOT NULL,
    content bytea NOT NULL,
    meta text DEFAULT '{}'::text NOT NULL,
    source text,
    cloud_url text,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    fts tsvector GENERATED ALWAYS AS (((((setweight(to_tsvector('public.fleet_fts'::regconfig, public.fts_norm(title)), 'A'::"char") || '''~'':1'::tsvector) || setweight(to_tsvector('public.fleet_fts'::regconfig, public.fts_norm(meta)), 'B'::"char")) || '''~'':1'::tsvector) || setweight(to_tsvector('public.fleet_fts'::regconfig, public.fts_norm(
CASE
    WHEN (kind = ANY (ARRAY['html'::text, 'markdown'::text, 'json'::text, 'text'::text])) THEN public.fts_bytes_text(content)
    ELSE ''::text
END)), 'C'::"char"))) STORED,
    CONSTRAINT artifacts_kind_check CHECK ((kind = ANY (ARRAY['html'::text, 'markdown'::text, 'json'::text, 'text'::text, 'binary'::text])))
);

ALTER TABLE ONLY public.artifacts FORCE ROW LEVEL SECURITY;


ALTER TABLE public.artifacts OWNER TO fleet_owner;

--
-- Name: auth_sessions; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.auth_sessions (
    id_hash text NOT NULL,
    user_id bigint NOT NULL,
    username text NOT NULL,
    created_at bigint NOT NULL,
    last_seen_at bigint NOT NULL,
    user_agent text,
    remote_note text
);

ALTER TABLE ONLY public.auth_sessions FORCE ROW LEVEL SECURITY;


ALTER TABLE public.auth_sessions OWNER TO fleet_owner;

--
-- Name: autonomy_categories; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.autonomy_categories (
    key text NOT NULL,
    label text NOT NULL,
    level bigint DEFAULT 1 NOT NULL,
    locked smallint DEFAULT 0 NOT NULL,
    max_level bigint DEFAULT 3 NOT NULL,
    timeout_minutes bigint,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_by text DEFAULT 'system'::text NOT NULL,
    human_only smallint DEFAULT 0 NOT NULL,
    CONSTRAINT autonomy_categories_human_only_check CHECK ((human_only = ANY (ARRAY[0, 1]))),
    CONSTRAINT autonomy_categories_level_check CHECK (((level >= 1) AND (level <= 3))),
    CONSTRAINT autonomy_categories_locked_check CHECK ((locked = ANY (ARRAY[0, 1]))),
    CONSTRAINT autonomy_categories_max_level_check CHECK (((max_level >= 1) AND (max_level <= 3)))
);

ALTER TABLE ONLY public.autonomy_categories FORCE ROW LEVEL SECURITY;


ALTER TABLE public.autonomy_categories OWNER TO fleet_owner;

--
-- Name: background_tasks; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.background_tasks (
    id text NOT NULL,
    agent_id text NOT NULL,
    prompt text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    tmux_session text,
    started_at bigint NOT NULL,
    finished_at bigint,
    output text,
    tenant_id text,
    CONSTRAINT background_tasks_status_check CHECK ((status = ANY (ARRAY['running'::text, 'done'::text, 'failed'::text, 'timeout'::text])))
);

ALTER TABLE ONLY public.background_tasks FORCE ROW LEVEL SECURITY;


ALTER TABLE public.background_tasks OWNER TO fleet_owner;

--
-- Name: channel_allowed_chats; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.channel_allowed_chats (
    agent_id text NOT NULL,
    provider text NOT NULL,
    chat_id text NOT NULL,
    "position" bigint DEFAULT 0 NOT NULL,
    adopted_by text NOT NULL,
    adopted_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.channel_allowed_chats FORCE ROW LEVEL SECURITY;


ALTER TABLE public.channel_allowed_chats OWNER TO fleet_owner;

--
-- Name: channel_credential_baseline; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.channel_credential_baseline (
    agent_id text NOT NULL,
    provider text NOT NULL,
    token_sha256 text NOT NULL,
    allow_sha256 text NOT NULL,
    adopted_by text NOT NULL,
    adopted_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    last_checked_at bigint,
    drift_state text DEFAULT 'ok'::text NOT NULL,
    drift_since bigint,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.channel_credential_baseline FORCE ROW LEVEL SECURITY;


ALTER TABLE public.channel_credential_baseline OWNER TO fleet_owner;

--
-- Name: claude_plans_registry; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.claude_plans_registry (
    id text NOT NULL,
    label text NOT NULL,
    config_dir text NOT NULL,
    plan_type text NOT NULL,
    channels_allowed smallint DEFAULT 0 NOT NULL,
    expected_org_type text,
    expected_email text,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    CONSTRAINT claude_plans_registry_channels_allowed_check CHECK ((channels_allowed = ANY (ARRAY[0, 1]))),
    CONSTRAINT claude_plans_registry_plan_type_check CHECK ((plan_type = ANY (ARRAY['personal'::text, 'team'::text])))
);

ALTER TABLE ONLY public.claude_plans_registry FORCE ROW LEVEL SECURITY;


ALTER TABLE public.claude_plans_registry OWNER TO fleet_owner;

--
-- Name: config_change_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.config_change_log (
    id bigint NOT NULL,
    key text NOT NULL,
    old_value text,
    new_value text,
    actor text DEFAULT 'unknown'::text NOT NULL,
    created_at bigint NOT NULL,
    trace_id text,
    span_id text
);

ALTER TABLE ONLY public.config_change_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.config_change_log OWNER TO fleet_owner;

--
-- Name: config_change_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.config_change_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.config_change_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: conversation_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.conversation_log (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    chat_id text NOT NULL,
    direction text NOT NULL,
    message_id text,
    text text,
    ts text,
    created_at bigint NOT NULL,
    tenant_id text,
    CONSTRAINT conversation_log_direction_check CHECK ((direction = ANY (ARRAY['in'::text, 'out'::text])))
);

ALTER TABLE ONLY public.conversation_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.conversation_log OWNER TO fleet_owner;

--
-- Name: conversation_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.conversation_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.conversation_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: cost_budgets; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.cost_budgets (
    id text NOT NULL,
    name text NOT NULL,
    scope text DEFAULT 'global'::text NOT NULL,
    scope_ref text,
    amount double precision NOT NULL,
    currency text DEFAULT 'HUF'::text NOT NULL,
    warning_threshold double precision DEFAULT 0.8 NOT NULL,
    hard_threshold double precision DEFAULT 1.0 NOT NULL,
    block_on_hard smallint DEFAULT 0 NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    CONSTRAINT cost_budgets_block_on_hard_check CHECK ((block_on_hard = ANY (ARRAY[0, 1])))
);

ALTER TABLE ONLY public.cost_budgets FORCE ROW LEVEL SECURITY;


ALTER TABLE public.cost_budgets OWNER TO fleet_owner;

--
-- Name: cost_line_items; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.cost_line_items (
    id bigint NOT NULL,
    source_id text NOT NULL,
    charge_period_start bigint NOT NULL,
    charge_period_end bigint NOT NULL,
    charge_category text NOT NULL,
    service_name text,
    usage_type text,
    consumed_quantity double precision,
    consumed_unit text,
    billed_cost double precision NOT NULL,
    effective_cost double precision,
    currency text DEFAULT 'HUF'::text NOT NULL,
    confidence text NOT NULL,
    data_freshness bigint NOT NULL,
    source_ref text,
    dedup_key text,
    created_at bigint NOT NULL,
    tenant_id text
);

ALTER TABLE ONLY public.cost_line_items FORCE ROW LEVEL SECURITY;


ALTER TABLE public.cost_line_items OWNER TO fleet_owner;

--
-- Name: cost_line_items_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.cost_line_items ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.cost_line_items_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: cost_sources; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.cost_sources (
    id text NOT NULL,
    name text NOT NULL,
    provider text NOT NULL,
    source_type text NOT NULL,
    account_ref text,
    currency text DEFAULT 'HUF'::text NOT NULL,
    active smallint DEFAULT 1 NOT NULL,
    notes text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    CONSTRAINT cost_sources_active_check CHECK ((active = ANY (ARRAY[0, 1])))
);

ALTER TABLE ONLY public.cost_sources FORCE ROW LEVEL SECURITY;


ALTER TABLE public.cost_sources OWNER TO fleet_owner;

--
-- Name: daily_logs; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.daily_logs (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    date text NOT NULL,
    content text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id text
);

ALTER TABLE ONLY public.daily_logs FORCE ROW LEVEL SECURITY;


ALTER TABLE public.daily_logs OWNER TO fleet_owner;

--
-- Name: daily_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.daily_logs ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.daily_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: dashboard_users; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.dashboard_users (
    id bigint NOT NULL,
    username text NOT NULL,
    password_hash text NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    disabled smallint DEFAULT 0 NOT NULL,
    role text DEFAULT 'viewer'::text NOT NULL,
    tenant_id text,
    email text,
    display_name text,
    CONSTRAINT dashboard_users_disabled_check CHECK ((disabled = ANY (ARRAY[0, 1]))),
    CONSTRAINT dashboard_users_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'agent'::text, 'read_only'::text, 'viewer'::text])))
);

ALTER TABLE ONLY public.dashboard_users FORCE ROW LEVEL SECURITY;


ALTER TABLE public.dashboard_users OWNER TO fleet_owner;

--
-- Name: dashboard_users_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.dashboard_users ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.dashboard_users_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: device_keys; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.device_keys (
    id bigint NOT NULL,
    key_hash text NOT NULL,
    name text NOT NULL,
    created_at bigint NOT NULL,
    last_used_at bigint,
    expires_at bigint,
    install_id text,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.device_keys FORCE ROW LEVEL SECURITY;


ALTER TABLE public.device_keys OWNER TO fleet_owner;

--
-- Name: device_keys_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.device_keys ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.device_keys_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: egress_allowlist; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.egress_allowlist (
    id bigint NOT NULL,
    value text NOT NULL,
    type text NOT NULL,
    added_by text DEFAULT 'system'::text NOT NULL,
    added_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    CONSTRAINT egress_allowlist_type_check CHECK ((type = ANY (ARRAY['domain'::text, 'prefix'::text, 'quarantine_domain'::text])))
);

ALTER TABLE ONLY public.egress_allowlist FORCE ROW LEVEL SECURITY;


ALTER TABLE public.egress_allowlist OWNER TO fleet_owner;

--
-- Name: egress_allowlist_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.egress_allowlist ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.egress_allowlist_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: fleet_blackboard; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.fleet_blackboard (
    id text NOT NULL,
    agent_id text NOT NULL,
    task_ref text,
    status text DEFAULT 'active'::text NOT NULL,
    summary text NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    blocked_by text,
    blocked_reason text,
    CONSTRAINT fleet_blackboard_status_check CHECK ((status = ANY (ARRAY['active'::text, 'done'::text, 'blocked'::text, 'stale'::text, 'assigned'::text]))),
    CONSTRAINT fleet_blackboard_summary_check CHECK ((length(summary) <= 500))
);

ALTER TABLE ONLY public.fleet_blackboard FORCE ROW LEVEL SECURITY;


ALTER TABLE public.fleet_blackboard OWNER TO fleet_owner;

--
-- Name: fleet_blackboard_history; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.fleet_blackboard_history (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    task_ref text,
    status text NOT NULL,
    summary text NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    blocked_by text,
    blocked_reason text,
    resolved_by text,
    trace_id text,
    span_id text,
    CONSTRAINT fleet_blackboard_history_status_check CHECK ((status = ANY (ARRAY['active'::text, 'done'::text, 'blocked'::text, 'stale'::text, 'assigned'::text])))
);

ALTER TABLE ONLY public.fleet_blackboard_history FORCE ROW LEVEL SECURITY;


ALTER TABLE public.fleet_blackboard_history OWNER TO fleet_owner;

--
-- Name: fleet_blackboard_history_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.fleet_blackboard_history ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.fleet_blackboard_history_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: gate_decision_counts; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.gate_decision_counts (
    gate text NOT NULL,
    decision text NOT NULL,
    reason text DEFAULT ''::text NOT NULL,
    count bigint DEFAULT 0 NOT NULL,
    first_at bigint NOT NULL,
    updated_at bigint NOT NULL
);

ALTER TABLE ONLY public.gate_decision_counts FORCE ROW LEVEL SECURITY;


ALTER TABLE public.gate_decision_counts OWNER TO fleet_owner;

--
-- Name: homoglyph_findings; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.homoglyph_findings (
    id bigint NOT NULL,
    src_table text NOT NULL,
    src_id text NOT NULL,
    sample text NOT NULL,
    found_at bigint NOT NULL,
    resolved_at bigint
);

ALTER TABLE ONLY public.homoglyph_findings FORCE ROW LEVEL SECURITY;


ALTER TABLE public.homoglyph_findings OWNER TO fleet_owner;

--
-- Name: homoglyph_findings_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.homoglyph_findings ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.homoglyph_findings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: hook_audit_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.hook_audit_log (
    id bigint NOT NULL,
    ts bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    agent_id text,
    hook_type text NOT NULL,
    verdict text NOT NULL,
    tool_name text,
    content_hash text,
    reason text,
    session_id text,
    trigger_source text,
    tenant_id text,
    trace_id text,
    span_id text
);

ALTER TABLE ONLY public.hook_audit_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.hook_audit_log OWNER TO fleet_owner;

--
-- Name: hook_audit_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.hook_audit_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.hook_audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: idea_box; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.idea_box (
    id text NOT NULL,
    title text NOT NULL,
    description text,
    category text DEFAULT 'Egyéb'::text NOT NULL,
    status text DEFAULT 'new'::text NOT NULL,
    source text NOT NULL,
    kanban_id text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    impact bigint,
    effort bigint,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    CONSTRAINT idea_box_status_check CHECK ((status = ANY (ARRAY['new'::text, 'reviewed'::text, 'kanban'::text, 'rejected'::text])))
);

ALTER TABLE ONLY public.idea_box FORCE ROW LEVEL SECURITY;


ALTER TABLE public.idea_box OWNER TO fleet_owner;

--
-- Name: idea_comments; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.idea_comments (
    id bigint NOT NULL,
    idea_id text NOT NULL,
    author text NOT NULL,
    content text NOT NULL,
    created_at bigint NOT NULL
);

ALTER TABLE ONLY public.idea_comments FORCE ROW LEVEL SECURITY;


ALTER TABLE public.idea_comments OWNER TO fleet_owner;

--
-- Name: idea_comments_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.idea_comments ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.idea_comments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: idea_status_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.idea_status_log (
    id bigint NOT NULL,
    idea_id text NOT NULL,
    from_status text,
    to_status text NOT NULL,
    actor text DEFAULT 'system'::text NOT NULL,
    note text,
    created_at bigint NOT NULL
);

ALTER TABLE ONLY public.idea_status_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.idea_status_log OWNER TO fleet_owner;

--
-- Name: idea_status_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.idea_status_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.idea_status_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: import_audit_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.import_audit_log (
    id bigint NOT NULL,
    source_id text NOT NULL,
    run_at bigint NOT NULL,
    files_scanned bigint DEFAULT 0 NOT NULL,
    files_added bigint DEFAULT 0 NOT NULL,
    files_updated bigint DEFAULT 0 NOT NULL,
    files_skipped_hash bigint DEFAULT 0 NOT NULL,
    files_skipped_secret bigint DEFAULT 0 NOT NULL,
    files_skipped_size bigint DEFAULT 0 NOT NULL,
    files_skipped_type bigint DEFAULT 0 NOT NULL,
    error text,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.import_audit_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.import_audit_log OWNER TO fleet_owner;

--
-- Name: import_audit_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.import_audit_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.import_audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: import_memories; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.import_memories (
    id text NOT NULL,
    source_id text NOT NULL,
    file_path text NOT NULL,
    file_name text NOT NULL,
    content_hash text NOT NULL,
    content text NOT NULL,
    keywords text,
    last_seen_at bigint NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    memory_shadow_id bigint,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.import_memories FORCE ROW LEVEL SECURITY;


ALTER TABLE public.import_memories OWNER TO fleet_owner;

--
-- Name: import_sources; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.import_sources (
    id text NOT NULL,
    type text NOT NULL,
    path text NOT NULL,
    label text,
    interval_hours bigint DEFAULT 4 NOT NULL,
    enabled smallint DEFAULT 1 NOT NULL,
    last_run_at bigint,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    vault_token_ref text,
    confluence_email text,
    base_url text,
    CONSTRAINT import_sources_enabled_check CHECK ((enabled = ANY (ARRAY[0, 1]))),
    CONSTRAINT import_sources_type_check CHECK ((type = ANY (ARRAY['local'::text, 'gdrive'::text, 'sharepoint'::text, 'confluence'::text])))
);

ALTER TABLE ONLY public.import_sources FORCE ROW LEVEL SECURITY;


ALTER TABLE public.import_sources OWNER TO fleet_owner;

--
-- Name: incoming_events; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.incoming_events (
    id bigint NOT NULL,
    source text DEFAULT 'telegram'::text NOT NULL,
    update_id bigint NOT NULL,
    chat_id bigint,
    user_id bigint,
    username text,
    message_id bigint,
    kind text DEFAULT 'message'::text NOT NULL,
    content text,
    meta text,
    tg_date bigint,
    status text DEFAULT 'pending'::text NOT NULL,
    agent_message_id bigint,
    error text,
    created_at bigint NOT NULL,
    delivered_at bigint,
    CONSTRAINT incoming_events_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'done'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.incoming_events FORCE ROW LEVEL SECURITY;


ALTER TABLE public.incoming_events OWNER TO fleet_owner;

--
-- Name: incoming_events_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.incoming_events ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.incoming_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: kanban_card_events; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.kanban_card_events (
    id bigint NOT NULL,
    card_id text NOT NULL,
    from_status text,
    to_status text NOT NULL,
    actor text,
    created_at bigint NOT NULL,
    trace_id text,
    span_id text
);

ALTER TABLE ONLY public.kanban_card_events FORCE ROW LEVEL SECURITY;


ALTER TABLE public.kanban_card_events OWNER TO fleet_owner;

--
-- Name: kanban_card_events_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.kanban_card_events ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.kanban_card_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: kanban_card_labels; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.kanban_card_labels (
    card_id text NOT NULL,
    label_id text NOT NULL,
    created_at bigint NOT NULL
);

ALTER TABLE ONLY public.kanban_card_labels FORCE ROW LEVEL SECURITY;


ALTER TABLE public.kanban_card_labels OWNER TO fleet_owner;

--
-- Name: kanban_cards; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.kanban_cards (
    id text NOT NULL,
    title text NOT NULL,
    description text,
    status text DEFAULT 'planned'::text NOT NULL,
    assignee text,
    priority text DEFAULT 'normal'::text NOT NULL,
    project text,
    due_date bigint,
    sort_order double precision DEFAULT 0 NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    archived_at bigint,
    parent_id text,
    dispatched_at bigint,
    depth bigint DEFAULT 0 NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    blocked_by text,
    blocked_reason text,
    waiting_for text,
    resolved_by text,
    seq bigint NOT NULL,
    phase text,
    progress bigint,
    CONSTRAINT kanban_cards_phase_check CHECK (((phase IS NULL) OR (phase = ANY (ARRAY['plan'::text, 'dev'::text, 'gates'::text, 'ci'::text, 'review'::text, 'qa'::text, 'merge'::text, 'measure'::text])))),
    CONSTRAINT kanban_cards_priority_check CHECK ((priority = ANY (ARRAY['low'::text, 'normal'::text, 'high'::text, 'urgent'::text]))),
    CONSTRAINT kanban_cards_progress_check CHECK (((progress IS NULL) OR ((progress >= 0) AND (progress <= 100)))),
    CONSTRAINT kanban_cards_status_check CHECK ((status = ANY (ARRAY['planned'::text, 'in_progress'::text, 'testing'::text, 'waiting'::text, 'done'::text])))
);

ALTER TABLE ONLY public.kanban_cards FORCE ROW LEVEL SECURITY;


ALTER TABLE public.kanban_cards OWNER TO fleet_owner;

--
-- Name: kanban_cards_seq_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.kanban_cards ALTER COLUMN seq ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.kanban_cards_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: kanban_comments; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.kanban_comments (
    id bigint NOT NULL,
    card_id text NOT NULL,
    author text NOT NULL,
    content text NOT NULL,
    created_at bigint NOT NULL
);

ALTER TABLE ONLY public.kanban_comments FORCE ROW LEVEL SECURITY;


ALTER TABLE public.kanban_comments OWNER TO fleet_owner;

--
-- Name: kanban_comments_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.kanban_comments ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.kanban_comments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: labels; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.labels (
    id text NOT NULL,
    name text NOT NULL,
    color text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.labels FORCE ROW LEVEL SECURITY;


ALTER TABLE public.labels OWNER TO fleet_owner;

--
-- Name: memories; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.memories (
    id bigint NOT NULL,
    chat_id text NOT NULL,
    topic_key text,
    content text NOT NULL,
    sector text NOT NULL,
    salience double precision DEFAULT 1.0 NOT NULL,
    created_at bigint NOT NULL,
    accessed_at bigint NOT NULL,
    agent_id text NOT NULL,
    category text DEFAULT 'warm'::text NOT NULL,
    auto_generated smallint DEFAULT 0 NOT NULL,
    keywords text,
    embedding text,
    updated_at bigint,
    embedding_blob bytea,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    fts tsvector GENERATED ALWAYS AS ((setweight(to_tsvector('public.fleet_fts'::regconfig, public.fts_norm(content)), 'A'::"char") || setweight(to_tsvector('public.fleet_fts'::regconfig, public.fts_norm(keywords)), 'B'::"char"))) STORED,
    CONSTRAINT memories_auto_generated_check CHECK ((auto_generated = ANY (ARRAY[0, 1]))),
    CONSTRAINT memories_category_check CHECK ((category = ANY (ARRAY['hot'::text, 'warm'::text, 'cold'::text, 'shared'::text]))),
    CONSTRAINT memories_content_check CHECK ((btrim(content, '	
  ­ ᠎           ​‌‍    ⁠　﻿'::text) <> ''::text)),
    CONSTRAINT memories_sector_check CHECK ((sector = ANY (ARRAY['semantic'::text, 'episodic'::text])))
);

ALTER TABLE ONLY public.memories FORCE ROW LEVEL SECURITY;


ALTER TABLE public.memories OWNER TO fleet_owner;

--
-- Name: memories_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.memories ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.memories_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: memory_embeddings; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.memory_embeddings (
    memory_id bigint NOT NULL,
    embedding public.vector(768) NOT NULL
);

ALTER TABLE ONLY public.memory_embeddings FORCE ROW LEVEL SECURITY;


ALTER TABLE public.memory_embeddings OWNER TO fleet_owner;

--
-- Name: memory_links; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.memory_links (
    id bigint NOT NULL,
    src_id bigint NOT NULL,
    dst_id bigint NOT NULL,
    link_type text NOT NULL,
    weight double precision DEFAULT 1.0 NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    last_traversed_at bigint,
    CONSTRAINT memory_links_link_type_check CHECK ((link_type = ANY (ARRAY['semantic'::text, 'explicit'::text, 'entity'::text, 'cooccurrence'::text]))),
    CONSTRAINT memory_links_weight_check CHECK (((weight > (0)::double precision) AND (weight <= (1)::double precision)))
);

ALTER TABLE ONLY public.memory_links FORCE ROW LEVEL SECURITY;


ALTER TABLE public.memory_links OWNER TO fleet_owner;

--
-- Name: memory_links_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.memory_links ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.memory_links_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: memory_versions; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.memory_versions (
    id bigint NOT NULL,
    memory_id bigint NOT NULL,
    content text NOT NULL,
    category text NOT NULL,
    keywords text,
    changed_at bigint NOT NULL,
    changed_by text NOT NULL,
    change_type text NOT NULL,
    CONSTRAINT memory_versions_change_type_check CHECK ((change_type = ANY (ARRAY['create'::text, 'update'::text, 'category_change'::text])))
);

ALTER TABLE ONLY public.memory_versions FORCE ROW LEVEL SECURITY;


ALTER TABLE public.memory_versions OWNER TO fleet_owner;

--
-- Name: memory_versions_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.memory_versions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.memory_versions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: model_profile_map; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.model_profile_map (
    profile_id text NOT NULL,
    model_id text NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_by text DEFAULT 'system'::text NOT NULL,
    CONSTRAINT model_profile_map_profile_id_check CHECK ((profile_id = ANY (ARRAY['premium_reasoning'::text, 'build_strong'::text, 'analysis_efficient'::text, 'routine_lowcost'::text])))
);

ALTER TABLE ONLY public.model_profile_map FORCE ROW LEVEL SECURITY;


ALTER TABLE public.model_profile_map OWNER TO fleet_owner;

--
-- Name: otel_logs_export_state; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.otel_logs_export_state (
    source text NOT NULL,
    last_id bigint NOT NULL
);

ALTER TABLE ONLY public.otel_logs_export_state FORCE ROW LEVEL SECURITY;


ALTER TABLE public.otel_logs_export_state OWNER TO fleet_owner;

--
-- Name: otel_logs_hash_salt; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.otel_logs_hash_salt (
    id bigint NOT NULL,
    salt text NOT NULL,
    CONSTRAINT otel_logs_hash_salt_id_check CHECK ((id = 1))
);

ALTER TABLE ONLY public.otel_logs_hash_salt FORCE ROW LEVEL SECURITY;


ALTER TABLE public.otel_logs_hash_salt OWNER TO fleet_owner;

--
-- Name: otel_metrics_export_state; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.otel_metrics_export_state (
    id bigint NOT NULL,
    last_export_ms bigint DEFAULT 0 NOT NULL,
    CONSTRAINT otel_metrics_export_state_id_check CHECK ((id = 1))
);

ALTER TABLE ONLY public.otel_metrics_export_state FORCE ROW LEVEL SECURITY;


ALTER TABLE public.otel_metrics_export_state OWNER TO fleet_owner;

--
-- Name: otel_spans; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.otel_spans (
    trace_id text NOT NULL,
    span_id text NOT NULL,
    parent_span_id text,
    agent_id text NOT NULL,
    operation text NOT NULL,
    start_ms bigint NOT NULL,
    end_ms bigint,
    status text DEFAULT 'ok'::text NOT NULL,
    attributes text,
    exported_at bigint,
    tenant_id text,
    seq bigint NOT NULL,
    CONSTRAINT otel_spans_status_check CHECK ((status = ANY (ARRAY['ok'::text, 'error'::text, 'timeout'::text, 'running'::text])))
);

ALTER TABLE ONLY public.otel_spans FORCE ROW LEVEL SECURITY;


ALTER TABLE public.otel_spans OWNER TO fleet_owner;

--
-- Name: otel_spans_seq_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.otel_spans ALTER COLUMN seq ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.otel_spans_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: partner_senders; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.partner_senders (
    sender_id text NOT NULL,
    tenant_id text NOT NULL,
    display_name text DEFAULT ''::text NOT NULL,
    created_by text NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    disabled_at bigint
);

ALTER TABLE ONLY public.partner_senders FORCE ROW LEVEL SECURITY;


ALTER TABLE public.partner_senders OWNER TO fleet_owner;

--
-- Name: pending_channel_requests; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.pending_channel_requests (
    id bigint NOT NULL,
    agent text NOT NULL,
    channel_id text NOT NULL,
    channel_name text,
    user_id text,
    requested_at bigint NOT NULL,
    resolved_at bigint,
    status text DEFAULT 'pending'::text NOT NULL,
    CONSTRAINT pending_channel_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'denied'::text])))
);

ALTER TABLE ONLY public.pending_channel_requests FORCE ROW LEVEL SECURITY;


ALTER TABLE public.pending_channel_requests OWNER TO fleet_owner;

--
-- Name: pending_channel_requests_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.pending_channel_requests ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.pending_channel_requests_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: pending_task_retries; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.pending_task_retries (
    id bigint NOT NULL,
    task_name text NOT NULL,
    agent_name text NOT NULL,
    first_attempt bigint NOT NULL,
    last_attempt bigint NOT NULL,
    attempt_count bigint DEFAULT 1 NOT NULL,
    last_reason text,
    alert_sent_at bigint
);

ALTER TABLE ONLY public.pending_task_retries FORCE ROW LEVEL SECURITY;


ALTER TABLE public.pending_task_retries OWNER TO fleet_owner;

--
-- Name: pending_task_retries_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.pending_task_retries ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.pending_task_retries_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: poll_offset; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.poll_offset (
    source text NOT NULL,
    last_update_id bigint DEFAULT 0 NOT NULL,
    updated_at bigint NOT NULL
);

ALTER TABLE ONLY public.poll_offset FORCE ROW LEVEL SECURITY;


ALTER TABLE public.poll_offset OWNER TO fleet_owner;

--
-- Name: rbac_shadow_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.rbac_shadow_log (
    id bigint NOT NULL,
    ts bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    tenant_id text,
    principal_kind text NOT NULL,
    principal text DEFAULT ''::text NOT NULL,
    role text NOT NULL,
    method text NOT NULL,
    route text NOT NULL,
    permission text NOT NULL,
    decision text NOT NULL,
    reason text DEFAULT ''::text NOT NULL,
    trace_id text,
    span_id text,
    CONSTRAINT rbac_shadow_log_decision_check CHECK ((decision = ANY (ARRAY['would-deny'::text, 'denied'::text, 'permitted'::text])))
);

ALTER TABLE ONLY public.rbac_shadow_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.rbac_shadow_log OWNER TO fleet_owner;

--
-- Name: rbac_shadow_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.rbac_shadow_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.rbac_shadow_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: restore_log; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.restore_log (
    id bigint NOT NULL,
    archive_path text NOT NULL,
    checksum text,
    integrity_ok smallint NOT NULL,
    restored_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    note text,
    CONSTRAINT restore_log_integrity_ok_check CHECK ((integrity_ok = ANY (ARRAY[0, 1])))
);

ALTER TABLE ONLY public.restore_log FORCE ROW LEVEL SECURITY;


ALTER TABLE public.restore_log OWNER TO fleet_owner;

--
-- Name: restore_log_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.restore_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.restore_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: scheduled_tasks; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.scheduled_tasks (
    id text NOT NULL,
    chat_id text NOT NULL,
    prompt text NOT NULL,
    schedule text NOT NULL,
    next_run bigint NOT NULL,
    last_run bigint,
    last_result text,
    status text DEFAULT 'active'::text NOT NULL,
    created_at bigint NOT NULL,
    CONSTRAINT scheduled_tasks_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text])))
);

ALTER TABLE ONLY public.scheduled_tasks FORCE ROW LEVEL SECURITY;


ALTER TABLE public.scheduled_tasks OWNER TO fleet_owner;

--
-- Name: schedules; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.schedules (
    id text NOT NULL,
    prompt text DEFAULT ''::text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    schedule text NOT NULL,
    agent text NOT NULL,
    type text DEFAULT 'task'::text NOT NULL,
    enabled smallint DEFAULT 1 NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    skip_if_busy smallint DEFAULT 0 NOT NULL,
    force_send smallint DEFAULT 0 NOT NULL,
    target_session text,
    command text,
    timeout_ms bigint,
    fail_threshold bigint,
    pre_check text,
    catch_up_max_age_minutes bigint,
    stuck_after_minutes bigint,
    requires text,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    status text DEFAULT 'live'::text NOT NULL,
    last_run_at bigint,
    last_run_result text,
    author_user_id bigint,
    author_label text,
    activated_by text,
    activated_at bigint,
    CONSTRAINT schedules_enabled_check CHECK ((enabled = ANY (ARRAY[0, 1]))),
    CONSTRAINT schedules_force_send_check CHECK ((force_send = ANY (ARRAY[0, 1]))),
    CONSTRAINT schedules_skip_if_busy_check CHECK ((skip_if_busy = ANY (ARRAY[0, 1]))),
    CONSTRAINT schedules_type_check CHECK ((type = ANY (ARRAY['task'::text, 'heartbeat'::text, 'command'::text])))
);

ALTER TABLE ONLY public.schedules FORCE ROW LEVEL SECURITY;


ALTER TABLE public.schedules OWNER TO fleet_owner;

--
-- Name: schema_version; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.schema_version (
    version bigint NOT NULL,
    applied_at bigint NOT NULL,
    description text NOT NULL,
    checksum text
);

ALTER TABLE ONLY public.schema_version FORCE ROW LEVEL SECURITY;


ALTER TABLE public.schema_version OWNER TO fleet_owner;

--
-- Name: sessions; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.sessions (
    chat_id text NOT NULL,
    session_id text NOT NULL,
    updated_at bigint NOT NULL,
    message_count bigint DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY public.sessions FORCE ROW LEVEL SECURITY;


ALTER TABLE public.sessions OWNER TO fleet_owner;

--
-- Name: skill_files; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.skill_files (
    skill_id text NOT NULL,
    rel_path text NOT NULL,
    content bytea NOT NULL,
    mode bigint DEFAULT 420 NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL
);

ALTER TABLE ONLY public.skill_files FORCE ROW LEVEL SECURITY;


ALTER TABLE public.skill_files OWNER TO fleet_owner;

--
-- Name: skill_revision_files; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.skill_revision_files (
    revision_id bigint NOT NULL,
    rel_path text NOT NULL,
    mode bigint DEFAULT 420 NOT NULL,
    content bytea NOT NULL
);

ALTER TABLE ONLY public.skill_revision_files FORCE ROW LEVEL SECURITY;


ALTER TABLE public.skill_revision_files OWNER TO fleet_owner;

--
-- Name: skill_revisions; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.skill_revisions (
    id bigint NOT NULL,
    skill_id text NOT NULL,
    tenant_id text NOT NULL,
    seq bigint NOT NULL,
    action text NOT NULL,
    content_sha256 text,
    prev_sha256 text,
    files_sha256 text,
    has_scripts smallint DEFAULT 0 NOT NULL,
    content text,
    author_kind text NOT NULL,
    author_id text,
    source_ref text,
    reason text,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    status text DEFAULT 'activated'::text NOT NULL,
    touches_privilege smallint DEFAULT 0 NOT NULL,
    submitted_by text,
    decided_by text,
    decided_at bigint,
    decision_ref text,
    proposed_description text,
    prev_state_sha256 text,
    CONSTRAINT skill_revisions_action_check CHECK ((action = ANY (ARRAY['baseline'::text, 'create'::text, 'modify'::text, 'seed'::text, 'delete'::text, 'file_put'::text, 'file_delete'::text, 'file_seed'::text, 'activate'::text, 'revoke'::text, 'reject'::text, 'expire'::text]))),
    CONSTRAINT skill_revisions_author_kind_check CHECK ((author_kind = ANY (ARRAY['human'::text, 'agent'::text, 'import'::text, 'system'::text, 'auto'::text, 'operator'::text]))),
    CONSTRAINT skill_revisions_has_scripts_check CHECK ((has_scripts = ANY (ARRAY[0, 1]))),
    CONSTRAINT skill_revisions_status_check CHECK ((status = ANY (ARRAY['activated'::text, 'pending'::text, 'rejected'::text, 'expired'::text]))),
    CONSTRAINT skill_revisions_touches_privilege_check CHECK ((touches_privilege = ANY (ARRAY[0, 1])))
);

ALTER TABLE ONLY public.skill_revisions FORCE ROW LEVEL SECURITY;


ALTER TABLE public.skill_revisions OWNER TO fleet_owner;

--
-- Name: skill_revisions_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skill_revisions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.skill_revisions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: skill_tenant_access; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.skill_tenant_access (
    skill_id text NOT NULL,
    tenant_id text NOT NULL,
    granted_by text,
    granted_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL
);

ALTER TABLE ONLY public.skill_tenant_access FORCE ROW LEVEL SECURITY;


ALTER TABLE public.skill_tenant_access OWNER TO fleet_owner;

--
-- Name: skill_usage; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.skill_usage (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    skill_name text NOT NULL,
    trigger_type text NOT NULL,
    session_id text,
    created_at bigint NOT NULL,
    source text,
    tenant_id text,
    CONSTRAINT skill_usage_trigger_type_check CHECK ((trigger_type = ANY (ARRAY['tool_call'::text, 'skill_read'::text])))
);

ALTER TABLE ONLY public.skill_usage FORCE ROW LEVEL SECURITY;


ALTER TABLE public.skill_usage OWNER TO fleet_owner;

--
-- Name: skill_usage_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skill_usage ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.skill_usage_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: skills; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.skills (
    id text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    content text NOT NULL,
    tenant_id text NOT NULL,
    is_global smallint DEFAULT 0 NOT NULL,
    created_by text,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    status text DEFAULT 'live'::text NOT NULL,
    CONSTRAINT skills_is_global_check CHECK ((is_global = ANY (ARRAY[0, 1]))),
    CONSTRAINT skills_status_check CHECK ((status = ANY (ARRAY['live'::text, 'pending_review'::text, 'disabled'::text, 'expired'::text])))
);

ALTER TABLE ONLY public.skills FORCE ROW LEVEL SECURITY;


ALTER TABLE public.skills OWNER TO fleet_owner;

--
-- Name: span_reads; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.span_reads (
    id bigint NOT NULL,
    agent_id text NOT NULL,
    memory_id bigint NOT NULL,
    read_at bigint NOT NULL,
    context text,
    CONSTRAINT span_reads_context_check CHECK ((context = ANY (ARRAY['heartbeat'::text, 'search'::text, 'direct'::text])))
);

ALTER TABLE ONLY public.span_reads FORCE ROW LEVEL SECURITY;


ALTER TABLE public.span_reads OWNER TO fleet_owner;

--
-- Name: span_reads_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.span_reads ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.span_reads_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: store_file_audit; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.store_file_audit (
    id bigint NOT NULL,
    rel_path text NOT NULL,
    event_type text NOT NULL,
    is_sensitive smallint DEFAULT 0 NOT NULL,
    file_size bigint,
    agent text,
    created_at bigint NOT NULL,
    tenant_id text,
    CONSTRAINT store_file_audit_is_sensitive_check CHECK ((is_sensitive = ANY (ARRAY[0, 1])))
);

ALTER TABLE ONLY public.store_file_audit FORCE ROW LEVEL SECURITY;


ALTER TABLE public.store_file_audit OWNER TO fleet_owner;

--
-- Name: store_file_audit_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.store_file_audit ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.store_file_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: system_config; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.system_config (
    key text NOT NULL,
    value text NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    source text DEFAULT 'db'::text NOT NULL
);

ALTER TABLE ONLY public.system_config FORCE ROW LEVEL SECURITY;


ALTER TABLE public.system_config OWNER TO fleet_owner;

--
-- Name: task_runs; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.task_runs (
    id bigint NOT NULL,
    name text NOT NULL,
    agent text NOT NULL,
    ts bigint NOT NULL,
    status text DEFAULT 'fired'::text NOT NULL,
    tenant_id text
);

ALTER TABLE ONLY public.task_runs FORCE ROW LEVEL SECURITY;


ALTER TABLE public.task_runs OWNER TO fleet_owner;

--
-- Name: task_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.task_runs ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.task_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tenant_agent_availability; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.tenant_agent_availability (
    tenant_id text NOT NULL,
    agent_id text NOT NULL,
    enabled smallint DEFAULT 1 NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    CONSTRAINT tenant_agent_availability_enabled_check CHECK ((enabled = ANY (ARRAY[0, 1])))
);

ALTER TABLE ONLY public.tenant_agent_availability FORCE ROW LEVEL SECURITY;


ALTER TABLE public.tenant_agent_availability OWNER TO fleet_owner;

--
-- Name: tenant_channel_bindings; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.tenant_channel_bindings (
    agent_id text NOT NULL,
    channel text NOT NULL,
    external_id text NOT NULL,
    tenant_id text NOT NULL,
    created_by text DEFAULT ''::text NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL
);

ALTER TABLE ONLY public.tenant_channel_bindings FORCE ROW LEVEL SECURITY;


ALTER TABLE public.tenant_channel_bindings OWNER TO fleet_owner;

--
-- Name: tenants; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.tenants (
    id text NOT NULL,
    display_name text NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    disabled_at bigint,
    main_agent_id text
);

ALTER TABLE ONLY public.tenants FORCE ROW LEVEL SECURITY;


ALTER TABLE public.tenants OWNER TO fleet_owner;

--
-- Name: token_usage; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.token_usage (
    id bigint NOT NULL,
    agent text NOT NULL,
    session_id text NOT NULL,
    "timestamp" bigint NOT NULL,
    input_tokens bigint DEFAULT 0 NOT NULL,
    output_tokens bigint DEFAULT 0 NOT NULL,
    cache_read_tokens bigint DEFAULT 0 NOT NULL,
    cache_creation_tokens bigint DEFAULT 0 NOT NULL,
    thinking_tokens bigint DEFAULT 0 NOT NULL,
    model text,
    content_preview text,
    tool_name text,
    task_title text,
    project text,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.token_usage FORCE ROW LEVEL SECURITY;


ALTER TABLE public.token_usage OWNER TO fleet_owner;

--
-- Name: token_usage_cursors; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.token_usage_cursors (
    file_path text NOT NULL,
    last_line bigint DEFAULT 0 NOT NULL,
    last_size bigint DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY public.token_usage_cursors FORCE ROW LEVEL SECURITY;


ALTER TABLE public.token_usage_cursors OWNER TO fleet_owner;

--
-- Name: token_usage_daily; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.token_usage_daily (
    day text NOT NULL,
    agent text NOT NULL,
    model text DEFAULT ''::text NOT NULL,
    input_tokens bigint DEFAULT 0 NOT NULL,
    output_tokens bigint DEFAULT 0 NOT NULL,
    cache_read_tokens bigint DEFAULT 0 NOT NULL,
    cache_creation_tokens bigint DEFAULT 0 NOT NULL,
    thinking_tokens bigint DEFAULT 0 NOT NULL,
    row_count bigint DEFAULT 0 NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.token_usage_daily FORCE ROW LEVEL SECURITY;


ALTER TABLE public.token_usage_daily OWNER TO fleet_owner;

--
-- Name: token_usage_id_seq; Type: SEQUENCE; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.token_usage ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.token_usage_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: token_usage_monthly; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.token_usage_monthly (
    month text NOT NULL,
    agent text NOT NULL,
    model text DEFAULT ''::text NOT NULL,
    input_tokens bigint DEFAULT 0 NOT NULL,
    output_tokens bigint DEFAULT 0 NOT NULL,
    cache_read_tokens bigint DEFAULT 0 NOT NULL,
    cache_creation_tokens bigint DEFAULT 0 NOT NULL,
    thinking_tokens bigint DEFAULT 0 NOT NULL,
    session_count bigint DEFAULT 0 NOT NULL,
    row_count bigint DEFAULT 0 NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.token_usage_monthly FORCE ROW LEVEL SECURITY;


ALTER TABLE public.token_usage_monthly OWNER TO fleet_owner;

--
-- Name: token_usage_shadow; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.token_usage_shadow (
    day text NOT NULL,
    category text NOT NULL,
    method text NOT NULL,
    route text NOT NULL,
    caller text DEFAULT ''::text NOT NULL,
    caller_source text NOT NULL,
    client text DEFAULT 'none'::text NOT NULL,
    target text DEFAULT ''::text NOT NULL,
    count bigint DEFAULT 0 NOT NULL,
    last_ts bigint NOT NULL,
    CONSTRAINT token_usage_shadow_caller_source_check CHECK ((caller_source = ANY (ARRAY['self_declared'::text, 'token'::text, 'none'::text])))
);

ALTER TABLE ONLY public.token_usage_shadow FORCE ROW LEVEL SECURITY;


ALTER TABLE public.token_usage_shadow OWNER TO fleet_owner;

--
-- Name: vault_bindings; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.vault_bindings (
    vault_secret_id text NOT NULL,
    env_var text NOT NULL,
    targets text DEFAULT '[]'::text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL
);

ALTER TABLE ONLY public.vault_bindings FORCE ROW LEVEL SECURITY;


ALTER TABLE public.vault_bindings OWNER TO fleet_owner;

--
-- Name: vault_secret_acl; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.vault_secret_acl (
    vault_secret_id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    grantee text NOT NULL,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL
);

ALTER TABLE ONLY public.vault_secret_acl FORCE ROW LEVEL SECURITY;


ALTER TABLE public.vault_secret_acl OWNER TO fleet_owner;

--
-- Name: vault_ssh_keys; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.vault_ssh_keys (
    id text NOT NULL,
    label text NOT NULL,
    username text NOT NULL,
    vault_key_id text NOT NULL,
    public_key text NOT NULL,
    fingerprint text NOT NULL,
    key_type text DEFAULT 'ed25519'::text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.vault_ssh_keys FORCE ROW LEVEL SECURITY;


ALTER TABLE public.vault_ssh_keys OWNER TO fleet_owner;

--
-- Name: vault_ssh_servers; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.vault_ssh_servers (
    id text NOT NULL,
    name text NOT NULL,
    host text NOT NULL,
    port bigint DEFAULT 22 NOT NULL,
    username text NOT NULL,
    ssh_key_id text,
    description text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);

ALTER TABLE ONLY public.vault_ssh_servers FORCE ROW LEVEL SECURITY;


ALTER TABLE public.vault_ssh_servers OWNER TO fleet_owner;

--
-- Name: workspace_doc_embeddings; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.workspace_doc_embeddings (
    doc_id text NOT NULL,
    embedding public.vector(768) NOT NULL
);

ALTER TABLE ONLY public.workspace_doc_embeddings FORCE ROW LEVEL SECURITY;


ALTER TABLE public.workspace_doc_embeddings OWNER TO fleet_owner;

--
-- Name: workspace_docs; Type: TABLE; Schema: public; Owner: fleet_owner
--

CREATE TABLE public.workspace_docs (
    id text NOT NULL,
    agent_id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    doc_key text,
    title text NOT NULL,
    content text,
    content_blob bytea,
    content_type text DEFAULT 'text'::text NOT NULL,
    type text DEFAULT 'plan'::text NOT NULL,
    task_ref text,
    size_bytes bigint DEFAULT 0 NOT NULL,
    embedding_blob bytea,
    last_accessed_at bigint,
    created_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    updated_at bigint DEFAULT (floor(EXTRACT(epoch FROM now())))::bigint NOT NULL,
    fts tsvector GENERATED ALWAYS AS (((setweight(to_tsvector('public.fleet_fts'::regconfig, public.fts_norm(title)), 'A'::"char") || '''~'':1'::tsvector) || setweight(to_tsvector('public.fleet_fts'::regconfig, public.fts_norm(
CASE
    WHEN (content_type = 'binary'::text) THEN ''::text
    ELSE COALESCE(content, ''::text)
END)), 'B'::"char"))) STORED,
    CONSTRAINT workspace_docs_content_type_check CHECK ((content_type = ANY (ARRAY['text'::text, 'code'::text, 'binary'::text]))),
    CONSTRAINT workspace_docs_type_check CHECK ((type = ANY (ARRAY['plan'::text, 'brief'::text, 'report'::text, 'notes'::text])))
);

ALTER TABLE ONLY public.workspace_docs FORCE ROW LEVEL SECURITY;


ALTER TABLE public.workspace_docs OWNER TO fleet_owner;

--
-- Name: agent_active_plans agent_active_plans_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_active_plans
    ADD CONSTRAINT agent_active_plans_pkey PRIMARY KEY (agent_id);


--
-- Name: agent_audit_log agent_audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_audit_log
    ADD CONSTRAINT agent_audit_log_pkey PRIMARY KEY (id);


--
-- Name: agent_blackboard_tier agent_blackboard_tier_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_blackboard_tier
    ADD CONSTRAINT agent_blackboard_tier_pkey PRIMARY KEY (agent_id);


--
-- Name: agent_inflight_turns agent_inflight_turns_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_inflight_turns
    ADD CONSTRAINT agent_inflight_turns_pkey PRIMARY KEY (agent_id);


--
-- Name: agent_messages agent_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_messages
    ADD CONSTRAINT agent_messages_pkey PRIMARY KEY (id);


--
-- Name: agent_settings agent_settings_agent_id_setting_key_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_settings
    ADD CONSTRAINT agent_settings_agent_id_setting_key_key UNIQUE (agent_id, setting_key);


--
-- Name: agent_settings agent_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_settings
    ADD CONSTRAINT agent_settings_pkey PRIMARY KEY (id);


--
-- Name: agent_state agent_state_agent_id_state_key_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_state
    ADD CONSTRAINT agent_state_agent_id_state_key_key UNIQUE (agent_id, state_key);


--
-- Name: agent_state agent_state_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_state
    ADD CONSTRAINT agent_state_pkey PRIMARY KEY (id);


--
-- Name: agent_tenant_context agent_tenant_context_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_tenant_context
    ADD CONSTRAINT agent_tenant_context_pkey PRIMARY KEY (agent_id);


--
-- Name: api_tokens api_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_pkey PRIMARY KEY (id);


--
-- Name: api_tokens api_tokens_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_token_hash_key UNIQUE (token_hash);


--
-- Name: approval_events approval_events_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.approval_events
    ADD CONSTRAINT approval_events_pkey PRIMARY KEY (id);


--
-- Name: approvals approvals_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_pkey PRIMARY KEY (id);


--
-- Name: artifact_embeddings artifact_embeddings_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.artifact_embeddings
    ADD CONSTRAINT artifact_embeddings_pkey PRIMARY KEY (artifact_id);


--
-- Name: artifacts artifacts_cloud_url_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.artifacts
    ADD CONSTRAINT artifacts_cloud_url_key UNIQUE (cloud_url);


--
-- Name: artifacts artifacts_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.artifacts
    ADD CONSTRAINT artifacts_pkey PRIMARY KEY (id);


--
-- Name: auth_sessions auth_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.auth_sessions
    ADD CONSTRAINT auth_sessions_pkey PRIMARY KEY (id_hash);


--
-- Name: autonomy_categories autonomy_categories_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.autonomy_categories
    ADD CONSTRAINT autonomy_categories_pkey PRIMARY KEY (key);


--
-- Name: background_tasks background_tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.background_tasks
    ADD CONSTRAINT background_tasks_pkey PRIMARY KEY (id);


--
-- Name: channel_allowed_chats channel_allowed_chats_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.channel_allowed_chats
    ADD CONSTRAINT channel_allowed_chats_pkey PRIMARY KEY (tenant_id, agent_id, provider, chat_id);


--
-- Name: channel_credential_baseline channel_credential_baseline_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.channel_credential_baseline
    ADD CONSTRAINT channel_credential_baseline_pkey PRIMARY KEY (tenant_id, agent_id, provider);


--
-- Name: claude_plans_registry claude_plans_registry_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.claude_plans_registry
    ADD CONSTRAINT claude_plans_registry_pkey PRIMARY KEY (id);


--
-- Name: config_change_log config_change_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.config_change_log
    ADD CONSTRAINT config_change_log_pkey PRIMARY KEY (id);


--
-- Name: conversation_log conversation_log_agent_id_chat_id_direction_message_id_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.conversation_log
    ADD CONSTRAINT conversation_log_agent_id_chat_id_direction_message_id_key UNIQUE (agent_id, chat_id, direction, message_id);


--
-- Name: conversation_log conversation_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.conversation_log
    ADD CONSTRAINT conversation_log_pkey PRIMARY KEY (id);


--
-- Name: cost_budgets cost_budgets_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.cost_budgets
    ADD CONSTRAINT cost_budgets_pkey PRIMARY KEY (id, tenant_id);


--
-- Name: cost_line_items cost_line_items_dedup_key_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.cost_line_items
    ADD CONSTRAINT cost_line_items_dedup_key_key UNIQUE (dedup_key);


--
-- Name: cost_line_items cost_line_items_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.cost_line_items
    ADD CONSTRAINT cost_line_items_pkey PRIMARY KEY (id);


--
-- Name: cost_sources cost_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.cost_sources
    ADD CONSTRAINT cost_sources_pkey PRIMARY KEY (id);


--
-- Name: daily_logs daily_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.daily_logs
    ADD CONSTRAINT daily_logs_pkey PRIMARY KEY (id);


--
-- Name: dashboard_users dashboard_users_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.dashboard_users
    ADD CONSTRAINT dashboard_users_pkey PRIMARY KEY (id);


--
-- Name: device_keys device_keys_key_hash_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.device_keys
    ADD CONSTRAINT device_keys_key_hash_key UNIQUE (key_hash);


--
-- Name: device_keys device_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.device_keys
    ADD CONSTRAINT device_keys_pkey PRIMARY KEY (id);


--
-- Name: egress_allowlist egress_allowlist_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.egress_allowlist
    ADD CONSTRAINT egress_allowlist_pkey PRIMARY KEY (id);


--
-- Name: egress_allowlist egress_allowlist_value_type_tenant_id_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.egress_allowlist
    ADD CONSTRAINT egress_allowlist_value_type_tenant_id_key UNIQUE (value, type, tenant_id);


--
-- Name: fleet_blackboard fleet_blackboard_agent_id_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.fleet_blackboard
    ADD CONSTRAINT fleet_blackboard_agent_id_key UNIQUE (agent_id);


--
-- Name: fleet_blackboard_history fleet_blackboard_history_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.fleet_blackboard_history
    ADD CONSTRAINT fleet_blackboard_history_pkey PRIMARY KEY (id);


--
-- Name: fleet_blackboard fleet_blackboard_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.fleet_blackboard
    ADD CONSTRAINT fleet_blackboard_pkey PRIMARY KEY (id);


--
-- Name: gate_decision_counts gate_decision_counts_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.gate_decision_counts
    ADD CONSTRAINT gate_decision_counts_pkey PRIMARY KEY (gate, decision, reason);


--
-- Name: homoglyph_findings homoglyph_findings_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.homoglyph_findings
    ADD CONSTRAINT homoglyph_findings_pkey PRIMARY KEY (id);


--
-- Name: hook_audit_log hook_audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.hook_audit_log
    ADD CONSTRAINT hook_audit_log_pkey PRIMARY KEY (id);


--
-- Name: idea_box idea_box_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.idea_box
    ADD CONSTRAINT idea_box_pkey PRIMARY KEY (id);


--
-- Name: idea_comments idea_comments_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.idea_comments
    ADD CONSTRAINT idea_comments_pkey PRIMARY KEY (id);


--
-- Name: idea_status_log idea_status_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.idea_status_log
    ADD CONSTRAINT idea_status_log_pkey PRIMARY KEY (id);


--
-- Name: import_audit_log import_audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.import_audit_log
    ADD CONSTRAINT import_audit_log_pkey PRIMARY KEY (id);


--
-- Name: import_memories import_memories_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.import_memories
    ADD CONSTRAINT import_memories_pkey PRIMARY KEY (id);


--
-- Name: import_memories import_memories_source_id_file_path_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.import_memories
    ADD CONSTRAINT import_memories_source_id_file_path_key UNIQUE (source_id, file_path);


--
-- Name: import_sources import_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.import_sources
    ADD CONSTRAINT import_sources_pkey PRIMARY KEY (id);


--
-- Name: incoming_events incoming_events_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.incoming_events
    ADD CONSTRAINT incoming_events_pkey PRIMARY KEY (id);


--
-- Name: kanban_card_events kanban_card_events_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_card_events
    ADD CONSTRAINT kanban_card_events_pkey PRIMARY KEY (id);


--
-- Name: kanban_card_labels kanban_card_labels_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_card_labels
    ADD CONSTRAINT kanban_card_labels_pkey PRIMARY KEY (card_id, label_id);


--
-- Name: kanban_cards kanban_cards_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_cards
    ADD CONSTRAINT kanban_cards_pkey PRIMARY KEY (id);


--
-- Name: kanban_cards kanban_cards_seq_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_cards
    ADD CONSTRAINT kanban_cards_seq_key UNIQUE (seq);


--
-- Name: kanban_comments kanban_comments_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_comments
    ADD CONSTRAINT kanban_comments_pkey PRIMARY KEY (id);


--
-- Name: labels labels_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.labels
    ADD CONSTRAINT labels_pkey PRIMARY KEY (id);


--
-- Name: memories memories_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memories
    ADD CONSTRAINT memories_pkey PRIMARY KEY (id);


--
-- Name: memory_embeddings memory_embeddings_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_embeddings
    ADD CONSTRAINT memory_embeddings_pkey PRIMARY KEY (memory_id);


--
-- Name: memory_links memory_links_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_links
    ADD CONSTRAINT memory_links_pkey PRIMARY KEY (id);


--
-- Name: memory_links memory_links_src_id_dst_id_link_type_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_links
    ADD CONSTRAINT memory_links_src_id_dst_id_link_type_key UNIQUE (src_id, dst_id, link_type);


--
-- Name: memory_versions memory_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_versions
    ADD CONSTRAINT memory_versions_pkey PRIMARY KEY (id);


--
-- Name: model_profile_map model_profile_map_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.model_profile_map
    ADD CONSTRAINT model_profile_map_pkey PRIMARY KEY (profile_id);


--
-- Name: otel_logs_export_state otel_logs_export_state_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.otel_logs_export_state
    ADD CONSTRAINT otel_logs_export_state_pkey PRIMARY KEY (source);


--
-- Name: otel_logs_hash_salt otel_logs_hash_salt_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.otel_logs_hash_salt
    ADD CONSTRAINT otel_logs_hash_salt_pkey PRIMARY KEY (id);


--
-- Name: otel_metrics_export_state otel_metrics_export_state_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.otel_metrics_export_state
    ADD CONSTRAINT otel_metrics_export_state_pkey PRIMARY KEY (id);


--
-- Name: otel_spans otel_spans_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.otel_spans
    ADD CONSTRAINT otel_spans_pkey PRIMARY KEY (trace_id, span_id);


--
-- Name: partner_senders partner_senders_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.partner_senders
    ADD CONSTRAINT partner_senders_pkey PRIMARY KEY (sender_id, tenant_id);


--
-- Name: pending_channel_requests pending_channel_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.pending_channel_requests
    ADD CONSTRAINT pending_channel_requests_pkey PRIMARY KEY (id);


--
-- Name: pending_task_retries pending_task_retries_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.pending_task_retries
    ADD CONSTRAINT pending_task_retries_pkey PRIMARY KEY (id);


--
-- Name: pending_task_retries pending_task_retries_task_name_agent_name_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.pending_task_retries
    ADD CONSTRAINT pending_task_retries_task_name_agent_name_key UNIQUE (task_name, agent_name);


--
-- Name: poll_offset poll_offset_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.poll_offset
    ADD CONSTRAINT poll_offset_pkey PRIMARY KEY (source);


--
-- Name: rbac_shadow_log rbac_shadow_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.rbac_shadow_log
    ADD CONSTRAINT rbac_shadow_log_pkey PRIMARY KEY (id);


--
-- Name: restore_log restore_log_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.restore_log
    ADD CONSTRAINT restore_log_pkey PRIMARY KEY (id);


--
-- Name: scheduled_tasks scheduled_tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.scheduled_tasks
    ADD CONSTRAINT scheduled_tasks_pkey PRIMARY KEY (id);


--
-- Name: schedules schedules_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (id);


--
-- Name: schema_version schema_version_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.schema_version
    ADD CONSTRAINT schema_version_pkey PRIMARY KEY (version);


--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (chat_id);


--
-- Name: skill_files skill_files_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_files
    ADD CONSTRAINT skill_files_pkey PRIMARY KEY (skill_id, rel_path);


--
-- Name: skill_revision_files skill_revision_files_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_revision_files
    ADD CONSTRAINT skill_revision_files_pkey PRIMARY KEY (revision_id, rel_path);


--
-- Name: skill_revisions skill_revisions_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_revisions
    ADD CONSTRAINT skill_revisions_pkey PRIMARY KEY (id);


--
-- Name: skill_revisions skill_revisions_skill_id_seq_key; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_revisions
    ADD CONSTRAINT skill_revisions_skill_id_seq_key UNIQUE (skill_id, seq);


--
-- Name: skill_tenant_access skill_tenant_access_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_tenant_access
    ADD CONSTRAINT skill_tenant_access_pkey PRIMARY KEY (skill_id, tenant_id);


--
-- Name: skill_usage skill_usage_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_usage
    ADD CONSTRAINT skill_usage_pkey PRIMARY KEY (id);


--
-- Name: skills skills_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_pkey PRIMARY KEY (id);


--
-- Name: span_reads span_reads_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.span_reads
    ADD CONSTRAINT span_reads_pkey PRIMARY KEY (id);


--
-- Name: store_file_audit store_file_audit_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.store_file_audit
    ADD CONSTRAINT store_file_audit_pkey PRIMARY KEY (id);


--
-- Name: system_config system_config_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.system_config
    ADD CONSTRAINT system_config_pkey PRIMARY KEY (key);


--
-- Name: task_runs task_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.task_runs
    ADD CONSTRAINT task_runs_pkey PRIMARY KEY (id);


--
-- Name: tenant_agent_availability tenant_agent_availability_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.tenant_agent_availability
    ADD CONSTRAINT tenant_agent_availability_pkey PRIMARY KEY (tenant_id, agent_id);


--
-- Name: tenant_channel_bindings tenant_channel_bindings_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.tenant_channel_bindings
    ADD CONSTRAINT tenant_channel_bindings_pkey PRIMARY KEY (agent_id, channel, external_id);


--
-- Name: tenants tenants_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (id);


--
-- Name: token_usage_cursors token_usage_cursors_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.token_usage_cursors
    ADD CONSTRAINT token_usage_cursors_pkey PRIMARY KEY (file_path);


--
-- Name: token_usage_daily token_usage_daily_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.token_usage_daily
    ADD CONSTRAINT token_usage_daily_pkey PRIMARY KEY (day, agent, model, tenant_id);


--
-- Name: token_usage_monthly token_usage_monthly_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.token_usage_monthly
    ADD CONSTRAINT token_usage_monthly_pkey PRIMARY KEY (month, agent, model, tenant_id);


--
-- Name: token_usage token_usage_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.token_usage
    ADD CONSTRAINT token_usage_pkey PRIMARY KEY (id);


--
-- Name: token_usage_shadow token_usage_shadow_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.token_usage_shadow
    ADD CONSTRAINT token_usage_shadow_pkey PRIMARY KEY (day, category, method, route, caller, caller_source, client, target);


--
-- Name: vault_bindings vault_bindings_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.vault_bindings
    ADD CONSTRAINT vault_bindings_pkey PRIMARY KEY (vault_secret_id, env_var, tenant_id);


--
-- Name: vault_secret_acl vault_secret_acl_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.vault_secret_acl
    ADD CONSTRAINT vault_secret_acl_pkey PRIMARY KEY (vault_secret_id, tenant_id, grantee);


--
-- Name: vault_ssh_keys vault_ssh_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.vault_ssh_keys
    ADD CONSTRAINT vault_ssh_keys_pkey PRIMARY KEY (id);


--
-- Name: vault_ssh_servers vault_ssh_servers_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.vault_ssh_servers
    ADD CONSTRAINT vault_ssh_servers_pkey PRIMARY KEY (id);


--
-- Name: workspace_doc_embeddings workspace_doc_embeddings_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.workspace_doc_embeddings
    ADD CONSTRAINT workspace_doc_embeddings_pkey PRIMARY KEY (doc_id);


--
-- Name: workspace_docs workspace_docs_pkey; Type: CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.workspace_docs
    ADD CONSTRAINT workspace_docs_pkey PRIMARY KEY (id);


--
-- Name: artifacts_fts_gin; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX artifacts_fts_gin ON public.artifacts USING gin (fts);


--
-- Name: artifacts_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX artifacts_tenant ON public.artifacts USING btree (tenant_id);


--
-- Name: dashboard_users_username_key; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE UNIQUE INDEX dashboard_users_username_key ON public.dashboard_users USING btree (lower(username));


--
-- Name: idx_aal_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_aal_agent ON public.agent_audit_log USING btree (agent_id, created_at DESC);


--
-- Name: idx_aal_created; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_aal_created ON public.agent_audit_log USING btree (created_at DESC);


--
-- Name: idx_aal_entity; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_aal_entity ON public.agent_audit_log USING btree (entity, created_at DESC);


--
-- Name: idx_aap_last_heartbeat; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_aap_last_heartbeat ON public.agent_active_plans USING btree (last_heartbeat);


--
-- Name: idx_aap_plan_id; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_aap_plan_id ON public.agent_active_plans USING btree (plan_id);


--
-- Name: idx_agent_audit_log_trace; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_agent_audit_log_trace ON public.agent_audit_log USING btree (trace_id) WHERE (trace_id IS NOT NULL);


--
-- Name: idx_agent_messages_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_agent_messages_status ON public.agent_messages USING btree (status, to_agent);


--
-- Name: idx_agent_messages_thread; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_agent_messages_thread ON public.agent_messages USING btree (from_agent, to_agent, created_at);


--
-- Name: idx_agent_msg_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_agent_msg_tenant ON public.agent_messages USING btree (tenant_id, status, to_agent);


--
-- Name: idx_agent_settings_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_agent_settings_tenant ON public.agent_settings USING btree (tenant_id);


--
-- Name: idx_agent_state_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_agent_state_tenant ON public.agent_state USING btree (tenant_id);


--
-- Name: idx_api_tokens_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_api_tokens_agent ON public.api_tokens USING btree (agent_id, revoked_at);


--
-- Name: idx_api_tokens_hash; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_api_tokens_hash ON public.api_tokens USING btree (token_hash);


--
-- Name: idx_api_tokens_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_api_tokens_tenant ON public.api_tokens USING btree (tenant_id, role, revoked_at);


--
-- Name: idx_approval_events_approval; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_approval_events_approval ON public.approval_events USING btree (approval_id, created_at);


--
-- Name: idx_approvals_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_approvals_agent ON public.approvals USING btree (agent_id, requested_at);


--
-- Name: idx_approvals_category_hash; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_approvals_category_hash ON public.approvals USING btree (category, content_hash, status);


--
-- Name: idx_approvals_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_approvals_status ON public.approvals USING btree (status, requested_at);


--
-- Name: idx_approvals_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_approvals_tenant ON public.approvals USING btree (tenant_id, requested_at);


--
-- Name: idx_artifacts_agent_created; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_artifacts_agent_created ON public.artifacts USING btree (agent_id, created_at DESC);


--
-- Name: idx_artifacts_cloud_url; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_artifacts_cloud_url ON public.artifacts USING btree (cloud_url) WHERE (cloud_url IS NOT NULL);


--
-- Name: idx_artifacts_kind; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_artifacts_kind ON public.artifacts USING btree (kind);


--
-- Name: idx_auth_sessions_user; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_auth_sessions_user ON public.auth_sessions USING btree (user_id);


--
-- Name: idx_bg_tasks_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_bg_tasks_agent ON public.background_tasks USING btree (agent_id, status);


--
-- Name: idx_card_labels_label; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_card_labels_label ON public.kanban_card_labels USING btree (label_id);


--
-- Name: idx_channel_allowed_chats_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_channel_allowed_chats_agent ON public.channel_allowed_chats USING btree (agent_id, provider);


--
-- Name: idx_config_change_log_key; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_config_change_log_key ON public.config_change_log USING btree (key, created_at);


--
-- Name: idx_config_change_log_trace; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_config_change_log_trace ON public.config_change_log USING btree (trace_id) WHERE (trace_id IS NOT NULL);


--
-- Name: idx_convlog_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_convlog_agent ON public.conversation_log USING btree (agent_id, created_at);


--
-- Name: idx_cost_line_items_period; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_cost_line_items_period ON public.cost_line_items USING btree (charge_period_start, charge_period_end);


--
-- Name: idx_cost_line_items_source; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_cost_line_items_source ON public.cost_line_items USING btree (source_id);


--
-- Name: idx_daily_logs_date; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_daily_logs_date ON public.daily_logs USING btree (agent_id, date);


--
-- Name: idx_fb_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fb_agent ON public.fleet_blackboard USING btree (agent_id);


--
-- Name: idx_fb_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fb_status ON public.fleet_blackboard USING btree (status);


--
-- Name: idx_fb_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fb_tenant ON public.fleet_blackboard USING btree (tenant_id);


--
-- Name: idx_fb_updated; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fb_updated ON public.fleet_blackboard USING btree (updated_at DESC);


--
-- Name: idx_fbh_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fbh_agent ON public.fleet_blackboard_history USING btree (agent_id);


--
-- Name: idx_fbh_created; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fbh_created ON public.fleet_blackboard_history USING btree (created_at DESC);


--
-- Name: idx_fbh_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fbh_status ON public.fleet_blackboard_history USING btree (status);


--
-- Name: idx_fbh_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_fbh_tenant ON public.fleet_blackboard_history USING btree (tenant_id);


--
-- Name: idx_hook_audit_agent_id; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_hook_audit_agent_id ON public.hook_audit_log USING btree (agent_id, ts DESC);


--
-- Name: idx_hook_audit_log_trace; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_hook_audit_log_trace ON public.hook_audit_log USING btree (trace_id) WHERE (trace_id IS NOT NULL);


--
-- Name: idx_hook_audit_trigger_source; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_hook_audit_trigger_source ON public.hook_audit_log USING btree (trigger_source, ts DESC);


--
-- Name: idx_hook_audit_ts; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_hook_audit_ts ON public.hook_audit_log USING btree (ts DESC);


--
-- Name: idx_hook_audit_verdict; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_hook_audit_verdict ON public.hook_audit_log USING btree (verdict, ts DESC);


--
-- Name: idx_idea_box_category; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_idea_box_category ON public.idea_box USING btree (category);


--
-- Name: idx_idea_box_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_idea_box_status ON public.idea_box USING btree (status);


--
-- Name: idx_idea_box_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_idea_box_tenant ON public.idea_box USING btree (tenant_id);


--
-- Name: idx_idea_box_tenant_created; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_idea_box_tenant_created ON public.idea_box USING btree (tenant_id, created_at DESC);


--
-- Name: idx_idea_comments_idea; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_idea_comments_idea ON public.idea_comments USING btree (idea_id);


--
-- Name: idx_idea_status_log_idea; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_idea_status_log_idea ON public.idea_status_log USING btree (idea_id, created_at);


--
-- Name: idx_import_audit_source; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_import_audit_source ON public.import_audit_log USING btree (source_id, run_at DESC);


--
-- Name: idx_import_audit_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_import_audit_tenant ON public.import_audit_log USING btree (tenant_id, run_at DESC);


--
-- Name: idx_import_mem_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_import_mem_tenant ON public.import_memories USING btree (tenant_id, source_id);


--
-- Name: idx_import_memories_hash; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_import_memories_hash ON public.import_memories USING btree (content_hash);


--
-- Name: idx_import_memories_source; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_import_memories_source ON public.import_memories USING btree (source_id);


--
-- Name: idx_import_shadow; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_import_shadow ON public.import_memories USING btree (memory_shadow_id);


--
-- Name: idx_import_sources_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_import_sources_tenant ON public.import_sources USING btree (tenant_id);


--
-- Name: idx_incoming_events_source_update; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE UNIQUE INDEX idx_incoming_events_source_update ON public.incoming_events USING btree (source, update_id);


--
-- Name: idx_incoming_events_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_incoming_events_status ON public.incoming_events USING btree (status, created_at);


--
-- Name: idx_kanban_comments_card; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_kanban_comments_card ON public.kanban_comments USING btree (card_id);


--
-- Name: idx_kanban_events_card; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_kanban_events_card ON public.kanban_card_events USING btree (card_id, created_at);


--
-- Name: idx_kanban_parent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_kanban_parent ON public.kanban_cards USING btree (parent_id);


--
-- Name: idx_kanban_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_kanban_status ON public.kanban_cards USING btree (status, archived_at);


--
-- Name: idx_kanban_status_sort; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_kanban_status_sort ON public.kanban_cards USING btree (status, sort_order, created_at DESC) WHERE (archived_at IS NULL);


--
-- Name: idx_kanban_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_kanban_tenant ON public.kanban_cards USING btree (tenant_id, status, archived_at);


--
-- Name: idx_memories_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_memories_agent ON public.memories USING btree (agent_id, category);


--
-- Name: idx_memories_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_memories_tenant ON public.memories USING btree (tenant_id, agent_id, category);


--
-- Name: idx_memory_links_dst; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_memory_links_dst ON public.memory_links USING btree (dst_id, weight DESC);


--
-- Name: idx_memory_links_src; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_memory_links_src ON public.memory_links USING btree (src_id, weight DESC);


--
-- Name: idx_memory_links_traversed; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_memory_links_traversed ON public.memory_links USING btree (last_traversed_at);


--
-- Name: idx_memory_versions_memory; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_memory_versions_memory ON public.memory_versions USING btree (memory_id, changed_at DESC);


--
-- Name: idx_otel_spans_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_otel_spans_agent ON public.otel_spans USING btree (agent_id, start_ms);


--
-- Name: idx_otel_spans_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_otel_spans_tenant ON public.otel_spans USING btree (tenant_id, start_ms);


--
-- Name: idx_otel_spans_trace; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_otel_spans_trace ON public.otel_spans USING btree (trace_id, start_ms);


--
-- Name: idx_otel_spans_unexported; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_otel_spans_unexported ON public.otel_spans USING btree (end_ms) WHERE (exported_at IS NULL);


--
-- Name: idx_pcr_agent_channel; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE UNIQUE INDEX idx_pcr_agent_channel ON public.pending_channel_requests USING btree (agent, channel_id) WHERE (status = 'pending'::text);


--
-- Name: idx_pending_retries_first_attempt; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_pending_retries_first_attempt ON public.pending_task_retries USING btree (first_attempt);


--
-- Name: idx_ps_sender; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_ps_sender ON public.partner_senders USING btree (sender_id);


--
-- Name: idx_ps_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_ps_tenant ON public.partner_senders USING btree (tenant_id);


--
-- Name: idx_rbac_shadow_log_decision_ts; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_rbac_shadow_log_decision_ts ON public.rbac_shadow_log USING btree (decision, ts);


--
-- Name: idx_rbac_shadow_log_ts; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_rbac_shadow_log_ts ON public.rbac_shadow_log USING btree (ts);


--
-- Name: idx_rl_restored; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_rl_restored ON public.restore_log USING btree (restored_at DESC);


--
-- Name: idx_schedules_status; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_schedules_status ON public.schedules USING btree (status);


--
-- Name: idx_skill_revisions_pending; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_skill_revisions_pending ON public.skill_revisions USING btree (status, skill_id);


--
-- Name: idx_skill_revisions_tenant_created; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_skill_revisions_tenant_created ON public.skill_revisions USING btree (tenant_id, created_at);


--
-- Name: idx_skill_usage_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_skill_usage_agent ON public.skill_usage USING btree (agent_id, created_at);


--
-- Name: idx_skill_usage_skill; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_skill_usage_skill ON public.skill_usage USING btree (skill_name, created_at);


--
-- Name: idx_skills_global; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_skills_global ON public.skills USING btree (is_global) WHERE (is_global = 1);


--
-- Name: idx_skills_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_skills_tenant ON public.skills USING btree (tenant_id, name);


--
-- Name: idx_span_reads_agent_memory; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_span_reads_agent_memory ON public.span_reads USING btree (agent_id, memory_id, read_at DESC);


--
-- Name: idx_span_reads_memory; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_span_reads_memory ON public.span_reads USING btree (memory_id, read_at DESC);


--
-- Name: idx_sta_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_sta_tenant ON public.skill_tenant_access USING btree (tenant_id);


--
-- Name: idx_store_file_audit_ts; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_store_file_audit_ts ON public.store_file_audit USING btree (created_at);


--
-- Name: idx_task_runs_ts; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_task_runs_ts ON public.task_runs USING btree (ts);


--
-- Name: idx_tasks_status_next; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_tasks_status_next ON public.scheduled_tasks USING btree (status, next_run);


--
-- Name: idx_tcb_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_tcb_tenant ON public.tenant_channel_bindings USING btree (tenant_id);


--
-- Name: idx_token_usage_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_token_usage_agent ON public.token_usage USING btree (agent);


--
-- Name: idx_token_usage_agent_ts; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_token_usage_agent_ts ON public.token_usage USING btree (agent, "timestamp");


--
-- Name: idx_token_usage_dedup; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE UNIQUE INDEX idx_token_usage_dedup ON public.token_usage USING btree (agent, session_id, "timestamp", input_tokens, output_tokens);


--
-- Name: idx_token_usage_shadow_day; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_token_usage_shadow_day ON public.token_usage_shadow USING btree (day);


--
-- Name: idx_token_usage_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_token_usage_tenant ON public.token_usage USING btree (tenant_id, "timestamp");


--
-- Name: idx_token_usage_ts; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_token_usage_ts ON public.token_usage USING btree ("timestamp");


--
-- Name: idx_vault_ssh_keys_label; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_vault_ssh_keys_label ON public.vault_ssh_keys USING btree (label);


--
-- Name: idx_vault_ssh_keys_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_vault_ssh_keys_tenant ON public.vault_ssh_keys USING btree (tenant_id);


--
-- Name: idx_vault_ssh_servers_key; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_vault_ssh_servers_key ON public.vault_ssh_servers USING btree (ssh_key_id);


--
-- Name: idx_vault_ssh_servers_name; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_vault_ssh_servers_name ON public.vault_ssh_servers USING btree (name);


--
-- Name: idx_vault_ssh_servers_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_vault_ssh_servers_tenant ON public.vault_ssh_servers USING btree (tenant_id);


--
-- Name: idx_workspace_docs_tenant_created; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX idx_workspace_docs_tenant_created ON public.workspace_docs USING btree (tenant_id, created_at DESC);


--
-- Name: memories_fts_gin; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX memories_fts_gin ON public.memories USING gin (fts);


--
-- Name: schedules_agent; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX schedules_agent ON public.schedules USING btree (agent);


--
-- Name: schedules_enabled; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX schedules_enabled ON public.schedules USING btree (enabled);


--
-- Name: schedules_tenant_id; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX schedules_tenant_id ON public.schedules USING btree (tenant_id);


--
-- Name: workspace_docs_agent_key; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE UNIQUE INDEX workspace_docs_agent_key ON public.workspace_docs USING btree (agent_id, doc_key) WHERE (doc_key IS NOT NULL);


--
-- Name: workspace_docs_agent_tenant; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX workspace_docs_agent_tenant ON public.workspace_docs USING btree (agent_id, tenant_id, type);


--
-- Name: workspace_docs_fts_gin; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX workspace_docs_fts_gin ON public.workspace_docs USING gin (fts);


--
-- Name: workspace_docs_task_ref; Type: INDEX; Schema: public; Owner: fleet_owner
--

CREATE INDEX workspace_docs_task_ref ON public.workspace_docs USING btree (task_ref) WHERE (task_ref IS NOT NULL);


--
-- Name: agent_messages agent_messages_delivered_needs_ts; Type: TRIGGER; Schema: public; Owner: fleet_owner
--

CREATE TRIGGER agent_messages_delivered_needs_ts BEFORE UPDATE OF status ON public.agent_messages FOR EACH ROW EXECUTE FUNCTION public.fleet_agent_messages_delivered_needs_ts();


--
-- Name: approvals approvals_decision_guard; Type: TRIGGER; Schema: public; Owner: fleet_owner
--

CREATE TRIGGER approvals_decision_guard BEFORE UPDATE ON public.approvals FOR EACH ROW EXECUTE FUNCTION public.approvals_decision_guard();


--
-- Name: artifacts artifacts_updated_at; Type: TRIGGER; Schema: public; Owner: fleet_owner
--

CREATE TRIGGER artifacts_updated_at BEFORE UPDATE ON public.artifacts FOR EACH ROW EXECUTE FUNCTION public.fleet_artifacts_updated_at();


--
-- Name: kanban_cards homoglyph_kanban_cards_ai; Type: TRIGGER; Schema: public; Owner: fleet_owner
--

CREATE TRIGGER homoglyph_kanban_cards_ai AFTER INSERT ON public.kanban_cards FOR EACH ROW EXECUTE FUNCTION public.fleet_homoglyph_kanban_cards_ai();


--
-- Name: kanban_comments homoglyph_kanban_comments_ai; Type: TRIGGER; Schema: public; Owner: fleet_owner
--

CREATE TRIGGER homoglyph_kanban_comments_ai AFTER INSERT ON public.kanban_comments FOR EACH ROW EXECUTE FUNCTION public.fleet_homoglyph_kanban_comments_ai();


--
-- Name: kanban_cards kanban_cards_status_bumps_updated_at; Type: TRIGGER; Schema: public; Owner: fleet_owner
--

CREATE TRIGGER kanban_cards_status_bumps_updated_at BEFORE UPDATE OF status ON public.kanban_cards FOR EACH ROW EXECUTE FUNCTION public.fleet_kanban_cards_status_bumps_updated_at();


--
-- Name: agent_active_plans agent_active_plans_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.agent_active_plans
    ADD CONSTRAINT agent_active_plans_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.claude_plans_registry(id);


--
-- Name: api_tokens api_tokens_rotated_from_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_rotated_from_fkey FOREIGN KEY (rotated_from) REFERENCES public.api_tokens(id);


--
-- Name: artifact_embeddings artifact_embeddings_artifact_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.artifact_embeddings
    ADD CONSTRAINT artifact_embeddings_artifact_id_fkey FOREIGN KEY (artifact_id) REFERENCES public.artifacts(id) ON DELETE CASCADE;


--
-- Name: cost_line_items cost_line_items_source_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.cost_line_items
    ADD CONSTRAINT cost_line_items_source_id_fkey FOREIGN KEY (source_id) REFERENCES public.cost_sources(id);


--
-- Name: device_keys device_keys_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.device_keys
    ADD CONSTRAINT device_keys_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: idea_comments idea_comments_idea_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.idea_comments
    ADD CONSTRAINT idea_comments_idea_id_fkey FOREIGN KEY (idea_id) REFERENCES public.idea_box(id) ON DELETE CASCADE;


--
-- Name: idea_status_log idea_status_log_idea_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.idea_status_log
    ADD CONSTRAINT idea_status_log_idea_id_fkey FOREIGN KEY (idea_id) REFERENCES public.idea_box(id) ON DELETE CASCADE;


--
-- Name: import_audit_log import_audit_log_source_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.import_audit_log
    ADD CONSTRAINT import_audit_log_source_id_fkey FOREIGN KEY (source_id) REFERENCES public.import_sources(id) ON DELETE CASCADE;


--
-- Name: import_memories import_memories_memory_shadow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.import_memories
    ADD CONSTRAINT import_memories_memory_shadow_id_fkey FOREIGN KEY (memory_shadow_id) REFERENCES public.memories(id);


--
-- Name: import_memories import_memories_source_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.import_memories
    ADD CONSTRAINT import_memories_source_id_fkey FOREIGN KEY (source_id) REFERENCES public.import_sources(id) ON DELETE CASCADE;


--
-- Name: kanban_card_events kanban_card_events_card_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_card_events
    ADD CONSTRAINT kanban_card_events_card_id_fkey FOREIGN KEY (card_id) REFERENCES public.kanban_cards(id) ON DELETE CASCADE;


--
-- Name: kanban_card_labels kanban_card_labels_card_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_card_labels
    ADD CONSTRAINT kanban_card_labels_card_id_fkey FOREIGN KEY (card_id) REFERENCES public.kanban_cards(id) ON DELETE CASCADE;


--
-- Name: kanban_cards kanban_cards_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_cards
    ADD CONSTRAINT kanban_cards_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.kanban_cards(id);


--
-- Name: kanban_comments kanban_comments_card_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.kanban_comments
    ADD CONSTRAINT kanban_comments_card_id_fkey FOREIGN KEY (card_id) REFERENCES public.kanban_cards(id) ON DELETE CASCADE;


--
-- Name: memory_embeddings memory_embeddings_memory_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_embeddings
    ADD CONSTRAINT memory_embeddings_memory_id_fkey FOREIGN KEY (memory_id) REFERENCES public.memories(id) ON DELETE CASCADE;


--
-- Name: memory_links memory_links_dst_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_links
    ADD CONSTRAINT memory_links_dst_id_fkey FOREIGN KEY (dst_id) REFERENCES public.memories(id) ON DELETE CASCADE;


--
-- Name: memory_links memory_links_src_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_links
    ADD CONSTRAINT memory_links_src_id_fkey FOREIGN KEY (src_id) REFERENCES public.memories(id) ON DELETE CASCADE;


--
-- Name: memory_versions memory_versions_memory_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.memory_versions
    ADD CONSTRAINT memory_versions_memory_id_fkey FOREIGN KEY (memory_id) REFERENCES public.memories(id) ON DELETE CASCADE;


--
-- Name: skill_files skill_files_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_files
    ADD CONSTRAINT skill_files_skill_id_fkey FOREIGN KEY (skill_id) REFERENCES public.skills(id) ON DELETE CASCADE;


--
-- Name: skill_revision_files skill_revision_files_revision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_revision_files
    ADD CONSTRAINT skill_revision_files_revision_id_fkey FOREIGN KEY (revision_id) REFERENCES public.skill_revisions(id) ON DELETE CASCADE;


--
-- Name: skill_tenant_access skill_tenant_access_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.skill_tenant_access
    ADD CONSTRAINT skill_tenant_access_skill_id_fkey FOREIGN KEY (skill_id) REFERENCES public.skills(id) ON DELETE CASCADE;


--
-- Name: span_reads span_reads_memory_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.span_reads
    ADD CONSTRAINT span_reads_memory_id_fkey FOREIGN KEY (memory_id) REFERENCES public.memories(id) ON DELETE CASCADE;


--
-- Name: tenant_agent_availability tenant_agent_availability_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.tenant_agent_availability
    ADD CONSTRAINT tenant_agent_availability_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: tenant_channel_bindings tenant_channel_bindings_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.tenant_channel_bindings
    ADD CONSTRAINT tenant_channel_bindings_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: vault_ssh_servers vault_ssh_servers_ssh_key_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.vault_ssh_servers
    ADD CONSTRAINT vault_ssh_servers_ssh_key_id_fkey FOREIGN KEY (ssh_key_id) REFERENCES public.vault_ssh_keys(id);


--
-- Name: workspace_doc_embeddings workspace_doc_embeddings_doc_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: fleet_owner
--

ALTER TABLE ONLY public.workspace_doc_embeddings
    ADD CONSTRAINT workspace_doc_embeddings_doc_id_fkey FOREIGN KEY (doc_id) REFERENCES public.workspace_docs(id) ON DELETE CASCADE;


--
-- Name: agent_active_plans; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_active_plans ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_audit_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_audit_log ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_blackboard_tier; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_blackboard_tier ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_inflight_turns; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_inflight_turns ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_messages; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_messages ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_settings; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_state; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_state ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_tenant_context; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.agent_tenant_context ENABLE ROW LEVEL SECURITY;

--
-- Name: api_tokens; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.api_tokens ENABLE ROW LEVEL SECURITY;

--
-- Name: api_tokens api_tokens_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY api_tokens_delete ON public.api_tokens FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (role <> 'admin'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: api_tokens api_tokens_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY api_tokens_insert ON public.api_tokens FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (role <> 'admin'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: api_tokens api_tokens_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY api_tokens_select ON public.api_tokens FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: api_tokens api_tokens_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY api_tokens_update ON public.api_tokens FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (role <> 'admin'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (role <> 'admin'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: homoglyph_findings append_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY append_only ON public.homoglyph_findings FOR INSERT WITH CHECK (true);


--
-- Name: approval_events; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.approval_events ENABLE ROW LEVEL SECURITY;

--
-- Name: approvals; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.approvals ENABLE ROW LEVEL SECURITY;

--
-- Name: approvals approvals_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY approvals_delete ON public.approvals FOR DELETE USING (( SELECT app.privileged() AS privileged));


--
-- Name: approvals approvals_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY approvals_insert ON public.approvals FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (status = 'pending'::text) AND (resolved_by IS NULL) AND (resolved_via IS NULL) AND (resolved_at IS NULL) AND (consumed_at IS NULL) AND (consumed_by IS NULL) AND (consumed_ref IS NULL) AND (used_at IS NULL) AND (used_ref IS NULL)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: approvals approvals_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY approvals_select ON public.approvals FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: approvals approvals_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY approvals_update ON public.approvals FOR UPDATE USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: artifact_embeddings; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.artifact_embeddings ENABLE ROW LEVEL SECURITY;

--
-- Name: artifacts; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.artifacts ENABLE ROW LEVEL SECURITY;

--
-- Name: auth_sessions; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: autonomy_categories; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.autonomy_categories ENABLE ROW LEVEL SECURITY;

--
-- Name: background_tasks; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.background_tasks ENABLE ROW LEVEL SECURITY;

--
-- Name: channel_allowed_chats; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.channel_allowed_chats ENABLE ROW LEVEL SECURITY;

--
-- Name: channel_allowed_chats channel_allowed_chats_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY channel_allowed_chats_delete ON public.channel_allowed_chats FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: channel_allowed_chats channel_allowed_chats_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY channel_allowed_chats_insert ON public.channel_allowed_chats FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: channel_allowed_chats channel_allowed_chats_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY channel_allowed_chats_select ON public.channel_allowed_chats FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: channel_allowed_chats channel_allowed_chats_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY channel_allowed_chats_update ON public.channel_allowed_chats FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: channel_credential_baseline; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.channel_credential_baseline ENABLE ROW LEVEL SECURITY;

--
-- Name: claude_plans_registry; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.claude_plans_registry ENABLE ROW LEVEL SECURITY;

--
-- Name: config_change_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.config_change_log ENABLE ROW LEVEL SECURITY;

--
-- Name: conversation_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.conversation_log ENABLE ROW LEVEL SECURITY;

--
-- Name: cost_budgets; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.cost_budgets ENABLE ROW LEVEL SECURITY;

--
-- Name: cost_budgets cost_budgets_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY cost_budgets_delete ON public.cost_budgets FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: cost_budgets cost_budgets_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY cost_budgets_insert ON public.cost_budgets FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: cost_budgets cost_budgets_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY cost_budgets_select ON public.cost_budgets FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: cost_budgets cost_budgets_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY cost_budgets_update ON public.cost_budgets FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: cost_line_items; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.cost_line_items ENABLE ROW LEVEL SECURITY;

--
-- Name: cost_sources; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.cost_sources ENABLE ROW LEVEL SECURITY;

--
-- Name: daily_logs; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.daily_logs ENABLE ROW LEVEL SECURITY;

--
-- Name: dashboard_users; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.dashboard_users ENABLE ROW LEVEL SECURITY;

--
-- Name: device_keys; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.device_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: device_keys device_keys_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY device_keys_delete ON public.device_keys FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: device_keys device_keys_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY device_keys_insert ON public.device_keys FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: device_keys device_keys_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY device_keys_select ON public.device_keys FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: device_keys device_keys_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY device_keys_update ON public.device_keys FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: egress_allowlist; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.egress_allowlist ENABLE ROW LEVEL SECURITY;

--
-- Name: egress_allowlist egress_allowlist_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY egress_allowlist_delete ON public.egress_allowlist FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: egress_allowlist egress_allowlist_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY egress_allowlist_insert ON public.egress_allowlist FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: egress_allowlist egress_allowlist_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY egress_allowlist_select ON public.egress_allowlist FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: egress_allowlist egress_allowlist_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY egress_allowlist_update ON public.egress_allowlist FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: fleet_blackboard; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.fleet_blackboard ENABLE ROW LEVEL SECURITY;

--
-- Name: fleet_blackboard_history; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.fleet_blackboard_history ENABLE ROW LEVEL SECURITY;

--
-- Name: gate_decision_counts; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.gate_decision_counts ENABLE ROW LEVEL SECURITY;

--
-- Name: skills global_or_granted; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY global_or_granted ON public.skills FOR SELECT USING (((is_global = 1) OR (EXISTS ( SELECT 1
   FROM public.skill_tenant_access a
  WHERE ((a.skill_id = skills.id) AND (a.tenant_id = ( SELECT app.tenant() AS tenant)))))));


--
-- Name: homoglyph_findings; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.homoglyph_findings ENABLE ROW LEVEL SECURITY;

--
-- Name: hook_audit_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.hook_audit_log ENABLE ROW LEVEL SECURITY;

--
-- Name: idea_box; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.idea_box ENABLE ROW LEVEL SECURITY;

--
-- Name: idea_comments; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.idea_comments ENABLE ROW LEVEL SECURITY;

--
-- Name: idea_status_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.idea_status_log ENABLE ROW LEVEL SECURITY;

--
-- Name: import_audit_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.import_audit_log ENABLE ROW LEVEL SECURITY;

--
-- Name: import_memories; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.import_memories ENABLE ROW LEVEL SECURITY;

--
-- Name: import_sources; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.import_sources ENABLE ROW LEVEL SECURITY;

--
-- Name: incoming_events; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.incoming_events ENABLE ROW LEVEL SECURITY;

--
-- Name: kanban_card_events; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.kanban_card_events ENABLE ROW LEVEL SECURITY;

--
-- Name: kanban_card_labels; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.kanban_card_labels ENABLE ROW LEVEL SECURITY;

--
-- Name: kanban_cards; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.kanban_cards ENABLE ROW LEVEL SECURITY;

--
-- Name: kanban_comments; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.kanban_comments ENABLE ROW LEVEL SECURITY;

--
-- Name: labels; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.labels ENABLE ROW LEVEL SECURITY;

--
-- Name: memories; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.memories ENABLE ROW LEVEL SECURITY;

--
-- Name: memory_embeddings; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.memory_embeddings ENABLE ROW LEVEL SECURITY;

--
-- Name: memory_links; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.memory_links ENABLE ROW LEVEL SECURITY;

--
-- Name: memory_versions; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.memory_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: model_profile_map; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.model_profile_map ENABLE ROW LEVEL SECURITY;

--
-- Name: otel_logs_export_state; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.otel_logs_export_state ENABLE ROW LEVEL SECURITY;

--
-- Name: otel_logs_hash_salt; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.otel_logs_hash_salt ENABLE ROW LEVEL SECURITY;

--
-- Name: otel_metrics_export_state; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.otel_metrics_export_state ENABLE ROW LEVEL SECURITY;

--
-- Name: otel_spans; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.otel_spans ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_tenant_access own_grants; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY own_grants ON public.skill_tenant_access FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: dashboard_users own_row; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY own_row ON public.dashboard_users FOR SELECT USING ((id = ( SELECT app.user_id() AS user_id)));


--
-- Name: auth_sessions own_session; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY own_session ON public.auth_sessions USING ((( SELECT app.privileged() AS privileged) OR (user_id = ( SELECT app.user_id() AS user_id)))) WITH CHECK ((( SELECT app.privileged() AS privileged) OR (user_id = ( SELECT app.user_id() AS user_id))));


--
-- Name: tenants own_tenant; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY own_tenant ON public.tenants FOR SELECT USING (((id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: skill_files own_tenant_skill; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY own_tenant_skill ON public.skill_files USING ((EXISTS ( SELECT 1
   FROM public.skills s
  WHERE ((s.id = skill_files.skill_id) AND (((s.tenant_id = ( SELECT app.tenant() AS tenant)) AND (s.is_global = 0)) OR ( SELECT app.privileged() AS privileged)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.skills s
  WHERE ((s.id = skill_files.skill_id) AND (((s.tenant_id = ( SELECT app.tenant() AS tenant)) AND (s.is_global = 0)) OR ( SELECT app.privileged() AS privileged))))));


--
-- Name: partner_senders; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.partner_senders ENABLE ROW LEVEL SECURITY;

--
-- Name: partner_senders partner_senders_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY partner_senders_delete ON public.partner_senders FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: partner_senders partner_senders_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY partner_senders_insert ON public.partner_senders FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: partner_senders partner_senders_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY partner_senders_select ON public.partner_senders FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: partner_senders partner_senders_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY partner_senders_update ON public.partner_senders FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: pending_channel_requests; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.pending_channel_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: pending_task_retries; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.pending_task_retries ENABLE ROW LEVEL SECURITY;

--
-- Name: poll_offset; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.poll_offset ENABLE ROW LEVEL SECURITY;

--
-- Name: homoglyph_findings privileged_all; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_all ON public.homoglyph_findings USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: agent_active_plans privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.agent_active_plans USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: config_change_log privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.config_change_log USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: gate_decision_counts privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.gate_decision_counts USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: incoming_events privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.incoming_events USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: otel_logs_export_state privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.otel_logs_export_state USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: otel_logs_hash_salt privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.otel_logs_hash_salt USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: otel_metrics_export_state privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.otel_metrics_export_state USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: pending_channel_requests privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.pending_channel_requests USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: pending_task_retries privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.pending_task_retries USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: poll_offset privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.poll_offset USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: restore_log privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.restore_log USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: scheduled_tasks privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.scheduled_tasks USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: sessions privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.sessions USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: system_config privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.system_config USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: token_usage_cursors privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.token_usage_cursors USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: token_usage_shadow privileged_only; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_only ON public.token_usage_shadow USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: agent_blackboard_tier privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.agent_blackboard_tier USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: autonomy_categories privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.autonomy_categories USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: claude_plans_registry privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.claude_plans_registry USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: cost_sources privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.cost_sources USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: model_profile_map privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.model_profile_map USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: schema_version privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.schema_version USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: skill_tenant_access privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.skill_tenant_access USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: tenants privileged_write; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY privileged_write ON public.tenants USING (( SELECT app.privileged() AS privileged)) WITH CHECK (( SELECT app.privileged() AS privileged));


--
-- Name: rbac_shadow_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.rbac_shadow_log ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_blackboard_tier read_all; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY read_all ON public.agent_blackboard_tier FOR SELECT USING (true);


--
-- Name: autonomy_categories read_all; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY read_all ON public.autonomy_categories FOR SELECT USING (true);


--
-- Name: claude_plans_registry read_all; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY read_all ON public.claude_plans_registry FOR SELECT USING (true);


--
-- Name: cost_sources read_all; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY read_all ON public.cost_sources FOR SELECT USING (true);


--
-- Name: model_profile_map read_all; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY read_all ON public.model_profile_map FOR SELECT USING (true);


--
-- Name: schema_version read_all; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY read_all ON public.schema_version FOR SELECT USING (true);


--
-- Name: restore_log; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.restore_log ENABLE ROW LEVEL SECURITY;

--
-- Name: scheduled_tasks; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.scheduled_tasks ENABLE ROW LEVEL SECURITY;

--
-- Name: schedules; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.schedules ENABLE ROW LEVEL SECURITY;

--
-- Name: schema_version; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.schema_version ENABLE ROW LEVEL SECURITY;

--
-- Name: sessions; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_files; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skill_files ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_revision_files; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skill_revision_files ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_revisions; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skill_revisions ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_tenant_access; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skill_tenant_access ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_usage; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skill_usage ENABLE ROW LEVEL SECURITY;

--
-- Name: skills; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.skills ENABLE ROW LEVEL SECURITY;

--
-- Name: span_reads; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.span_reads ENABLE ROW LEVEL SECURITY;

--
-- Name: store_file_audit; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.store_file_audit ENABLE ROW LEVEL SECURITY;

--
-- Name: system_config; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.system_config ENABLE ROW LEVEL SECURITY;

--
-- Name: task_runs; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.task_runs ENABLE ROW LEVEL SECURITY;

--
-- Name: tenant_agent_availability; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.tenant_agent_availability ENABLE ROW LEVEL SECURITY;

--
-- Name: tenant_channel_bindings; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.tenant_channel_bindings ENABLE ROW LEVEL SECURITY;

--
-- Name: tenant_channel_bindings tenant_channel_bindings_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_channel_bindings_delete ON public.tenant_channel_bindings FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: tenant_channel_bindings tenant_channel_bindings_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_channel_bindings_insert ON public.tenant_channel_bindings FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: tenant_channel_bindings tenant_channel_bindings_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_channel_bindings_select ON public.tenant_channel_bindings FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: tenant_channel_bindings tenant_channel_bindings_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_channel_bindings_update ON public.tenant_channel_bindings FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: agent_audit_log tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.agent_audit_log USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: agent_inflight_turns tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.agent_inflight_turns USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: agent_messages tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.agent_messages USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: agent_settings tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.agent_settings USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: agent_state tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.agent_state USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: agent_tenant_context tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.agent_tenant_context USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: approval_events tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.approval_events USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: artifacts tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.artifacts USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: background_tasks tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.background_tasks USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: channel_credential_baseline tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.channel_credential_baseline USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: conversation_log tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.conversation_log USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: cost_line_items tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.cost_line_items USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: daily_logs tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.daily_logs USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: dashboard_users tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.dashboard_users USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (role <> 'admin'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (role <> 'admin'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: fleet_blackboard tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.fleet_blackboard USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: fleet_blackboard_history tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.fleet_blackboard_history USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: hook_audit_log tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.hook_audit_log USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: idea_box tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.idea_box USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: import_audit_log tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.import_audit_log USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: import_memories tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.import_memories USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: import_sources tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.import_sources USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: kanban_cards tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.kanban_cards USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: labels tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.labels USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: memories tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.memories USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: otel_spans tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.otel_spans USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: rbac_shadow_log tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.rbac_shadow_log USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: schedules tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.schedules USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: skill_revisions tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.skill_revisions USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (NOT (EXISTS ( SELECT 1
   FROM public.skills s
  WHERE ((s.id = skill_revisions.skill_id) AND (s.is_global = 1)))))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (NOT (EXISTS ( SELECT 1
   FROM public.skills s
  WHERE ((s.id = skill_revisions.skill_id) AND (s.is_global = 1)))))) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: skill_usage tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.skill_usage USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: skills tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.skills USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (is_global = 0)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (is_global = 0)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: store_file_audit tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.store_file_audit USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: task_runs tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.task_runs USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: tenant_agent_availability tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.tenant_agent_availability USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: token_usage tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.token_usage USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: token_usage_daily tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.token_usage_daily USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: token_usage_monthly tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.token_usage_monthly USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_ssh_keys tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.vault_ssh_keys USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_ssh_servers tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.vault_ssh_servers USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: workspace_docs tenant_isolation; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY tenant_isolation ON public.workspace_docs USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: tenants; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

--
-- Name: token_usage; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.token_usage ENABLE ROW LEVEL SECURITY;

--
-- Name: token_usage_cursors; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.token_usage_cursors ENABLE ROW LEVEL SECURITY;

--
-- Name: token_usage_daily; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.token_usage_daily ENABLE ROW LEVEL SECURITY;

--
-- Name: token_usage_monthly; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.token_usage_monthly ENABLE ROW LEVEL SECURITY;

--
-- Name: token_usage_shadow; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.token_usage_shadow ENABLE ROW LEVEL SECURITY;

--
-- Name: vault_bindings; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.vault_bindings ENABLE ROW LEVEL SECURITY;

--
-- Name: vault_bindings vault_bindings_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_bindings_delete ON public.vault_bindings FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_bindings vault_bindings_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_bindings_insert ON public.vault_bindings FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_bindings vault_bindings_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_bindings_select ON public.vault_bindings FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_bindings vault_bindings_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_bindings_update ON public.vault_bindings FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_secret_acl; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.vault_secret_acl ENABLE ROW LEVEL SECURITY;

--
-- Name: vault_secret_acl vault_secret_acl_delete; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_secret_acl_delete ON public.vault_secret_acl FOR DELETE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_secret_acl vault_secret_acl_insert; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_secret_acl_insert ON public.vault_secret_acl FOR INSERT WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_secret_acl vault_secret_acl_select; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_secret_acl_select ON public.vault_secret_acl FOR SELECT USING (((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_secret_acl vault_secret_acl_update; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY vault_secret_acl_update ON public.vault_secret_acl FOR UPDATE USING ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((((tenant_id = ( SELECT app.tenant() AS tenant)) AND (( SELECT app.role() AS role) IS DISTINCT FROM 'agent'::text)) OR ( SELECT app.privileged() AS privileged)));


--
-- Name: vault_ssh_keys; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.vault_ssh_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: vault_ssh_servers; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.vault_ssh_servers ENABLE ROW LEVEL SECURITY;

--
-- Name: artifact_embeddings via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.artifact_embeddings USING (((EXISTS ( SELECT 1
   FROM public.artifacts p
  WHERE (p.id = artifact_embeddings.artifact_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.artifacts p
  WHERE (p.id = artifact_embeddings.artifact_id))));


--
-- Name: idea_comments via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.idea_comments USING (((EXISTS ( SELECT 1
   FROM public.idea_box p
  WHERE (p.id = idea_comments.idea_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.idea_box p
  WHERE (p.id = idea_comments.idea_id))));


--
-- Name: idea_status_log via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.idea_status_log USING (((EXISTS ( SELECT 1
   FROM public.idea_box p
  WHERE (p.id = idea_status_log.idea_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.idea_box p
  WHERE (p.id = idea_status_log.idea_id))));


--
-- Name: kanban_card_events via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.kanban_card_events USING (((EXISTS ( SELECT 1
   FROM public.kanban_cards p
  WHERE (p.id = kanban_card_events.card_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.kanban_cards p
  WHERE (p.id = kanban_card_events.card_id))));


--
-- Name: kanban_card_labels via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.kanban_card_labels USING (((EXISTS ( SELECT 1
   FROM public.kanban_cards p
  WHERE (p.id = kanban_card_labels.card_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.kanban_cards p
  WHERE (p.id = kanban_card_labels.card_id))));


--
-- Name: kanban_comments via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.kanban_comments USING (((EXISTS ( SELECT 1
   FROM public.kanban_cards p
  WHERE (p.id = kanban_comments.card_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.kanban_cards p
  WHERE (p.id = kanban_comments.card_id))));


--
-- Name: memory_embeddings via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.memory_embeddings USING (((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_embeddings.memory_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_embeddings.memory_id))));


--
-- Name: memory_links via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.memory_links USING ((((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_links.src_id))) AND (EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_links.dst_id)))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK (((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_links.src_id))) AND (EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_links.dst_id)))));


--
-- Name: memory_versions via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.memory_versions USING (((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_versions.memory_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = memory_versions.memory_id))));


--
-- Name: skill_revision_files via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.skill_revision_files USING (((EXISTS ( SELECT 1
   FROM public.skill_revisions p
  WHERE (p.id = skill_revision_files.revision_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.skill_revisions p
  WHERE (p.id = skill_revision_files.revision_id))));


--
-- Name: span_reads via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.span_reads USING (((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = span_reads.memory_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.memories p
  WHERE (p.id = span_reads.memory_id))));


--
-- Name: workspace_doc_embeddings via_parent; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY via_parent ON public.workspace_doc_embeddings USING (((EXISTS ( SELECT 1
   FROM public.workspace_docs p
  WHERE (p.id = workspace_doc_embeddings.doc_id))) OR ( SELECT app.privileged() AS privileged))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.workspace_docs p
  WHERE (p.id = workspace_doc_embeddings.doc_id))));


--
-- Name: skill_files visible_through_skill; Type: POLICY; Schema: public; Owner: fleet_owner
--

CREATE POLICY visible_through_skill ON public.skill_files FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.skills s
  WHERE (s.id = skill_files.skill_id))));


--
-- Name: workspace_doc_embeddings; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.workspace_doc_embeddings ENABLE ROW LEVEL SECURITY;

--
-- Name: workspace_docs; Type: ROW SECURITY; Schema: public; Owner: fleet_owner
--

ALTER TABLE public.workspace_docs ENABLE ROW LEVEL SECURITY;

--
-- Name: SCHEMA app; Type: ACL; Schema: -; Owner: fleet_owner
--

GRANT USAGE ON SCHEMA app TO fleet_app;


--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: pg_database_owner
--

GRANT USAGE ON SCHEMA public TO fleet_app;


--
-- Name: FUNCTION agent(); Type: ACL; Schema: app; Owner: fleet_owner
--

GRANT ALL ON FUNCTION app.agent() TO fleet_app;


--
-- Name: FUNCTION auth_login_user(p_username text); Type: ACL; Schema: app; Owner: fleet_owner
--

REVOKE ALL ON FUNCTION app.auth_login_user(p_username text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.auth_login_user(p_username text) TO fleet_app;


--
-- Name: FUNCTION auth_session_create(p_id_hash text, p_user_id bigint, p_username text, p_now bigint, p_user_agent text, p_remote_note text); Type: ACL; Schema: app; Owner: fleet_owner
--

REVOKE ALL ON FUNCTION app.auth_session_create(p_id_hash text, p_user_id bigint, p_username text, p_now bigint, p_user_agent text, p_remote_note text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.auth_session_create(p_id_hash text, p_user_id bigint, p_username text, p_now bigint, p_user_agent text, p_remote_note text) TO fleet_app;


--
-- Name: FUNCTION auth_session_revoke(p_id_hash text); Type: ACL; Schema: app; Owner: fleet_owner
--

REVOKE ALL ON FUNCTION app.auth_session_revoke(p_id_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.auth_session_revoke(p_id_hash text) TO fleet_app;


--
-- Name: FUNCTION auth_user_counts(); Type: ACL; Schema: app; Owner: fleet_owner
--

REVOKE ALL ON FUNCTION app.auth_user_counts() FROM PUBLIC;
GRANT ALL ON FUNCTION app.auth_user_counts() TO fleet_app;


--
-- Name: FUNCTION job(); Type: ACL; Schema: app; Owner: fleet_owner
--

GRANT ALL ON FUNCTION app.job() TO fleet_app;


--
-- Name: FUNCTION privileged(); Type: ACL; Schema: app; Owner: fleet_owner
--

GRANT ALL ON FUNCTION app.privileged() TO fleet_app;


--
-- Name: FUNCTION role(); Type: ACL; Schema: app; Owner: fleet_owner
--

GRANT ALL ON FUNCTION app.role() TO fleet_app;


--
-- Name: FUNCTION tenant(); Type: ACL; Schema: app; Owner: fleet_owner
--

GRANT ALL ON FUNCTION app.tenant() TO fleet_app;


--
-- Name: FUNCTION user_id(); Type: ACL; Schema: app; Owner: fleet_owner
--

GRANT ALL ON FUNCTION app.user_id() TO fleet_app;


--
-- Name: TABLE agent_active_plans; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_active_plans TO fleet_app;


--
-- Name: TABLE agent_audit_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_audit_log TO fleet_app;


--
-- Name: SEQUENCE agent_audit_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.agent_audit_log_id_seq TO fleet_app;


--
-- Name: TABLE agent_blackboard_tier; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_blackboard_tier TO fleet_app;


--
-- Name: TABLE agent_inflight_turns; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_inflight_turns TO fleet_app;


--
-- Name: TABLE agent_messages; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_messages TO fleet_app;


--
-- Name: SEQUENCE agent_messages_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.agent_messages_id_seq TO fleet_app;


--
-- Name: TABLE agent_settings; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_settings TO fleet_app;


--
-- Name: SEQUENCE agent_settings_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.agent_settings_id_seq TO fleet_app;


--
-- Name: TABLE agent_state; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_state TO fleet_app;


--
-- Name: SEQUENCE agent_state_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.agent_state_id_seq TO fleet_app;


--
-- Name: TABLE agent_tenant_context; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_tenant_context TO fleet_app;


--
-- Name: TABLE api_tokens; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.api_tokens TO fleet_app;


--
-- Name: SEQUENCE api_tokens_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.api_tokens_id_seq TO fleet_app;


--
-- Name: TABLE approval_events; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.approval_events TO fleet_app;


--
-- Name: SEQUENCE approval_events_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.approval_events_id_seq TO fleet_app;


--
-- Name: TABLE approvals; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.approvals TO fleet_app;


--
-- Name: TABLE artifact_embeddings; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.artifact_embeddings TO fleet_app;


--
-- Name: TABLE artifacts; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.artifacts TO fleet_app;


--
-- Name: TABLE auth_sessions; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_sessions TO fleet_app;


--
-- Name: TABLE autonomy_categories; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.autonomy_categories TO fleet_app;


--
-- Name: TABLE background_tasks; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.background_tasks TO fleet_app;


--
-- Name: TABLE channel_allowed_chats; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.channel_allowed_chats TO fleet_app;


--
-- Name: TABLE channel_credential_baseline; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.channel_credential_baseline TO fleet_app;


--
-- Name: TABLE claude_plans_registry; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.claude_plans_registry TO fleet_app;


--
-- Name: TABLE config_change_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.config_change_log TO fleet_app;


--
-- Name: SEQUENCE config_change_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.config_change_log_id_seq TO fleet_app;


--
-- Name: TABLE conversation_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.conversation_log TO fleet_app;


--
-- Name: SEQUENCE conversation_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.conversation_log_id_seq TO fleet_app;


--
-- Name: TABLE cost_budgets; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.cost_budgets TO fleet_app;


--
-- Name: TABLE cost_line_items; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.cost_line_items TO fleet_app;


--
-- Name: SEQUENCE cost_line_items_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.cost_line_items_id_seq TO fleet_app;


--
-- Name: TABLE cost_sources; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.cost_sources TO fleet_app;


--
-- Name: TABLE daily_logs; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.daily_logs TO fleet_app;


--
-- Name: SEQUENCE daily_logs_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.daily_logs_id_seq TO fleet_app;


--
-- Name: TABLE dashboard_users; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dashboard_users TO fleet_app;


--
-- Name: SEQUENCE dashboard_users_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.dashboard_users_id_seq TO fleet_app;


--
-- Name: TABLE device_keys; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.device_keys TO fleet_app;


--
-- Name: SEQUENCE device_keys_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.device_keys_id_seq TO fleet_app;


--
-- Name: TABLE egress_allowlist; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.egress_allowlist TO fleet_app;


--
-- Name: SEQUENCE egress_allowlist_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.egress_allowlist_id_seq TO fleet_app;


--
-- Name: TABLE fleet_blackboard; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.fleet_blackboard TO fleet_app;


--
-- Name: TABLE fleet_blackboard_history; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.fleet_blackboard_history TO fleet_app;


--
-- Name: SEQUENCE fleet_blackboard_history_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.fleet_blackboard_history_id_seq TO fleet_app;


--
-- Name: TABLE gate_decision_counts; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.gate_decision_counts TO fleet_app;


--
-- Name: TABLE homoglyph_findings; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.homoglyph_findings TO fleet_app;


--
-- Name: SEQUENCE homoglyph_findings_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.homoglyph_findings_id_seq TO fleet_app;


--
-- Name: TABLE hook_audit_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.hook_audit_log TO fleet_app;


--
-- Name: SEQUENCE hook_audit_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.hook_audit_log_id_seq TO fleet_app;


--
-- Name: TABLE idea_box; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.idea_box TO fleet_app;


--
-- Name: TABLE idea_comments; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.idea_comments TO fleet_app;


--
-- Name: SEQUENCE idea_comments_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.idea_comments_id_seq TO fleet_app;


--
-- Name: TABLE idea_status_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.idea_status_log TO fleet_app;


--
-- Name: SEQUENCE idea_status_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.idea_status_log_id_seq TO fleet_app;


--
-- Name: TABLE import_audit_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.import_audit_log TO fleet_app;


--
-- Name: SEQUENCE import_audit_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.import_audit_log_id_seq TO fleet_app;


--
-- Name: TABLE import_memories; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.import_memories TO fleet_app;


--
-- Name: TABLE import_sources; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.import_sources TO fleet_app;


--
-- Name: TABLE incoming_events; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.incoming_events TO fleet_app;


--
-- Name: SEQUENCE incoming_events_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.incoming_events_id_seq TO fleet_app;


--
-- Name: TABLE kanban_card_events; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.kanban_card_events TO fleet_app;


--
-- Name: SEQUENCE kanban_card_events_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.kanban_card_events_id_seq TO fleet_app;


--
-- Name: TABLE kanban_card_labels; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.kanban_card_labels TO fleet_app;


--
-- Name: TABLE kanban_cards; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.kanban_cards TO fleet_app;


--
-- Name: SEQUENCE kanban_cards_seq_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.kanban_cards_seq_seq TO fleet_app;


--
-- Name: TABLE kanban_comments; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.kanban_comments TO fleet_app;


--
-- Name: SEQUENCE kanban_comments_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.kanban_comments_id_seq TO fleet_app;


--
-- Name: TABLE labels; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.labels TO fleet_app;


--
-- Name: TABLE memories; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.memories TO fleet_app;


--
-- Name: SEQUENCE memories_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.memories_id_seq TO fleet_app;


--
-- Name: TABLE memory_embeddings; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.memory_embeddings TO fleet_app;


--
-- Name: TABLE memory_links; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.memory_links TO fleet_app;


--
-- Name: SEQUENCE memory_links_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.memory_links_id_seq TO fleet_app;


--
-- Name: TABLE memory_versions; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.memory_versions TO fleet_app;


--
-- Name: SEQUENCE memory_versions_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.memory_versions_id_seq TO fleet_app;


--
-- Name: TABLE model_profile_map; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.model_profile_map TO fleet_app;


--
-- Name: TABLE otel_logs_export_state; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.otel_logs_export_state TO fleet_app;


--
-- Name: TABLE otel_logs_hash_salt; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.otel_logs_hash_salt TO fleet_app;


--
-- Name: TABLE otel_metrics_export_state; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.otel_metrics_export_state TO fleet_app;


--
-- Name: TABLE otel_spans; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.otel_spans TO fleet_app;


--
-- Name: SEQUENCE otel_spans_seq_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.otel_spans_seq_seq TO fleet_app;


--
-- Name: TABLE partner_senders; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.partner_senders TO fleet_app;


--
-- Name: TABLE pending_channel_requests; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pending_channel_requests TO fleet_app;


--
-- Name: SEQUENCE pending_channel_requests_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.pending_channel_requests_id_seq TO fleet_app;


--
-- Name: TABLE pending_task_retries; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pending_task_retries TO fleet_app;


--
-- Name: SEQUENCE pending_task_retries_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.pending_task_retries_id_seq TO fleet_app;


--
-- Name: TABLE poll_offset; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.poll_offset TO fleet_app;


--
-- Name: TABLE rbac_shadow_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.rbac_shadow_log TO fleet_app;


--
-- Name: SEQUENCE rbac_shadow_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.rbac_shadow_log_id_seq TO fleet_app;


--
-- Name: TABLE restore_log; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.restore_log TO fleet_app;


--
-- Name: SEQUENCE restore_log_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.restore_log_id_seq TO fleet_app;


--
-- Name: TABLE scheduled_tasks; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.scheduled_tasks TO fleet_app;


--
-- Name: TABLE schedules; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.schedules TO fleet_app;


--
-- Name: TABLE schema_version; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT ON TABLE public.schema_version TO fleet_app;


--
-- Name: TABLE sessions; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.sessions TO fleet_app;


--
-- Name: TABLE skill_files; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.skill_files TO fleet_app;


--
-- Name: TABLE skill_revision_files; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.skill_revision_files TO fleet_app;


--
-- Name: TABLE skill_revisions; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.skill_revisions TO fleet_app;


--
-- Name: SEQUENCE skill_revisions_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.skill_revisions_id_seq TO fleet_app;


--
-- Name: TABLE skill_tenant_access; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.skill_tenant_access TO fleet_app;


--
-- Name: TABLE skill_usage; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.skill_usage TO fleet_app;


--
-- Name: SEQUENCE skill_usage_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.skill_usage_id_seq TO fleet_app;


--
-- Name: TABLE skills; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.skills TO fleet_app;


--
-- Name: TABLE span_reads; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.span_reads TO fleet_app;


--
-- Name: SEQUENCE span_reads_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.span_reads_id_seq TO fleet_app;


--
-- Name: TABLE store_file_audit; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.store_file_audit TO fleet_app;


--
-- Name: SEQUENCE store_file_audit_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.store_file_audit_id_seq TO fleet_app;


--
-- Name: TABLE system_config; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.system_config TO fleet_app;


--
-- Name: TABLE task_runs; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.task_runs TO fleet_app;


--
-- Name: SEQUENCE task_runs_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.task_runs_id_seq TO fleet_app;


--
-- Name: TABLE tenant_agent_availability; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_agent_availability TO fleet_app;


--
-- Name: TABLE tenant_channel_bindings; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_channel_bindings TO fleet_app;


--
-- Name: TABLE tenants; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenants TO fleet_app;


--
-- Name: TABLE token_usage; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.token_usage TO fleet_app;


--
-- Name: TABLE token_usage_cursors; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.token_usage_cursors TO fleet_app;


--
-- Name: TABLE token_usage_daily; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.token_usage_daily TO fleet_app;


--
-- Name: SEQUENCE token_usage_id_seq; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,USAGE ON SEQUENCE public.token_usage_id_seq TO fleet_app;


--
-- Name: TABLE token_usage_monthly; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.token_usage_monthly TO fleet_app;


--
-- Name: TABLE token_usage_shadow; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.token_usage_shadow TO fleet_app;


--
-- Name: TABLE vault_bindings; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vault_bindings TO fleet_app;


--
-- Name: TABLE vault_secret_acl; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vault_secret_acl TO fleet_app;


--
-- Name: TABLE vault_ssh_keys; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vault_ssh_keys TO fleet_app;


--
-- Name: TABLE vault_ssh_servers; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vault_ssh_servers TO fleet_app;


--
-- Name: TABLE workspace_doc_embeddings; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.workspace_doc_embeddings TO fleet_app;


--
-- Name: TABLE workspace_docs; Type: ACL; Schema: public; Owner: fleet_owner
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.workspace_docs TO fleet_app;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: public; Owner: fleet_owner
--

ALTER DEFAULT PRIVILEGES FOR ROLE fleet_owner IN SCHEMA public GRANT SELECT,USAGE ON SEQUENCES TO fleet_app;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: fleet_owner
--

ALTER DEFAULT PRIVILEGES FOR ROLE fleet_owner IN SCHEMA public GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO fleet_app;


--
-- PostgreSQL database dump complete
--

-- BEGIN GENERATED SEED (scripts/generate-pg-baseline-seed.ts, do not edit by hand)

-- tenants: 1 row
INSERT INTO tenants (id, display_name, disabled_at, main_agent_id) VALUES
  ('default', 'Fleet (default)', NULL, NULL)
ON CONFLICT DO NOTHING;

-- system_config: 1 row
INSERT INTO system_config (key, value, source) VALUES
  ('schedule_last_tick_ms', '0', 'db')
ON CONFLICT DO NOTHING;

-- autonomy_categories: 15 rows
INSERT INTO autonomy_categories (key, label, level, locked, max_level, timeout_minutes, updated_by, human_only) VALUES
  ('data_delete', 'Fájl / adat törlés', 1, 1, 1, NULL, 'seed_migration', 0),
  ('deploy_retry', 'Elbukott deploy/CI újrapróbálkozás', 2, 0, 3, 60, 'seed_migration', 0),
  ('email_send', 'Email küldés / válasz', 2, 0, 2, 60, 'seed_migration', 0),
  ('external_message', 'Külső üzenet küldés', 1, 1, 1, NULL, 'seed_migration', 0),
  ('import_sources', 'Import forrás hozzáadása / törlése', 2, 0, 3, 60, 'seed_migration', 0),
  ('import_wipe', 'Import emlékek teljes törlése', 2, 0, 2, 60, 'seed_migration', 0),
  ('kanban_archive_done', '7+ napos done kártya archiválás', 3, 0, 3, 60, 'seed_migration', 0),
  ('kanban_restructure', 'Kanban kártya átstrukturálás / sub-task bontás', 2, 0, 3, 60, 'seed_migration', 0),
  ('kanban_stuck_nudge', 'Beakadt task: assignee nudge (2 kör után eszkalál)', 2, 0, 3, 60, 'seed_migration', 0),
  ('memory_maintenance', 'Memória rendberakás (vektorizálás, teszt-spam cold-ba)', 2, 0, 3, 60, 'seed_migration', 0),
  ('payment', 'Vásárlás / pénzmozgás', 1, 1, 1, NULL, 'seed_migration', 0),
  ('permission_change', 'Jogosultság-változtatás / megosztás', 1, 1, 1, NULL, 'seed_migration', 0),
  ('publish_content', 'Publikálás (Skool / blog / közösség)', 1, 1, 1, NULL, 'seed_migration', 0),
  ('routine_trivial_fix', 'Déli/reggeli rutin triviális javításai', 2, 0, 3, 60, 'seed_migration', 0),
  ('skill_patch', 'Skill-patch alkalmazás', 2, 0, 3, 60, 'seed_migration', 0)
ON CONFLICT DO NOTHING;

-- model_profile_map: 4 rows
INSERT INTO model_profile_map (profile_id, model_id, updated_by) VALUES
  ('analysis_efficient', 'deepseek-v4-pro', 'seed_migration'),
  ('build_strong', 'claude-sonnet-5', 'seed_migration'),
  ('premium_reasoning', 'claude-opus-5', 'seed_migration'),
  ('routine_lowcost', 'deepseek-v4-pro', 'seed_migration')
ON CONFLICT DO NOTHING;

-- egress_allowlist: 206 rows
INSERT INTO egress_allowlist (id, value, type, added_by, tenant_id) VALUES
  (1, 'github.com', 'domain', 'seed_migration', 'default'),
  (2, 'www.github.com', 'domain', 'seed_migration', 'default'),
  (3, 'api.github.com', 'domain', 'seed_migration', 'default'),
  (4, 'www.dcrainmaker.com', 'domain', 'seed_migration', 'default'),
  (5, 'dcrainmaker.com', 'domain', 'seed_migration', 'default'),
  (6, 'www.volvocars.com', 'domain', 'seed_migration', 'default'),
  (7, 'volvocars.com', 'domain', 'seed_migration', 'default'),
  (8, 'www.landrover.hu', 'domain', 'seed_migration', 'default'),
  (9, 'landrover.hu', 'domain', 'seed_migration', 'default'),
  (10, 'www.jeep.hu', 'domain', 'seed_migration', 'default'),
  (11, 'jeep.hu', 'domain', 'seed_migration', 'default'),
  (12, 'www.autonavigator.hu', 'domain', 'seed_migration', 'default'),
  (13, 'autonavigator.hu', 'domain', 'seed_migration', 'default'),
  (14, 'www.totalcar.hu', 'domain', 'seed_migration', 'default'),
  (15, 'totalcar.hu', 'domain', 'seed_migration', 'default'),
  (16, 'www.vezess.hu', 'domain', 'seed_migration', 'default'),
  (17, 'vezess.hu', 'domain', 'seed_migration', 'default'),
  (18, 'www.arukereso.hu', 'domain', 'seed_migration', 'default'),
  (19, 'arukereso.hu', 'domain', 'seed_migration', 'default'),
  (20, 'evadatbazis.hu', 'domain', 'seed_migration', 'default'),
  (21, 'www.evadatbazis.hu', 'domain', 'seed_migration', 'default'),
  (22, 'premium-cars.hu', 'domain', 'seed_migration', 'default'),
  (23, 'www.premium-cars.hu', 'domain', 'seed_migration', 'default'),
  (24, 'volvo.schneiderautohaz.hu', 'domain', 'seed_migration', 'default'),
  (25, 'hovanyvolvocars.hu', 'domain', 'seed_migration', 'default'),
  (26, 'carlab.hu', 'domain', 'seed_migration', 'default'),
  (27, 'www.carlab.hu', 'domain', 'seed_migration', 'default'),
  (28, 'kocsi.hu', 'domain', 'seed_migration', 'default'),
  (29, 'www.kocsi.hu', 'domain', 'seed_migration', 'default'),
  (30, 'jeepszabo.hu', 'domain', 'seed_migration', 'default'),
  (31, 'www.jeepszabo.hu', 'domain', 'seed_migration', 'default'),
  (32, '4x4magazin.hu', 'domain', 'seed_migration', 'default'),
  (33, 'www.4x4magazin.hu', 'domain', 'seed_migration', 'default'),
  (34, 'autoaddikt.hu', 'domain', 'seed_migration', 'default'),
  (35, 'www.autoaddikt.hu', 'domain', 'seed_migration', 'default'),
  (36, 'joautok.hu', 'domain', 'seed_migration', 'default'),
  (37, 'www.joautok.hu', 'domain', 'seed_migration', 'default'),
  (38, 'carnet.hu', 'domain', 'seed_migration', 'default'),
  (39, 'www.carnet.hu', 'domain', 'seed_migration', 'default'),
  (40, 'ultimatespecs.com', 'domain', 'seed_migration', 'default'),
  (41, 'www.ultimatespecs.com', 'domain', 'seed_migration', 'default'),
  (42, 'machinelearningmastery.com', 'domain', 'seed_migration', 'default'),
  (43, 'www.machinelearningmastery.com', 'domain', 'seed_migration', 'default'),
  (44, 'kia.com', 'domain', 'seed_migration', 'default'),
  (45, 'www.kia.com', 'domain', 'seed_migration', 'default'),
  (46, 'hyundai.hu', 'domain', 'seed_migration', 'default'),
  (47, 'www.hyundai.hu', 'domain', 'seed_migration', 'default'),
  (48, 'media.hyundai.hu', 'domain', 'seed_migration', 'default'),
  (49, 'toyota.hu', 'domain', 'seed_migration', 'default'),
  (50, 'www.toyota.hu', 'domain', 'seed_migration', 'default'),
  (51, 'pdf.sites.toyota.hu', 'domain', 'seed_migration', 'default'),
  (52, 'sites.toyota.hu', 'domain', 'seed_migration', 'default'),
  (53, 'lexus.hu', 'domain', 'seed_migration', 'default'),
  (54, 'www.lexus.hu', 'domain', 'seed_migration', 'default'),
  (55, 'content.lexus-ce.com', 'domain', 'seed_migration', 'default'),
  (56, 'schiller.hu', 'domain', 'seed_migration', 'default'),
  (57, 'www.schiller.hu', 'domain', 'seed_migration', 'default'),
  (58, 'lexusbuda.hu', 'domain', 'seed_migration', 'default'),
  (59, 'www.lexusbuda.hu', 'domain', 'seed_migration', 'default'),
  (60, 'lexusmonor.hu', 'domain', 'seed_migration', 'default'),
  (61, 'www.lexusmonor.hu', 'domain', 'seed_migration', 'default'),
  (62, 'toyotabalogh.hu', 'domain', 'seed_migration', 'default'),
  (63, 'www.toyotabalogh.hu', 'domain', 'seed_migration', 'default'),
  (64, 'toyotakovacs.hu', 'domain', 'seed_migration', 'default'),
  (65, 'www.toyotakovacs.hu', 'domain', 'seed_migration', 'default'),
  (66, 'katalogus.hasznaltauto.hu', 'domain', 'seed_migration', 'default'),
  (67, 'hasznaltauto.hu', 'domain', 'seed_migration', 'default'),
  (68, 'www.hasznaltauto.hu', 'domain', 'seed_migration', 'default'),
  (69, 'renault.hu', 'domain', 'seed_migration', 'default'),
  (70, 'www.renault.hu', 'domain', 'seed_migration', 'default'),
  (71, 'autowallis.renault.hu', 'domain', 'seed_migration', 'default'),
  (72, 'szabo.renault.hu', 'domain', 'seed_migration', 'default'),
  (73, 'cdn.group.renault.com', 'domain', 'seed_migration', 'default'),
  (74, 'dacia.hu', 'domain', 'seed_migration', 'default'),
  (75, 'www.dacia.hu', 'domain', 'seed_migration', 'default'),
  (76, 'ford.hu', 'domain', 'seed_migration', 'default'),
  (77, 'www.ford.hu', 'domain', 'seed_migration', 'default'),
  (78, 'fordszabo.hu', 'domain', 'seed_migration', 'default'),
  (79, 'www.fordszabo.hu', 'domain', 'seed_migration', 'default'),
  (80, 'autocentrumszabo.hu', 'domain', 'seed_migration', 'default'),
  (81, 'www.autocentrumszabo.hu', 'domain', 'seed_migration', 'default'),
  (82, 'acszabo.hu', 'domain', 'seed_migration', 'default'),
  (83, 'hovany.hu', 'domain', 'seed_migration', 'default'),
  (84, 'www.hovany.hu', 'domain', 'seed_migration', 'default'),
  (85, 'petranyiauto.hu', 'domain', 'seed_migration', 'default'),
  (86, 'www.petranyiauto.hu', 'domain', 'seed_migration', 'default'),
  (87, 'mazda.hu', 'domain', 'seed_migration', 'default'),
  (88, 'www.mazda.hu', 'domain', 'seed_migration', 'default'),
  (89, 'suzuki.hu', 'domain', 'seed_migration', 'default'),
  (90, 'www.suzuki.hu', 'domain', 'seed_migration', 'default'),
  (91, 'novaauto.hu', 'domain', 'seed_migration', 'default'),
  (92, 'www.novaauto.hu', 'domain', 'seed_migration', 'default'),
  (93, 'tesztelok.hu', 'domain', 'seed_migration', 'default'),
  (94, 'www.tesztelok.hu', 'domain', 'seed_migration', 'default'),
  (95, 'automobiledimension.com', 'domain', 'seed_migration', 'default'),
  (96, 'www.automobiledimension.com', 'domain', 'seed_migration', 'default'),
  (97, 'howtogeek.com', 'domain', 'seed_migration', 'default'),
  (98, 'www.howtogeek.com', 'domain', 'seed_migration', 'default'),
  (99, 'aimit.hu', 'domain', 'seed_migration', 'default'),
  (100, 'www.aimit.hu', 'domain', 'seed_migration', 'default'),
  (103, 'interactivebrokers.ie', 'domain', 'seed_migration', 'default'),
  (104, 'www.interactivebrokers.ie', 'domain', 'seed_migration', 'default'),
  (105, 'vaylostudios.com', 'domain', 'seed_migration', 'default'),
  (106, 'www.vaylostudios.com', 'domain', 'seed_migration', 'default'),
  (107, 'conducting.ai', 'domain', 'seed_migration', 'default'),
  (108, 'www.conducting.ai', 'domain', 'seed_migration', 'default'),
  (109, 'zoeyos.com', 'domain', 'seed_migration', 'default'),
  (110, 'www.zoeyos.com', 'domain', 'seed_migration', 'default'),
  (111, 'skillsdirectory.com', 'domain', 'seed_migration', 'default'),
  (112, 'www.skillsdirectory.com', 'domain', 'seed_migration', 'default'),
  (113, 'claudeskills.org', 'domain', 'seed_migration', 'default'),
  (114, 'www.claudeskills.org', 'domain', 'seed_migration', 'default'),
  (115, 'raw.githubusercontent.com', 'domain', 'seed_migration', 'default'),
  (116, 'rendeljkinait.hu', 'domain', 'seed_migration', 'default'),
  (117, 'www.rendeljkinait.hu', 'domain', 'seed_migration', 'default'),
  (118, 'code.claude.com', 'domain', 'seed_migration', 'default'),
  (119, 'www.code.claude.com', 'domain', 'seed_migration', 'default'),
  (120, 'bearmybrand.com', 'domain', 'seed_migration', 'default'),
  (121, 'www.bearmybrand.com', 'domain', 'seed_migration', 'default'),
  (122, 'ogyei.gov.hu', 'domain', 'seed_migration', 'default'),
  (123, 'www.ogyei.gov.hu', 'domain', 'seed_migration', 'default'),
  (124, 'nnk.gov.hu', 'domain', 'seed_migration', 'default'),
  (125, 'www.nnk.gov.hu', 'domain', 'seed_migration', 'default'),
  (126, 'nngyk.gov.hu', 'domain', 'seed_migration', 'default'),
  (127, 'www.nngyk.gov.hu', 'domain', 'seed_migration', 'default'),
  (128, 'ema.europa.eu', 'domain', 'seed_migration', 'default'),
  (129, 'www.ema.europa.eu', 'domain', 'seed_migration', 'default'),
  (130, 'who.int', 'domain', 'seed_migration', 'default'),
  (131, 'www.who.int', 'domain', 'seed_migration', 'default'),
  (132, 'neak.gov.hu', 'domain', 'seed_migration', 'default'),
  (133, 'www.neak.gov.hu', 'domain', 'seed_migration', 'default'),
  (134, 'pubmed.ncbi.nlm.nih.gov', 'domain', 'seed_migration', 'default'),
  (135, 'ncbi.nlm.nih.gov', 'domain', 'seed_migration', 'default'),
  (136, 'www.ncbi.nlm.nih.gov', 'domain', 'seed_migration', 'default'),
  (137, 'medlineplus.gov', 'domain', 'seed_migration', 'default'),
  (138, 'www.medlineplus.gov', 'domain', 'seed_migration', 'default'),
  (139, 'claude.ai', 'domain', 'seed_migration', 'default'),
  (140, 'preview.claude.ai', 'domain', 'seed_migration', 'default'),
  (141, 'reddit.com', 'domain', 'seed_migration', 'default'),
  (142, 'www.reddit.com', 'domain', 'seed_migration', 'default'),
  (143, 'politico.eu', 'domain', 'seed_migration', 'default'),
  (144, 'www.politico.eu', 'domain', 'seed_migration', 'default'),
  (145, 'adatbazis.k-monitor.hu', 'domain', 'seed_migration', 'default'),
  (146, 'k-monitor.hu', 'domain', 'seed_migration', 'default'),
  (147, 'www.companywall.hu', 'domain', 'seed_migration', 'default'),
  (148, 'companywall.hu', 'domain', 'seed_migration', 'default'),
  (149, 'ceginfo.hu', 'domain', 'seed_migration', 'default'),
  (150, 'www.ceginfo.hu', 'domain', 'seed_migration', 'default'),
  (151, 'telex.hu', 'domain', 'seed_migration', 'default'),
  (152, 'www.telex.hu', 'domain', 'seed_migration', 'default'),
  (153, 'help.uptimerobot.com', 'domain', 'seed_migration', 'default'),
  (154, 'www.help.uptimerobot.com', 'domain', 'seed_migration', 'default'),
  (155, 'uptimerobot.com', 'domain', 'seed_migration', 'default'),
  (156, 'www.uptimerobot.com', 'domain', 'seed_migration', 'default'),
  (157, 'www.hetzner.com', 'domain', 'seed_migration', 'default'),
  (158, 'hetzner.com', 'domain', 'seed_migration', 'default'),
  (159, 'docs.hetzner.com', 'domain', 'seed_migration', 'default'),
  (160, 'webhosting.de', 'domain', 'seed_migration', 'default'),
  (161, 'www.webhosting.de', 'domain', 'seed_migration', 'default'),
  (162, 'net.jogtar.hu', 'domain', 'seed_migration', 'default'),
  (163, 'www.net.jogtar.hu', 'domain', 'seed_migration', 'default'),
  (164, 'nki.gov.hu', 'domain', 'seed_migration', 'default'),
  (165, 'www.nki.gov.hu', 'domain', 'seed_migration', 'default'),
  (166, 'allegro.hu', 'domain', 'seed_migration', 'default'),
  (167, 'www.allegro.hu', 'domain', 'seed_migration', 'default'),
  (168, 'integracio.szamlazz.hu', 'domain', 'seed_migration', 'default'),
  (169, 'szamlazz.hu', 'domain', 'seed_migration', 'default'),
  (170, 'www.szamlazz.hu', 'domain', 'seed_migration', 'default'),
  (171, 'api.frankfurter.app', 'domain', 'seed_migration', 'default'),
  (172, 'frankfurter.app', 'domain', 'seed_migration', 'default'),
  (173, 'api.frankfurter.dev', 'domain', 'seed_migration', 'default'),
  (174, 'frankfurter.dev', 'domain', 'seed_migration', 'default'),
  (175, 'mnb.hu', 'domain', 'seed_migration', 'default'),
  (176, 'www.mnb.hu', 'domain', 'seed_migration', 'default'),
  (177, 'ironmanczech.com', 'domain', 'seed_migration', 'default'),
  (178, 'www.ironmanczech.com', 'domain', 'seed_migration', 'default'),
  (179, 'eu.ironman.com', 'domain', 'seed_migration', 'default'),
  (180, 'www.ironman.com', 'domain', 'seed_migration', 'default'),
  (181, 'linkedin.com', 'domain', 'seed_migration', 'default'),
  (182, 'www.linkedin.com', 'domain', 'seed_migration', 'default'),
  (183, 'eur-lex.europa.eu', 'domain', 'seed_migration', 'default'),
  (184, 'www.naih.hu', 'domain', 'seed_migration', 'default'),
  (185, 'naih.hu', 'domain', 'seed_migration', 'default'),
  (186, 'aihirfolyam.hu', 'domain', 'seed_migration', 'default'),
  (187, 'prog.hu', 'domain', 'seed_migration', 'default'),
  (188, 'pcforum.hu', 'domain', 'seed_migration', 'default'),
  (189, 'sg.hu', 'domain', 'seed_migration', 'default'),
  (190, 'kiszamolo.hu', 'domain', 'seed_migration', 'default'),
  (191, 'prohardver.hu', 'domain', 'seed_migration', 'default'),
  (192, 'techlabor.hu', 'domain', 'seed_migration', 'default'),
  (193, 'techkalauz.hu', 'domain', 'seed_migration', 'default'),
  (194, 'ekr.gov.hu', 'domain', 'seed_migration', 'default'),
  (195, 'www.ekr.gov.hu', 'domain', 'seed_migration', 'default'),
  (196, 'kozbeszerzes.hu', 'domain', 'seed_migration', 'default'),
  (197, 'www.kozbeszerzes.hu', 'domain', 'seed_migration', 'default'),
  (198, 'hu.openprocurements.com', 'domain', 'seed_migration', 'default'),
  (199, 'openprocurements.com', 'domain', 'seed_migration', 'default'),
  (200, 'www.hwsw.hu', 'domain', 'seed_migration', 'default'),
  (201, 'ite.hu', 'domain', 'seed_migration', 'default'),
  (202, 'www.marketingszoveg.com', 'domain', 'seed_migration', 'default'),
  (203, 'logout.hu', 'domain', 'seed_migration', 'default'),
  (204, 'aphexplays.blog.hu', 'domain', 'seed_migration', 'default'),
  (205, 'devsolution.hu', 'domain', 'seed_migration', 'default'),
  (206, 'hzoltan.com', 'domain', 'seed_migration', 'default')
ON CONFLICT DO NOTHING;
SELECT setval(pg_get_serial_sequence('egress_allowlist', 'id'), 206, true);

-- otel_metrics_export_state: 1 row
INSERT INTO otel_metrics_export_state (id, last_export_ms) VALUES
  (1, 0)
ON CONFLICT DO NOTHING;

-- END GENERATED SEED
