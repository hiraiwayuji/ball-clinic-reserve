-- ============================================================
-- Androidレジ連携（接骨院ツール大型アップデートの土台）
-- ============================================================
-- 本人の指示（2026-12-17）:
--   - ボール接骨院専用にせず、からだ鍼灸整骨院でも同じレジ連携を使える
--     院単位の設計にする。機能ON/OFFは feature_flags.android_register（既定OFF）。
--   - ボールとからだは別グループ。患者・予約・売上・メニュー・院情報は
--     clinic_id で厳密に分離し、他院のデータが見えない・混ざらないこと。
--     1画面比較のような横断表示は作らない。
--   - からだ院への実導入はこのマイグレーションの範囲外（藤川先生側の確認が別途要る）。
--
-- 設計:
--   - 正本は register_transactions ＋ register_transaction_lines。
--     確定時に cash_sales へ区分ごとに投影する（既存の集計にそのまま乗る）。
--   - 保険者からの保険入金（insurance_payments）には触らない。
--     窓口の保険自己負担は cash_sales の hoken 区分。
--   - 二重登録防止は (clinic_id, idempotency_key) UNIQUE。
--     同じキーの再送は既存トランザクションを返し、再投影しない。
--   - 領収書番号はサーバー採番（clinic_id × 日付の連番）。
--   - 取消は削除せず voided ＋ 投影行のマイナス行を立てる（帳簿が追える）。
--   - 書き込みは API（service_role）経由の RPC のみ。Android/レジ側に
--     service_role キーは入れない。認証は Supabase Auth Bearer。
--   - 患者情報は最小限（氏名・カルテ番号）。電話・住所・生年月日・
--     保険証の記号番号は保存しない。
-- ============================================================

-- ── 院ごとのレジ設定（領収書のレジ番号・インボイス番号・グッズ価格・tally列対応） ──
ALTER TABLE public.clinic_settings
  ADD COLUMN IF NOT EXISTS register_settings JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.clinic_settings.register_settings IS
  'Androidレジの院ごとの設定。例 {"register_no":"0008","invoice_no":null,"goods":[{"name":"テーピング","amount":800,"taxRate":10}],"tally_projection":{"jihi":"seitai","goods":"buppan"}}。feature_flags.android_register が true の院だけレジAPIが有効。';

COMMENT ON COLUMN public.clinic_settings.feature_flags IS
  '院ごとの機能ON/OFF。例 {"waitlist_v2":true,"android_register":false}。キーが無い＝OFF（新機能は既定OFF）。';

-- ── レジ会計の正本 ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.register_transactions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id               UUID NOT NULL REFERENCES public.clinic_settings(id) ON DELETE CASCADE,
  idempotency_key         UUID NOT NULL,
  receipt_no              TEXT NOT NULL,
  sale_date               DATE NOT NULL,
  customer_id             UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  appointment_id          UUID REFERENCES public.appointments(id) ON DELETE SET NULL,
  customer_name           TEXT NOT NULL,
  medical_record_number   TEXT,
  staff_id                UUID REFERENCES public.reservation_staff(id) ON DELETE SET NULL,
  is_first_visit          BOOLEAN NOT NULL DEFAULT FALSE,
  total_amount            INTEGER NOT NULL CHECK (total_amount > 0),
  insurance_copay_amount  INTEGER NOT NULL DEFAULT 0 CHECK (insurance_copay_amount >= 0),
  self_pay_amount         INTEGER NOT NULL DEFAULT 0 CHECK (self_pay_amount >= 0),
  goods_amount            INTEGER NOT NULL DEFAULT 0 CHECK (goods_amount >= 0),
  tax_breakdown           JSONB NOT NULL DEFAULT '[]'::jsonb,
  tender_type             TEXT NOT NULL CHECK (tender_type IN ('cash','paypay','dbarai','aupay','card','other')),
  received_amount         INTEGER CHECK (received_amount IS NULL OR received_amount >= 0),
  change_amount           INTEGER CHECK (change_amount IS NULL OR change_amount >= 0),
  status                  TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','voided')),
  void_reason             TEXT,
  device_id               TEXT,
  created_by              UUID,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_at               TIMESTAMPTZ,
  voided_by               UUID,
  CONSTRAINT register_transactions_idempotency_unique UNIQUE (clinic_id, idempotency_key),
  CONSTRAINT register_transactions_receipt_unique UNIQUE (clinic_id, receipt_no),
  CONSTRAINT register_transactions_name_len CHECK (char_length(btrim(customer_name)) BETWEEN 1 AND 100)
);

