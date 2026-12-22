-- =============================================================
-- 20261223000200_workflow_functions_v2.sql — Wave 2A, part 2 of 3
-- New workflow functions, authorized through project_capabilities().
-- The existing functions stay in place for the deployed backend.
-- Rollback: supabase/rollbacks/20261223000200_workflow_functions_v2.down.sql
--
-- Differences from the originals:
--   * permission comes from capabilities, so several managers, directors
--     and org admins can review; a project without a manager no longer
--     lets everyone through (S-3)
--   * nobody can review their own submission
--   * one review function replaces four near-identical ones
--   * notifications are written in the same transaction
--   * SECURITY INVOKER: run with the caller's rights (service_role only)
--
-- Error codes: P0002 not found · P0003 not allowed · PR004 reason missing
--   P0006 own submission · PR001 superseded · PR002 already processed
--   PR003 version conflict · 22023 invalid argument
-- =============================================================

SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.submit_milestone_update_v2(
  p_milestone_id UUID,
  p_actor_id     UUID,
  p_percent_done INTEGER,
  p_note         TEXT,
  p_photo_urls   TEXT[],
  p_latitude     DOUBLE PRECISION,
  p_longitude    DOUBLE PRECISION
) RETURNS UUID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_id         UUID := gen_random_uuid();
  v_milestone  milestones%ROWTYPE;
  v_actor_name TEXT;
BEGIN
  IF p_percent_done IS NULL OR p_percent_done NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'percent_done must be between 0 and 100' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_milestone FROM milestones WHERE id = p_milestone_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT 'update.submit' = ANY (project_capabilities(p_actor_id, v_milestone.project_id)) THEN
    RAISE EXCEPTION 'Not allowed to submit updates on this project' USING ERRCODE = 'P0003';
  END IF;

  UPDATE milestone_updates SET review_status = 'superseded', superseded_by = v_id
  WHERE milestone_id = p_milestone_id AND review_status = 'pending';

  INSERT INTO milestone_updates (id, milestone_id, agent_id, percent_done, note, photo_urls,
                                 latitude, longitude, review_status, submitted_for_review_at)
  VALUES (v_id, p_milestone_id, p_actor_id, p_percent_done, p_note, COALESCE(p_photo_urls, '{}'),
          p_latitude, p_longitude, 'pending', now());

  UPDATE milestones
  SET last_update = now(), updated_at = now(),
      thumbnail_url = COALESCE(p_photo_urls[1], thumbnail_url)
  WHERE id = p_milestone_id;

  SELECT name INTO v_actor_name FROM profiles WHERE id = p_actor_id;

  INSERT INTO milestone_activity (organization_id, project_id, milestone_id, user_id, activity_type, message, metadata)
  VALUES (v_milestone.organization_id, v_milestone.project_id, p_milestone_id, p_actor_id, 'PROGRESS_UPDATED',
          format('%s submitted progress update of %s%% for "%s"', v_actor_name, p_percent_done, v_milestone.name),
          jsonb_build_object('update_id', v_id, 'percent_done', p_percent_done, 'note', p_note));

  INSERT INTO notifications (user_id, organization_id, title, body, type, reference_id)
  SELECT pa.user_id, pa.organization_id, 'Milestone Update Submitted',
         format('%s submitted a progress update of %s%% for "%s" on "%s". Pending your review.',
                v_actor_name, p_percent_done, v_milestone.name, p.name),
         'update_pending', p.id
  FROM project_assignments pa JOIN projects p ON p.id = pa.project_id
  WHERE pa.project_id = v_milestone.project_id AND pa.role = 'manager' AND pa.user_id <> p_actor_id;

  RETURN v_id;
END $$;

CREATE FUNCTION public.review_milestone_update_v2(
  p_update_id        UUID,
  p_reviewer_id      UUID,
  p_decision         TEXT,               -- approved | changes_requested | rework_required | rejected
  p_notes            TEXT DEFAULT NULL,  -- approval notes, or the reason for the other decisions
  p_category         TEXT DEFAULT NULL,
  p_expected_version INTEGER DEFAULT NULL -- required for 'approved'
) RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_update        milestone_updates%ROWTYPE;
  v_milestone     milestones%ROWTYPE;
  v_reviewer_name TEXT;
  v_verb          TEXT;
