-- MCP-lite: the server keeps accounts and tokens, and nothing else. This drops what the
-- earlier beta stored: its projects and their documents and blob index, its chat
-- (sessions, transcripts, turns, events, tool calls), the email allowlist, the OpenRouter
-- key column, and the FamilySearch refresh token with the columns its refresher kept.
-- A sign-in stores no refresh token, so nothing reads one.
--
-- Contract, not expand: a build from before this file checks these tables in its readiness
-- probe, so rolling back past it needs `make malachi-restore` from a backup taken first.
-- Idempotent: a second run finds nothing to drop.
DROP TABLE IF EXISTS
    tool_calls, session_activity, session_seq, session_events, turns, session_entries,
    sessions, staging, blobs, documents, projects, allowed_emails;

DROP FUNCTION IF EXISTS next_session_seq(text);

ALTER TABLE users DROP COLUMN IF EXISTS openrouter_key_enc;

ALTER TABLE familysearch_tokens
    DROP COLUMN IF EXISTS refresh_token_enc,
    DROP COLUMN IF EXISTS session_started_at,
    DROP COLUMN IF EXISTS refresh_started_at,
    DROP COLUMN IF EXISTS refresh_refused_at,
    DROP COLUMN IF EXISTS refresh_refused_reason;
