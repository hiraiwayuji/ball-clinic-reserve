/**
 * Androidレジ連携の純粋ロジック（検証・税率内訳・cash_sales投影）。
 *
 * 方針（2026-12-17 本人指示）:
 * - ボール接骨院専用にせず、からだ鍼灸整骨院でも同じ連携を使える院単位の土台にする。
 * - ただしボールとからだは別グループ。clinic_id はサーバー側（clinic_users＋
 *   デプロイ固定の NEXT_PUBLIC_CLINIC_ID）で確定し、クライアント申告は信用しない。
 *   このモジュールは clinic_id を一切受け取らず、金額・区分の整合だけを見る。
 * - 院ごとのON/OFFは feature_flags.android_register（既定OFF）。
 * - 保険者からの保険入金（insurance_payments）には触らない。窓口の保険自己負担は
 *   cash_sales の hoken 区分へ投影する。
 */

export const REGISTER_LINE_TYPES = [
  "hoken_copay", // 保険施術の一部負担金（非課税）
  "jihi",        // 実費施術（税込・10%）
  "goods",       // グッズ販売（税込・品目ごとに10%/8%）
  "hagukumi",    // 医療助成
  "jibaiseki",   // 自賠責・労災
  "harikyu_josei", // はりきゅう助成券
  "kankeisha",   // 関係者
  "other",       // その他
] as const;
export type RegisterLineType = (typeof REGISTER_LINE_TYPES)[number];

export const REGISTER_TENDER_TYPES = ["cash", "paypay", "dbarai", "aupay", "card", "other"] as const;
export type RegisterTenderType = (typeof REGISTER_TENDER_TYPES)[number];

/** line_type → cash_sales の支払区分キー（payment_categories.key）の既定対応 */
export const DEFAULT_CATEGORY_KEY: Record<RegisterLineType, string> = {
  hoken_copay: "hoken",
  jihi: "jihi",
  goods: "other", // 物販を自費施術に混ぜない。院設定で変更可
  hagukumi: "hagukumi",
  jibaiseki: "jibaiseki",
  harikyu_josei: "harikyu_josei",
  kankeisha: "kankeisha",
  other: "other",
};

/**
 * tally（窓口日計表）院での既定の列対応。
 * 列キーがその院の tally_columns に無い場合は通常区分キーへフォールバックする
 * （売上合計には乗るが日計表には出ない。院ごとの register_settings.tally_projection で上書きする）。
 * 例: からだ院は jihi をどの列（整体/鍼灸等）に入れるか院側確認が要るため既定では決め打ちしない。
 */
export const DEFAULT_TALLY_PROJECTION: Partial<Record<RegisterLineType, string>> = {
  hoken_copay: "hoken",
  goods: "buppan",
};

export type RegisterLineInput = {
  line_type: RegisterLineType;
  item_name: string;
  quantity: number;
  unit_price: number; // 税込（保険自己負担はそのまま）
  amount: number;
  tax_rate: 0 | 8 | 10;
  category_key: string;
  course_id: string | null;
  projection_key: string | null; // tally列の明示指定（任意）
  detail: Record<string, unknown> | null; // 保険明細など（保険証の記号番号は入れない）
};

