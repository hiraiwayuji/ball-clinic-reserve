-- ============================================================
-- 院ごとの機能ON/OFF ＋ 新キャンセル待ち（waitlist v2）
-- ============================================================
-- 本人の指示（2026-12-13）:
--   - 機能を実装する/しないは院ごとに違うので、院単位でON/OFFを判断できるようにする。
--     新機能は既定OFF（feature_flags が空＝全部OFF）。
--   - キャンセル待ちは、時間の幅を患者さんが決める（いつでも／何時から何時まで）、
--     担当は「どちらでもよい」も選べる、何番目か・今日は難しい可能性を事前に知らせる。
--   - 空きの連絡から10分以内に返信がなければ、権利は次の患者さんへ移る。
--   - 取り消しはトークンリンクで後からでも簡単にできる。
--   - ボールとからだは別グループ。院をまたぐ比較・データ混在はしない（clinic_idで分離）。
--
-- 既存のキャンセル待ち（appointments.status='waiting'）はそのまま残す（新旧併存）。
-- セキュリティ方針（client_reports と同じ）:
--   - RLS は authenticated（その院の clinic_users）限定。anon から直接は読めない。
--   - 患者向け公開ページはサーバー側で service_role を使い、
--     clinic_id ＋ 推測不可能な token の一致で1件だけ扱う。一覧・検索の口は作らない。
-- ============================================================

-- ── 院ごとの機能フラグ ──────────────────────────────────────
ALTER TABLE public.clinic_settings
  ADD COLUMN IF NOT EXISTS feature_flags JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.clinic_settings.feature_flags IS
  '院ごとの機能ON/OFF。例 {"waitlist_v2":true,"line_survey":false,"questionnaire_editor":false}。キーが無い＝OFF（新機能は既定OFF）。';

-- 「今日は難しいかもしれません」を出す境目（その日の待ち人数）。
-- ボール接骨院は2名以上待ちでほとんど難しいため既定2。院ごとに変更できる。
ALTER TABLE public.clinic_settings
  ADD COLUMN IF NOT EXISTS waitlist_hard_threshold integer NOT NULL DEFAULT 2;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'clinic_settings_waitlist_hard_threshold_range'
  ) THEN
    ALTER TABLE public.clinic_settings
      ADD CONSTRAINT clinic_settings_waitlist_hard_threshold_range
      CHECK (waitlist_hard_threshold BETWEEN 1 AND 20);
  END IF;
END $$;

COMMENT ON COLUMN public.clinic_settings.waitlist_hard_threshold IS
  'キャンセル待ちで「今日は難しいかもしれません」を出す境目（その日の待ち人数）。既定2。';

-- ── 新キャンセル待ち ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.waitlist_entries (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id      UUID NOT NULL REFERENCES public.clinic_settings(id) ON DELETE CASCADE,
  desired_date   DATE NOT NULL,
  -- 時間の幅は患者さんが決める。NULL/NULL = いつでも大丈夫
  time_from      TIME,
  time_to        TIME,
  -- 希望スタッフ。NULL = どちらでもよい
  staff_id       UUID REFERENCES public.reservation_staff(id) ON DELETE SET NULL,
  -- 電話番号で既存患者と一致した場合だけ入る（LINE通知の宛先解決用）。新規の方はNULL
  customer_id    UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  name           TEXT NOT NULL,
  phone          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'waiting'
                 CHECK (status IN ('waiting', 'notified', 'confirmed', 'cancelled', 'expired')),
  notified_at    TIMESTAMPTZ,
  reply_deadline TIMESTAMPTZ,   -- notified_at + 10分。これを過ぎたら権利は次の方へ
  token          TEXT NOT NULL UNIQUE,  -- 推測不可能な文字列（確認・取り消しURLに載る）
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT waitlist_entries_token_len CHECK (char_length(token) >= 32),
  CONSTRAINT waitlist_entries_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  CONSTRAINT waitlist_entries_phone_len CHECK (char_length(phone) BETWEEN 9 AND 20),
  CONSTRAINT waitlist_entries_time_window CHECK (
    (time_from IS NULL AND time_to IS NULL)
    OR (time_from IS NOT NULL AND time_to IS NOT NULL AND time_from < time_to)
  )
);

CREATE INDEX IF NOT EXISTS idx_waitlist_entries_clinic_date
  ON public.waitlist_entries(clinic_id, desired_date, status, created_at);

ALTER TABLE public.waitlist_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS waitlist_entries_auth_all ON public.waitlist_entries;
CREATE POLICY waitlist_entries_auth_all ON public.waitlist_entries
  FOR ALL TO authenticated
  USING (clinic_id IN (SELECT clinic_id FROM public.clinic_users WHERE user_id = auth.uid()))
  WITH CHECK (clinic_id IN (SELECT clinic_id FROM public.clinic_users WHERE user_id = auth.uid()));

CREATE OR REPLACE FUNCTION public.set_waitlist_entries_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_waitlist_entries_updated_at ON public.waitlist_entries;
CREATE TRIGGER trg_waitlist_entries_updated_at
  BEFORE UPDATE ON public.waitlist_entries
  FOR EACH ROW EXECUTE FUNCTION public.set_waitlist_entries_updated_at();

COMMENT ON TABLE public.waitlist_entries IS
  '新キャンセル待ち（waitlist v2）。患者さんが時間の幅と担当希望（どちらでも可）を選んで申し込む。/waitlist で受付、/waitlist/<token> で確認・取り消し・空きへの返信。';
COMMENT ON COLUMN public.waitlist_entries.reply_deadline IS
  '空き連絡への返信期限（通知+10分）。過ぎたら expired にして次の方へ権利を移す。';
