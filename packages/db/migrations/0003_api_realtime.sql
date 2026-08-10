-- Lattice M1 — what the HTTP and WebSocket adapters need from the database.
--
-- Three things, none of which the domain layer knows about:
--
--   * `api_token`        bearer tokens for agents and the CLI (§7.5)
--   * `idempotency_key`  the store behind the `Idempotency-Key` header (§7.4)
--   * a NOTIFY trigger on `event`, which is the realtime fanout's wake-up (§7.4)
--
-- These live in a migration rather than in the server package because they are schema, and the
-- schema has exactly one authority. Nothing in `packages/core` reads any of them.

-- ---------------------------------------------------------------------------
-- API tokens
-- ---------------------------------------------------------------------------
-- Only the hash is stored. A token that can be read back out of the database is a token that
-- leaks with a backup, and there is no feature that needs the plaintext after issue time.
--
-- `scope` is reserved, not enforced. §7.5 describes a path prefix plus a capability set, and the
-- authorization seam in packages/core/src/authorize.ts is where that check will go when it
-- exists. Storing the column now means issuing a scoped token later is not a migration; leaving
-- it unread now means nothing pretends to enforce something it does not.

CREATE TABLE api_token (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  name         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,          -- sha256 hex of the presented secret
  prefix       text NOT NULL,                 -- leading characters, for "which token is this?"
  scope        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);

CREATE INDEX api_token_principal ON api_token (principal_id);
CREATE INDEX api_token_live      ON api_token (token_hash) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Idempotency
-- ---------------------------------------------------------------------------
-- Keyed by (principal, key) rather than by key alone: two agents retrying with the same
-- unimaginative key must not read each other's responses.
--
-- `request_hash` is what makes the header safe rather than merely convenient. Replaying a stored
-- response for a *different* body would silently drop a write, so a repeat of the same key with
-- a different request is a 409 instead.
--
-- `status` exists because the write and the record of the write cannot be one transaction: core
-- owns its transaction boundaries and the response does not exist until the write has committed.
-- So the row is claimed first ('in_progress') and completed afterwards. A process that dies
-- between the two leaves a claimed row, and the retry is refused rather than executed twice —
-- refusing a retry is recoverable, a duplicate move is not.

CREATE TABLE idempotency_key (
  principal_id    uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  key             text NOT NULL,
  request_hash    text NOT NULL,
  method          text NOT NULL,
  path            text NOT NULL,
  status          text NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_status integer,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  -- §7.4: "the service layer stores key -> result for 24 hours".
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (principal_id, key)
);

CREATE INDEX idempotency_key_expiry ON idempotency_key (expires_at);

-- ---------------------------------------------------------------------------
-- Realtime: NOTIFY on every event
-- ---------------------------------------------------------------------------
-- The trigger fires inside the transaction that wrote the event, which is the whole point:
-- Postgres queues the notification and delivers it *on commit*, so a listener can never see an
-- event for a write that rolled back, and never sees one before the row it describes is visible.
-- No outbox poller, no dual write, no window.
--
-- The payload is an ENVELOPE, never the event body. `pg_notify` is capped at 8000 bytes and an
-- event payload is unbounded (a move of a large subtree, a plugin's event kind). A listener
-- reads `seq` and fetches the rest, which is one indexed lookup and removes the cap from the
-- design entirely rather than making it someone's future outage.
--
-- `path` rides along because subtree fanout needs it and joining `node` here costs one index hit
-- on a write that has already touched that row. It is dropped if the envelope somehow approaches
-- the limit; a listener without a path falls back to fetching the event, so the degraded case is
-- slower, not wrong.

CREATE OR REPLACE FUNCTION lattice_notify_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  node_path text;
  envelope  jsonb;
BEGIN
  SELECT n.path::text INTO node_path FROM node n WHERE n.id = NEW.node_id;

  envelope := jsonb_build_object(
    'seq',      NEW.seq::text,      -- text: seq is int8 and JSON numbers lose precision at 2^53
    'kind',     NEW.kind,
    'node_id',  NEW.node_id,
    'actor_id', NEW.actor_id,
    'at',       to_char(NEW.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'path',     node_path
  );

  IF octet_length(envelope::text) > 7000 THEN
    envelope := envelope - 'path';
  END IF;

  PERFORM pg_notify('lattice_event', envelope::text);
  RETURN NULL;
END;
$$;

CREATE TRIGGER event_notify
  AFTER INSERT ON event
  FOR EACH ROW EXECUTE FUNCTION lattice_notify_event();