CREATE INDEX IF NOT EXISTS idx_register_transactions_clinic_date
  ON public.register_transactions(clinic_id, sale_date, created_at);
CREATE INDEX IF NOT EXISTS idx_register_transactions_clinic_customer
  ON public.register_transactions(clinic_id, customer_id);

CREATE TABLE IF NOT EXISTS public.register_transaction_lines (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id  UUID NOT NULL REFERENCES public.register_transactions(id) ON DELETE CASCADE,
  clinic_id       UUID NOT NULL REFERENCES public.clinic_settings(id) ON DELETE CASCADE,
  line_type       TEXT NOT NULL CHECK (line_type IN
                    ('hoken_copay','jihi','goods','hagukumi','jibaiseki','harikyu_josei','kankeisha','other')),
  category_key    TEXT NOT NULL,
  item_name       TEXT NOT NULL,
  course_id       UUID REFERENCES public.reservation_courses(id) ON DELETE SET NULL,
  quantity        INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 999),
  unit_price      INTEGER NOT NULL CHECK (unit_price >= 0),
  amount          INTEGER NOT NULL CHECK (amount >= 0),
  tax_rate        INTEGER NOT NULL DEFAULT 10 CHECK (tax_rate IN (0, 8, 10)),
  detail          JSONB,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT register_transaction_lines_amount_eq_check CHECK (amount = unit_price * quantity)
);

