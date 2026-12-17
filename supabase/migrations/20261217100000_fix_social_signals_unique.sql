-- Migration: Fix social engagement failures
-- Date: 2026-12-17
--
-- Problem:
--   The social signal triggers insert into social_user_signals with
--   ON CONFLICT (user_id, post_id, signal_type), but the table has no unique
--   constraint on those columns. Every like, view, comment, bookmark and share
--   signal insert failed, so the whole engagement action failed.
--
-- Fix:
--   1. Remove duplicate signal rows (keep one per user/post/signal type).
--   2. Add the UNIQUE constraint expected by the triggers.
--   3. Make signal triggers skip silently when the user has no social profile,
--      so they never block the core engagement action.
--   4. Ensure increment_post_shares RPC exists and is callable by authenticated
--      users (sharing is not allowed to update another user's post directly).

-- 1. Deduplicate existing signals
DELETE FROM public.social_user_signals a
USING public.social_user_signals b
WHERE a.ctid < b.ctid
  AND a.user_id = b.user_id
  AND a.post_id = b.post_id
  AND a.signal_type = b.signal_type;

-- 2. Add the unique constraint if missing
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.social_user_signals'::regclass
      AND contype = 'u'
      AND conname = 'social_user_signals_user_post_type_unique'
  ) THEN
    ALTER TABLE public.social_user_signals
      ADD CONSTRAINT social_user_signals_user_post_type_unique
      UNIQUE (user_id, post_id, signal_type);
  END IF;
END $$;

-- 3. Guard signal triggers against missing social profile rows
CREATE OR REPLACE FUNCTION public.record_like_signal()
RETURNS TRIGGER AS $$
DECLARE
  post_categories text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.social_users WHERE id = NEW.user_id) THEN
    RETURN NEW;
  END IF;

  SELECT ai_categories INTO post_categories FROM public.social_posts WHERE id = NEW.post_id;

  INSERT INTO public.social_user_signals (user_id, post_id, signal_type, signal_value, categories)
  VALUES (NEW.user_id, NEW.post_id, 'like', 1.0, COALESCE(post_categories, '{}'))
  ON CONFLICT (user_id, post_id, signal_type) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.record_bookmark_signal()
RETURNS TRIGGER AS $$
DECLARE
  post_categories text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.social_users WHERE id = NEW.user_id) THEN
    RETURN NEW;
  END IF;

  SELECT ai_categories INTO post_categories FROM public.social_posts WHERE id = NEW.post_id;

  INSERT INTO public.social_user_signals (user_id, post_id, signal_type, signal_value, categories)
  VALUES (NEW.user_id, NEW.post_id, 'bookmark', 2.0, COALESCE(post_categories, '{}'))
  ON CONFLICT (user_id, post_id, signal_type) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.record_comment_signal()
RETURNS TRIGGER AS $$
DECLARE
  post_categories text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.social_users WHERE id = NEW.author_id) THEN
    RETURN NEW;
  END IF;

  SELECT ai_categories INTO post_categories FROM public.social_posts WHERE id = NEW.post_id;

  INSERT INTO public.social_user_signals (user_id, post_id, signal_type, signal_value, categories)
  VALUES (NEW.author_id, NEW.post_id, 'comment', 1.5, COALESCE(post_categories, '{}'))
  ON CONFLICT (user_id, post_id, signal_type) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.record_share_signal()
RETURNS TRIGGER AS $$
DECLARE
  post_categories text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.social_users WHERE id = NEW.user_id) THEN
    RETURN NEW;
  END IF;

  SELECT ai_categories INTO post_categories FROM public.social_posts WHERE id = NEW.original_post_id;

  INSERT INTO public.social_user_signals (user_id, post_id, signal_type, signal_value, categories)
  VALUES (NEW.user_id, NEW.original_post_id, 'share', 3.0, COALESCE(post_categories, '{}'))
  ON CONFLICT (user_id, post_id, signal_type) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.record_view_signal()
RETURNS TRIGGER AS $$
DECLARE
  post_categories text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.social_users WHERE id = NEW.user_id) THEN
    RETURN NEW;
  END IF;

  SELECT ai_categories INTO post_categories FROM public.social_posts WHERE id = NEW.post_id;

  INSERT INTO public.social_user_signals (user_id, post_id, signal_type, signal_value, categories)
  VALUES (NEW.user_id, NEW.post_id, 'view', 0.3, COALESCE(post_categories, '{}'))
  ON CONFLICT (user_id, post_id, signal_type) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 4. Ensure share counter RPC exists and is callable
CREATE OR REPLACE FUNCTION public.increment_post_shares(p_post_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.social_posts
  SET shares_count = COALESCE(shares_count, 0) + 1
  WHERE id = p_post_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.increment_post_shares(uuid) TO authenticated;
