-- 0128_reservation_session_attribution.sql (2026-12-01)
-- ============================================================================
-- Codex review of fc74a92 (verdict FIX): distinguish the current attempt from earlier sessions.
-- Forward-only on top of 0123 to 0127 (applied on demohub-rebuild-check only, not rewritten). The production paste
-- carries 0123 to 0128 in ONE transaction.
--
-- What 0127 still allowed. Provider sessions carry the payment group in their metadata, not the attempt. The unpaid
-- sweep searched the provider by group and treated ANY expired session it found as the outcome of the group's current
-- reservation. A group can hold several attempts: attempt A's session expires, attempt B is reserved shortly after and
-- its creation outcome stays unknown, the search returns A's expired session, and B was failed with it. The group then
-- finalized and its capacity was released before B's provider deadline. fail_payment_attempt did not stop this: it
-- failed the reservation even when the session id already belonged to another attempt.
--
-- An expired session of A proves nothing about B.
--
-- What this migration does.
--   1. fail_payment_attempt refuses a session that another attempt holds (outcome session_of_other_attempt). The
--      reservation is left as it is.
--   2. fail_reservation_by_session is the ONLY way the unpaid sweep ends a reservation from a session it discovered.
--      Under the group lock it requires every one of:
--        a. the session is not recorded on any other attempt;
--        b. the reservation has a stored request with a provider deadline (0127), and the session's own expires_at
--           is that deadline, to the second. The stored request is immutable and is the only request ever sent for
--           this reservation, so a session made from it carries exactly that instant;
--        c. the session was created no earlier than the reservation (5 seconds of clock slack);
--        d. no OTHER attempt of the group is without a recorded session while its own provider window could still
--           have produced this session (a reservation whose outcome was never learned).
--      Anything else answers a refusal and changes nothing. The sweep then leaves the reservation to the guarded
--      provider-deadline path (fail_unresolved_reservation), or blocked for a person when it has no deadline.
--   A reservation made before 0127 has no stored deadline and is never ended from a discovered session.
-- No stored request is changed, no idempotency key is changed, nothing is deleted.
-- ============================================================================