export type RegisterTransactionInput = {
  idempotency_key: string;
  sale_date: string; // yyyy-MM-dd (JST)
  customer_name: string;
  customer_id: string | null;
  appointment_id: string | null;
  medical_record_number: string | null;
  staff_id: string | null;
  is_first_visit: boolean;
  total_amount: number;
  insurance_copay_amount: number;
  self_pay_amount: number;
  goods_amount: number;
  tax_breakdown: { rate: number; total: number; tax: number }[];
  tender_type: RegisterTenderType;
  received_amount: number | null;
  change_amount: number | null;
  device_id: string | null;
  lines: RegisterLineInput[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[a-z0-9_]{1,50}$/;

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}
function optUuid(v: unknown): string | null | undefined {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string" && UUID_RE.test(v)) return v;
  return undefined; // 不正
}
function optText(v: unknown, max: number): string | null | undefined {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string" && v.trim().length <= max) return v.trim();
  return undefined;
}

/** 税込金額の内消費税（税率別・切り捨て。レジ試作 calc.js と同じ計算） */
export function taxIncludedAmount(total: number, rate: number): number {
  if (!rate) return 0;
  return Math.floor((total * rate) / (100 + rate));
}

export function computeTaxBreakdown(lines: { amount: number; tax_rate: number }[]) {
  const byRate = new Map<number, number>();
  for (const l of lines) {
    if (l.tax_rate > 0 && l.amount > 0) byRate.set(l.tax_rate, (byRate.get(l.tax_rate) ?? 0) + l.amount);
  }
  return [...byRate.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([rate, total]) => ({ rate, total, tax: taxIncludedAmount(total, rate) }));
}

export type ValidateResult =
  | { ok: true; value: RegisterTransactionInput }
  | { ok: false; error: string };

/**
 * 会計確定ペイロードの検証・正規化。
 * 金額の合計・内訳はクライアント申告を信用せず、lines から再計算して突き合わせる。
 * todayJst 以外の日付は owner のみ（既存の売上記帳ルール踏襲）。
 */
export function validateRegisterTransaction(
  raw: unknown,
  opts: { todayJst: string; role: string },
): ValidateResult {
  const fail = (error: string): ValidateResult => ({ ok: false, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("リクエスト形式が不正です");
  const r = raw as Record<string, unknown>;

  if (typeof r.idempotency_key !== "string" || !UUID_RE.test(r.idempotency_key)) {
    return fail("idempotency_key（UUID）が必須です");
  }
  if (typeof r.sale_date !== "string" || !DATE_RE.test(r.sale_date)) return fail("sale_date が不正です");
  if (r.sale_date !== opts.todayJst && opts.role !== "owner") {
    return fail("当日以外の会計登録はオーナーのみ可能です");
  }
  const customerName = optText(r.customer_name, 100);
  if (!customerName) return fail("customer_name（宛名）が必須です");

  const customerId = optUuid(r.customer_id);
  const appointmentId = optUuid(r.appointment_id);
  const staffId = optUuid(r.staff_id);
  if (customerId === undefined || appointmentId === undefined || staffId === undefined) {
    return fail("customer_id / appointment_id / staff_id が不正です");
  }
  const mrn = optText(r.medical_record_number, 50);
  const deviceId = optText(r.device_id, 100);
  if (mrn === undefined || deviceId === undefined) return fail("medical_record_number / device_id が不正です");

  if (typeof r.tender_type !== "string" || !(REGISTER_TENDER_TYPES as readonly string[]).includes(r.tender_type)) {
    return fail("tender_type が不正です");
  }
  const received = r.received_amount ?? null;
  const change = r.change_amount ?? null;
  if ((received !== null && (!isInt(received) || received < 0)) ||
      (change !== null && (!isInt(change) || change < 0))) {
    return fail("received_amount / change_amount が不正です");
  }

  if (!Array.isArray(r.lines) || r.lines.length === 0 || r.lines.length > 100) {
    return fail("lines が必須です（1〜100行）");
  }
  const lines: RegisterLineInput[] = [];
  for (const rawLine of r.lines) {
    if (!rawLine || typeof rawLine !== "object") return fail("lines の形式が不正です");
    const l = rawLine as Record<string, unknown>;
    if (typeof l.line_type !== "string" || !(REGISTER_LINE_TYPES as readonly string[]).includes(l.line_type)) {
      return fail("line_type が不正です");
    }
    const lineType = l.line_type as RegisterLineType;
    const itemName = optText(l.item_name, 100);
    if (!itemName) return fail("item_name が必須です");
    const quantity = l.quantity ?? 1;
    if (!isInt(quantity) || quantity < 1 || quantity > 999) return fail("quantity が不正です");
    if (!isInt(l.unit_price) || l.unit_price < 0 || !isInt(l.amount) || l.amount < 0) {
      return fail("unit_price / amount が不正です");
    }
    if (l.amount !== l.unit_price * quantity) return fail("amount が unit_price × quantity と一致しません");
    const taxRate = l.tax_rate ?? (lineType === "hoken_copay" ? 0 : 10);
    if (taxRate !== 0 && taxRate !== 8 && taxRate !== 10) return fail("tax_rate は 0 / 8 / 10 のみです");
    if (lineType === "hoken_copay" && taxRate !== 0) return fail("保険自己負担は非課税（tax_rate=0）です");
    if (lineType === "goods" && taxRate === 0) return fail("グッズは課税（tax_rate=8 または 10）です");
    const categoryKey = typeof l.category_key === "string" && KEY_RE.test(l.category_key)
      ? l.category_key
      : DEFAULT_CATEGORY_KEY[lineType];
    const courseId = optUuid(l.course_id);
    if (courseId === undefined) return fail("course_id が不正です");
    const projectionKey = typeof l.projection_key === "string" && KEY_RE.test(l.projection_key)
      ? l.projection_key
      : null;
    const detail = l.detail && typeof l.detail === "object" && !Array.isArray(l.detail)
      ? (l.detail as Record<string, unknown>)
      : null;
    lines.push({
      line_type: lineType,
      item_name: itemName,
      quantity,
      unit_price: l.unit_price,
      amount: l.amount,
      tax_rate: taxRate as 0 | 8 | 10,
      category_key: categoryKey,
      course_id: courseId,
      projection_key: projectionKey,
      detail,
    });
  }

  const total = lines.reduce((s, l) => s + l.amount, 0);
  if (total <= 0) return fail("合計金額が0円です");
  if (isInt(r.total_amount) && r.total_amount !== total) return fail("total_amount が明細合計と一致しません");
  if (received !== null && received < total) return fail("預かり金が合計未満です");
  if (received !== null && change !== null && change !== received - total) {
    return fail("お釣りが一致しません");
  }

  return {
    ok: true,
    value: {
      idempotency_key: r.idempotency_key,
      sale_date: r.sale_date,
      customer_name: customerName,
      customer_id: customerId,
      appointment_id: appointmentId,
      medical_record_number: mrn,
      staff_id: staffId,
      is_first_visit: r.is_first_visit === true,
      total_amount: total,
      insurance_copay_amount: lines.filter((l) => l.line_type === "hoken_copay").reduce((s, l) => s + l.amount, 0),
      self_pay_amount: lines.filter((l) => l.line_type === "jihi").reduce((s, l) => s + l.amount, 0),
      goods_amount: lines.filter((l) => l.line_type === "goods").reduce((s, l) => s + l.amount, 0),
      tax_breakdown: computeTaxBreakdown(lines),
      tender_type: r.tender_type as RegisterTenderType,
      received_amount: received,
      change_amount: change,
      device_id: deviceId,
      lines,
    },
  };
}

export type ProjectionRow = {
  payment_type: string; // cash_sales.payment_type（tally院は "tally:<列キー>"）
  category_key: string;
  amount: number;
  /** tally列に対応付けできず通常区分キーで投影した場合 true（日計表には出ない） */
  projection_fallback: boolean;
};

/**
 * cash_sales への投影行を作る（区分ごとに集約。0円区分は行を作らない）。
 * - per_patient: payment_type = 区分キー
 * - tally: payment_type = "tally:<列キー>"。列対応は
 *   line.projection_key > 院設定 tally_projection[line_type] > 既定対応 の順。
 *   対応する列がその院に無ければ通常区分キーで投影し fallback を立てる。
 */
export function buildProjectionRows(
  lines: RegisterLineInput[],
  opts: {
    salesInputMode: string | null | undefined;
    tallyColumnKeys: string[];
    tallyProjection?: Partial<Record<string, string>> | null;
  },
): ProjectionRow[] {
  const isTally = opts.salesInputMode === "tally";
  const columnKeys = new Set(opts.tallyColumnKeys);
  const agg = new Map<string, ProjectionRow>();
  for (const l of lines) {
    if (l.amount <= 0) continue;
    let paymentType = l.category_key;
    let fallback = false;
    if (isTally) {
      const mapped = l.projection_key
        ?? opts.tallyProjection?.[l.line_type]
        ?? DEFAULT_TALLY_PROJECTION[l.line_type]
        ?? null;
      if (mapped && columnKeys.has(mapped)) {
        paymentType = `tally:${mapped}`;
      } else {
        fallback = true;
      }
    }
    const key = `${paymentType}|${l.category_key}|${fallback}`;
    const prev = agg.get(key);
    if (prev) prev.amount += l.amount;
    else agg.set(key, { payment_type: paymentType, category_key: l.category_key, amount: l.amount, projection_fallback: fallback });
  }
  return [...agg.values()];
}

/** clinic_settings.register_settings（院ごとのレジ設定）の正規化 */
export type RegisterClinicSettings = {
  register_no: string | null;
  invoice_no: string | null;
  goods: { name: string; amount: number | null; taxRate: 8 | 10 }[];
  tally_projection: Partial<Record<string, string>>;
};

export function normalizeRegisterSettings(raw: unknown): RegisterClinicSettings {
  const out: RegisterClinicSettings = { register_no: null, invoice_no: null, goods: [], tally_projection: {} };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.register_no === "string" && r.register_no.trim()) out.register_no = r.register_no.trim().slice(0, 20);
  if (typeof r.invoice_no === "string" && r.invoice_no.trim()) out.invoice_no = r.invoice_no.trim().slice(0, 20);
  if (Array.isArray(r.goods)) {
    for (const g of r.goods.slice(0, 50)) {
      if (!g || typeof g !== "object") continue;
      const item = g as Record<string, unknown>;
      if (typeof item.name !== "string" || !item.name.trim()) continue;
      out.goods.push({
        name: item.name.trim().slice(0, 100),
        amount: isInt(item.amount) && item.amount > 0 ? item.amount : null,
        taxRate: item.taxRate === 8 ? 8 : 10,
      });
    }
  }
  if (r.tally_projection && typeof r.tally_projection === "object" && !Array.isArray(r.tally_projection)) {
    for (const [k, v] of Object.entries(r.tally_projection as Record<string, unknown>)) {
      if ((REGISTER_LINE_TYPES as readonly string[]).includes(k) && typeof v === "string" && KEY_RE.test(v)) {
        out.tally_projection[k] = v;
      }
    }
  }
  return out;
}

/** Asia/Tokyo の今日 (yyyy-MM-dd) */
export function todayJst(now: Date = new Date()): string {
  const jst = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  return `${jst.getFullYear()}-${String(jst.getMonth() + 1).padStart(2, "0")}-${String(jst.getDate()).padStart(2, "0")}`;
}