CREATE INDEX IF NOT EXISTS idx_register_transaction_lines_tx
  ON public.register_transaction_lines(transaction_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_register_transaction_lines_clinic
  ON public.register_transaction_lines(clinic_id);

-- 投影した cash_sales 行の対応表（取消時のマイナス行・監査用）
CREATE TABLE IF NOT EXISTS public.register_transaction_projections (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id  UUID NOT NULL REFERENCES public.register_transactions(id) ON DELETE CASCADE,
  clinic_id       UUID NOT NULL REFERENCES public.clinic_settings(id) ON DELETE CASCADE,
  cash_sale_id    UUID,
  payment_type    TEXT NOT NULL,
  category_key    TEXT NOT NULL,
  amount          INTEGER NOT NULL,
  is_void_reversal BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_register_projections_tx
  ON public.register_transaction_projections(transaction_id);
CREATE INDEX IF NOT EXISTS idx_register_projections_clinic
  ON public.register_transaction_projections(clinic_id);

-- 領収書番号の採番カウンタ（院 × 日付）
CREATE TABLE IF NOT EXISTS public.register_receipt_counters (
  clinic_id UUID NOT NULL REFERENCES public.clinic_settings(id) ON DELETE CASCADE,
  sale_date DATE NOT NULL,
  last_no   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (clinic_id, sale_date)
);

-- ── RLS: その院の clinic_users だけが読める。書き込みは RPC（service_role）のみ ──
ALTER TABLE public.register_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.register_transaction_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.register_transaction_projections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.register_receipt_counters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS register_transactions_select_own_clinic ON public.register_transactions;
CREATE POLICY register_transactions_select_own_clinic ON public.register_transactions
  FOR SELECT TO authenticated
  USING (clinic_id IN (SELECT clinic_id FROM public.clinic_users WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS register_transaction_lines_select_own_clinic ON public.register_transaction_lines;
CREATE POLICY register_transaction_lines_select_own_clinic ON public.register_transaction_lines
  FOR SELECT TO authenticated
  USING (clinic_id IN (SELECT clinic_id FROM public.clinic_users WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS register_projections_select_own_clinic ON public.register_transaction_projections;
CREATE POLICY register_projections_select_own_clinic ON public.register_transaction_projections
  FOR SELECT TO authenticated
  USING (clinic_id IN (SELECT clinic_id FROM public.clinic_users WHERE user_id = auth.uid()));
-- register_receipt_counters はポリシー無し＝authenticated からは一切触れない（RPC経由のみ）

-- ── 会計確定 RPC（同一トランザクションで正本＋投影） ──────────
-- p_payload は API 側で検証・正規化済みの JSON（register-core.ts）。
-- clinic_id は API が clinic_users から確定したものを渡す（クライアント申告は使わない）。
CREATE OR REPLACE FUNCTION public.register_create_transaction(
  p_clinic_id UUID,
  p_created_by UUID,
  p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing public.register_transactions%ROWTYPE;
  v_tx public.register_transactions%ROWTYPE;
  v_seq INTEGER;
  v_receipt_no TEXT;
  v_line JSONB;
  v_proj JSONB;
  v_cash_sale_id UUID;
  v_sale_date DATE := (p_payload->>'sale_date')::DATE;
  v_memo TEXT;
BEGIN
  -- 冪等: 同じキーが既にあれば既存を返して再投影しない
  SELECT * INTO v_existing
    FROM public.register_transactions
   WHERE clinic_id = p_clinic_id
     AND idempotency_key = (p_payload->>'idempotency_key')::UUID;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'duplicated', TRUE,
      'id', v_existing.id,
      'receipt_no', v_existing.receipt_no,
      'status', v_existing.status,
      'total_amount', v_existing.total_amount
    );
  END IF;

  -- 領収書番号をサーバー採番（院×日付の連番、行ロックで直列化）
  INSERT INTO public.register_receipt_counters (clinic_id, sale_date, last_no)
  VALUES (p_clinic_id, v_sale_date, 1)
  ON CONFLICT (clinic_id, sale_date)
  DO UPDATE SET last_no = public.register_receipt_counters.last_no + 1
  RETURNING last_no INTO v_seq;
  v_receipt_no := to_char(v_sale_date, 'YYYYMMDD') || '-' || lpad(v_seq::TEXT, 4, '0');

  INSERT INTO public.register_transactions (
    clinic_id, idempotency_key, receipt_no, sale_date,
    customer_id, appointment_id, customer_name, medical_record_number,
    staff_id, is_first_visit, total_amount, insurance_copay_amount,
    self_pay_amount, goods_amount, tax_breakdown, tender_type,
    received_amount, change_amount, device_id, created_by
  ) VALUES (
    p_clinic_id,
    (p_payload->>'idempotency_key')::UUID,
    v_receipt_no,
    v_sale_date,
    NULLIF(p_payload->>'customer_id', '')::UUID,
    NULLIF(p_payload->>'appointment_id', '')::UUID,
    p_payload->>'customer_name',
    NULLIF(p_payload->>'medical_record_number', ''),
    NULLIF(p_payload->>'staff_id', '')::UUID,
    COALESCE((p_payload->>'is_first_visit')::BOOLEAN, FALSE),
    (p_payload->>'total_amount')::INTEGER,
    COALESCE((p_payload->>'insurance_copay_amount')::INTEGER, 0),
    COALESCE((p_payload->>'self_pay_amount')::INTEGER, 0),
    COALESCE((p_payload->>'goods_amount')::INTEGER, 0),
    COALESCE(p_payload->'tax_breakdown', '[]'::jsonb),
    p_payload->>'tender_type',
    NULLIF(p_payload->>'received_amount', '')::INTEGER,
    NULLIF(p_payload->>'change_amount', '')::INTEGER,
    NULLIF(p_payload->>'device_id', ''),
    p_created_by
  )
  ON CONFLICT (clinic_id, idempotency_key) DO NOTHING
  RETURNING * INTO v_tx;

  IF v_tx.id IS NULL THEN
    -- 同時送信で競合した場合は勝った側の既存行を返す
    SELECT * INTO v_existing
      FROM public.register_transactions
     WHERE clinic_id = p_clinic_id
       AND idempotency_key = (p_payload->>'idempotency_key')::UUID;
    RETURN jsonb_build_object(
      'duplicated', TRUE,
      'id', v_existing.id,
      'receipt_no', v_existing.receipt_no,
      'status', v_existing.status,
      'total_amount', v_existing.total_amount
    );
  END IF;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_payload->'lines')
  LOOP
    INSERT INTO public.register_transaction_lines (
      transaction_id, clinic_id, line_type, category_key, item_name,
      course_id, quantity, unit_price, amount, tax_rate, detail, sort_order
    ) VALUES (
      v_tx.id, p_clinic_id,
      v_line->>'line_type',
      v_line->>'category_key',
      v_line->>'item_name',
      NULLIF(v_line->>'course_id', '')::UUID,
      COALESCE((v_line->>'quantity')::INTEGER, 1),
      (v_line->>'unit_price')::INTEGER,
      (v_line->>'amount')::INTEGER,
      COALESCE((v_line->>'tax_rate')::INTEGER, 10),
      v_line->'detail',
      COALESCE((v_line->>'sort_order')::INTEGER, 0)
    );
  END LOOP;

  -- cash_sales へ投影（区分ごとに集約済みの行を API が渡す）
  v_memo := jsonb_build_object(
    'source', 'android_register',
    'transaction_id', v_tx.id,
    'receipt_no', v_tx.receipt_no,
    'medicalRecordNumber', COALESCE(v_tx.medical_record_number, ''),
    'tender_type', v_tx.tender_type
  )::TEXT;

  FOR v_proj IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'projections', '[]'::jsonb))
  LOOP
    INSERT INTO public.cash_sales (
      clinic_id, sale_date, customer_name, treatment_fee, memo,
      is_first_visit, payment_type, payment_types, staff_id
    ) VALUES (
      p_clinic_id,
      v_sale_date,
      v_tx.customer_name,
      (v_proj->>'amount')::INTEGER,
      v_memo,
      v_tx.is_first_visit,
      v_proj->>'payment_type',
      ARRAY[v_proj->>'payment_type'],
      v_tx.staff_id
    ) RETURNING id INTO v_cash_sale_id;

    INSERT INTO public.register_transaction_projections (
      transaction_id, clinic_id, cash_sale_id, payment_type, category_key, amount
    ) VALUES (
      v_tx.id, p_clinic_id, v_cash_sale_id,
      v_proj->>'payment_type', v_proj->>'category_key',
      (v_proj->>'amount')::INTEGER
    );
  END LOOP;

  RETURN jsonb_build_object(
    'duplicated', FALSE,
    'id', v_tx.id,
    'receipt_no', v_tx.receipt_no,
    'status', v_tx.status,
    'total_amount', v_tx.total_amount
  );
END;
$$;

-- ── 取消 RPC（削除せず voided ＋ 投影のマイナス行） ──────────
CREATE OR REPLACE FUNCTION public.register_void_transaction(
  p_clinic_id UUID,
  p_transaction_id UUID,
  p_voided_by UUID,
  p_reason TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tx public.register_transactions%ROWTYPE;
  v_proj public.register_transaction_projections%ROWTYPE;
  v_cash_sale_id UUID;
  v_memo TEXT;
BEGIN
  SELECT * INTO v_tx
    FROM public.register_transactions
   WHERE id = p_transaction_id AND clinic_id = p_clinic_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'not_found');
  END IF;
  IF v_tx.status = 'voided' THEN
    RETURN jsonb_build_object('ok', TRUE, 'already_voided', TRUE,
      'id', v_tx.id, 'receipt_no', v_tx.receipt_no, 'status', v_tx.status);
  END IF;

  UPDATE public.register_transactions
     SET status = 'voided',
         void_reason = NULLIF(btrim(COALESCE(p_reason, '')), ''),
         voided_at = NOW(),
         voided_by = p_voided_by
   WHERE id = v_tx.id;

  v_memo := jsonb_build_object(
    'source', 'android_register_void',
    'transaction_id', v_tx.id,
    'receipt_no', v_tx.receipt_no,
    'medicalRecordNumber', COALESCE(v_tx.medical_record_number, ''),
    'tender_type', v_tx.tender_type
  )::TEXT;

  FOR v_proj IN
    SELECT * FROM public.register_transaction_projections
     WHERE transaction_id = v_tx.id AND is_void_reversal = FALSE
  LOOP
    INSERT INTO public.cash_sales (
      clinic_id, sale_date, customer_name, treatment_fee, memo,
      is_first_visit, payment_type, payment_types, staff_id
    ) VALUES (
      p_clinic_id,
      v_tx.sale_date,
      v_tx.customer_name,
      -v_proj.amount,
      v_memo,
      v_tx.is_first_visit,
      v_proj.payment_type,
      ARRAY[v_proj.payment_type],
      v_tx.staff_id
    ) RETURNING id INTO v_cash_sale_id;

    INSERT INTO public.register_transaction_projections (
      transaction_id, clinic_id, cash_sale_id, payment_type, category_key, amount, is_void_reversal
    ) VALUES (
      v_tx.id, p_clinic_id, v_cash_sale_id,
      v_proj.payment_type, v_proj.category_key, -v_proj.amount, TRUE
    );
  END LOOP;

  RETURN jsonb_build_object('ok', TRUE, 'already_voided', FALSE,
    'id', v_tx.id, 'receipt_no', v_tx.receipt_no, 'status', 'voided');
END;
$$;

-- RPC は API（service_role）からのみ実行可能にする
REVOKE ALL ON FUNCTION public.register_create_transaction(UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.register_void_transaction(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_create_transaction(UUID, UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.register_void_transaction(UUID, UUID, UUID, TEXT) TO service_role;

COMMENT ON TABLE public.register_transactions IS
  'Androidレジ会計の正本。clinic_idで院分離。確定時にcash_salesへ投影。取消はvoided＋マイナス投影。insurance_paymentsには触らない。';
COMMENT ON TABLE public.register_transaction_lines IS
  'レジ明細行。line_type=goodsはグッズ（数量・単価・税率8/10）。hoken_copayは非課税。';