CREATE OR REPLACE FUNCTION fail_payment_attempt(p_attempt_id uuid, p_session_id text, p_error text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_att record;
BEGIN
  SELECT * INTO v_att FROM payment_attempts WHERE id = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome','no_attempt'); END IF;
  IF v_att.status <> 'reserved' THEN RETURN jsonb_build_object('outcome','not_reserved','status',v_att.status); END IF;
  -- 0128: a session another attempt holds says nothing about this reservation. It is refused, never recorded twice,
  -- and the reservation stays reserved for the path that can actually decide it.
  IF p_session_id IS NOT NULL AND EXISTS (SELECT 1 FROM payment_attempts WHERE stripe_checkout_session_id = p_session_id AND id <> p_attempt_id) THEN
    RETURN jsonb_build_object('outcome','session_of_other_attempt','attempt_id',p_attempt_id);
  END IF;
  UPDATE payment_attempts SET status = 'failed', stripe_checkout_session_id = coalesce(stripe_checkout_session_id, p_session_id),
         last_error = left(coalesce(p_error,'failed'), 200) WHERE id = p_attempt_id;
  RETURN jsonb_build_object('outcome','failed','attempt_id',p_attempt_id,'generation',v_att.generation);
END $$;

CREATE OR REPLACE FUNCTION fail_reservation_by_session(p_attempt_id uuid, p_session_id text, p_session_created timestamptz, p_session_expires_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_gid uuid; v_att record;
BEGIN
  IF p_session_id IS NULL OR btrim(p_session_id) = '' THEN RETURN jsonb_build_object('outcome','session_required'); END IF;
  SELECT payment_group_id INTO v_gid FROM payment_attempts WHERE id = p_attempt_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome','no_attempt'); END IF;
  -- the group lock first, as everywhere else, so no attempt of this group is reserved or bound while this decides
  PERFORM 1 FROM payment_groups WHERE id = v_gid FOR UPDATE;
  SELECT * INTO v_att FROM payment_attempts WHERE id = p_attempt_id FOR UPDATE;
  IF v_att.status <> 'reserved' THEN RETURN jsonb_build_object('outcome','not_reserved','status',v_att.status); END IF;
  IF v_att.stripe_checkout_session_id IS NOT NULL AND v_att.stripe_checkout_session_id <> p_session_id THEN
    RETURN jsonb_build_object('outcome','reservation_has_other_session');
  END IF;
  -- a. recorded on another attempt
  IF EXISTS (SELECT 1 FROM payment_attempts WHERE stripe_checkout_session_id = p_session_id AND id <> p_attempt_id) THEN
    RETURN jsonb_build_object('outcome','session_of_other_attempt');
  END IF;
  -- b. the stored request's deadline is the session's deadline
  IF v_att.provider_expires_at IS NULL OR v_att.provider_request IS NULL THEN RETURN jsonb_build_object('outcome','unattributable_no_deadline'); END IF;
  IF p_session_expires_at IS NULL OR date_trunc('second', p_session_expires_at) <> date_trunc('second', v_att.provider_expires_at) THEN
    RETURN jsonb_build_object('outcome','session_deadline_mismatch');
  END IF;
  -- c. created no earlier than the reservation
  IF v_att.reserved_at IS NULL OR p_session_created IS NULL OR p_session_created < v_att.reserved_at - interval '5 seconds' THEN
    RETURN jsonb_build_object('outcome','session_predates_reservation');
  END IF;
  -- d. another attempt of the group whose own outcome was never learned could own this session
  IF EXISTS (SELECT 1 FROM payment_attempts o
              WHERE o.payment_group_id = v_gid AND o.id <> p_attempt_id AND o.stripe_checkout_session_id IS NULL
                AND (o.provider_expires_at IS NULL
                     OR o.provider_expires_at + make_interval(secs => unpaid_expiry_provider_margin_seconds()) >= p_session_created)) THEN
    RETURN jsonb_build_object('outcome','ambiguous_other_reservation');
  END IF;
  UPDATE payment_attempts SET status = 'failed', stripe_checkout_session_id = p_session_id, last_error = 'unpaid_expired:session_expired' WHERE id = p_attempt_id;
  RETURN jsonb_build_object('outcome','failed','attempt_id',p_attempt_id,'generation',v_att.generation);
END $$;

REVOKE ALL ON FUNCTION fail_payment_attempt(uuid,text,text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION fail_reservation_by_session(uuid,text,timestamptz,timestamptz) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION fail_payment_attempt(uuid,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION fail_reservation_by_session(uuid,text,timestamptz,timestamptz) TO service_role;

DO $$
DECLARE v_n int; v_def text;
BEGIN
  SELECT count(*) INTO v_n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname='public' AND p.proname IN ('fail_payment_attempt','fail_reservation_by_session');
  IF v_n <> 2 THEN RAISE EXCEPTION 'POST-CONDITION FAILED: % functions for 2 names (a missing function or an extra overload)', v_n; END IF;
  SELECT pg_get_functiondef(p.oid) INTO v_def FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname='public' AND p.proname='fail_payment_attempt';
  IF position('session_of_other_attempt' in v_def) = 0 OR position('not_reserved' in v_def) = 0 THEN RAISE EXCEPTION 'POST-CONDITION FAILED: fail_payment_attempt lacks the other-attempt refusal or lost an earlier one'; END IF;
  SELECT pg_get_functiondef(p.oid) INTO v_def FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname='public' AND p.proname='fail_reservation_by_session';
  IF position('session_of_other_attempt' in v_def) = 0 OR position('unattributable_no_deadline' in v_def) = 0 OR position('session_deadline_mismatch' in v_def) = 0
     OR position('session_predates_reservation' in v_def) = 0 OR position('ambiguous_other_reservation' in v_def) = 0 THEN
    RAISE EXCEPTION 'POST-CONDITION FAILED: fail_reservation_by_session lacks a refusal';
  END IF;
  IF has_function_privilege('anon', 'fail_reservation_by_session(uuid,text,timestamptz,timestamptz)', 'EXECUTE') OR has_function_privilege('authenticated', 'fail_reservation_by_session(uuid,text,timestamptz,timestamptz)', 'EXECUTE')
     OR has_function_privilege('anon', 'fail_payment_attempt(uuid,text,text)', 'EXECUTE') OR has_function_privilege('authenticated', 'fail_payment_attempt(uuid,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'POST-CONDITION FAILED: anon or authenticated can execute a reservation function';
  END IF;
  RAISE NOTICE '0128: post-conditions passed';
END $$;