BEGIN
  v_verb := CASE p_decision
    WHEN 'approved'          THEN 'approved'
    WHEN 'changes_requested' THEN 'requested changes on'
    WHEN 'rework_required'   THEN 'required rework on'
    WHEN 'rejected'          THEN 'rejected'
  END;
  IF v_verb IS NULL THEN
    RAISE EXCEPTION 'Unknown decision: %', p_decision USING ERRCODE = '22023';
  END IF;
  IF p_decision IN ('changes_requested', 'rework_required') AND COALESCE(trim(p_notes), '') = '' THEN
    RAISE EXCEPTION 'A reason is required' USING ERRCODE = 'PR004';
  END IF;

  SELECT * INTO v_update FROM milestone_updates WHERE id = p_update_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Update submission not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_milestone FROM milestones WHERE id = v_update.milestone_id FOR UPDATE;

  -- Authorization comes before any answer about the update's state.
  IF NOT 'update.review' = ANY (project_capabilities(p_reviewer_id, v_milestone.project_id)) THEN
    RAISE EXCEPTION 'Not allowed to review updates on this project' USING ERRCODE = 'P0003';
  END IF;
  IF v_update.agent_id = p_reviewer_id THEN
    RAISE EXCEPTION 'You cannot review your own submission' USING ERRCODE = 'P0006';
  END IF;

  IF v_update.review_status = p_decision THEN
    RETURN; -- repeated click
  ELSIF v_update.review_status = 'superseded' THEN
    RAISE EXCEPTION 'This update has been superseded by a newer submission' USING ERRCODE = 'PR001';
  ELSIF v_update.review_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'This update has already been processed (Status: %)', v_update.review_status USING ERRCODE = 'PR002';
  END IF;

  IF p_decision = 'approved' AND v_milestone.version_number IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'The milestone was updated by another user since you loaded it' USING ERRCODE = 'PR003';
  END IF;

  UPDATE milestone_updates
  SET review_status = p_decision, reviewed_at = now(), reviewed_by = p_reviewer_id,
      approval_notes     = CASE WHEN p_decision = 'approved'  THEN p_notes ELSE approval_notes END,
      rejection_reason   = CASE WHEN p_decision <> 'approved' THEN p_notes ELSE rejection_reason END,
      rejection_category = CASE WHEN p_decision <> 'approved' THEN p_category ELSE rejection_category END
  WHERE id = p_update_id;

  IF p_decision = 'approved' THEN
    UPDATE milestones
    SET percent_done = v_update.percent_done,
        status = CASE WHEN v_update.percent_done = 100 THEN 'Completed'::milestone_status_enum ELSE status END,
        version_number = version_number + 1,
        reviewed_at = now(), reviewed_by = p_reviewer_id, approval_notes = p_notes,
        last_update = now(), updated_at = now(),
        thumbnail_url = COALESCE(v_update.photo_urls[1], thumbnail_url)
    WHERE id = v_milestone.id;

    UPDATE projects
    SET percent_done = (SELECT COALESCE(round(SUM(percent_done * weight)::numeric / NULLIF(SUM(weight), 0)), 0)
                        FROM milestones
                        WHERE project_id = v_milestone.project_id AND is_archived = false AND status <> 'Cancelled'),
        updated_at = now()
    WHERE id = v_milestone.project_id;
  END IF;

  SELECT name INTO v_reviewer_name FROM profiles WHERE id = p_reviewer_id;

  INSERT INTO milestone_activity (organization_id, project_id, milestone_id, user_id, activity_type, message, metadata)
  VALUES (v_milestone.organization_id, v_milestone.project_id, v_milestone.id, p_reviewer_id,
          CASE WHEN p_decision = 'approved' THEN 'APPROVED' ELSE 'REJECTED' END,
          format('%s %s progress update of %s%% for "%s"', v_reviewer_name, v_verb, v_update.percent_done, v_milestone.name),
          jsonb_strip_nulls(jsonb_build_object(
            'update_id', p_update_id, 'percent_done', v_update.percent_done, 'review_type', p_decision,
            'approval_notes',     CASE WHEN p_decision = 'approved'  THEN p_notes END,
            'rejection_reason',   CASE WHEN p_decision <> 'approved' THEN p_notes END,
            'rejection_category', p_category)));

  INSERT INTO notifications (user_id, organization_id, title, body, type, reference_id)
  VALUES (v_update.agent_id, v_milestone.organization_id,
          CASE p_decision
            WHEN 'approved'          THEN 'Update Approved'
            WHEN 'changes_requested' THEN format('Changes requested for "%s"', v_milestone.name)
            WHEN 'rework_required'   THEN format('Rework required for "%s"', v_milestone.name)
            ELSE 'Update Rejected' END,
          CASE WHEN p_decision <> 'approved' AND COALESCE(trim(p_notes), '') <> ''
            THEN format('%s: %s', v_reviewer_name, p_notes)
            ELSE format('Your update of %s%% for "%s" was %s by %s.', v_update.percent_done, v_milestone.name, v_verb, v_reviewer_name) END,
          CASE WHEN p_decision = 'approved' THEN 'update_approved' ELSE 'update_rejected' END,
          v_milestone.project_id);
END $$;

REVOKE EXECUTE ON FUNCTION public.submit_milestone_update_v2(UUID, UUID, INTEGER, TEXT, TEXT[], DOUBLE PRECISION, DOUBLE PRECISION) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.review_milestone_update_v2(UUID, UUID, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.submit_milestone_update_v2(UUID, UUID, INTEGER, TEXT, TEXT[], DOUBLE PRECISION, DOUBLE PRECISION) TO service_role;
GRANT  EXECUTE ON FUNCTION public.review_milestone_update_v2(UUID, UUID, TEXT, TEXT, TEXT, INTEGER) TO service_role;
