/**
 * POST /api/register/transactions … 会計確定
 *   冪等キーで二重登録防止、領収書番号サーバー採番、
 *   register_transactions＋lines 保存、cash_sales へ区分ごと投影（RPCで同一トランザクション）。
 *   sales_input_mode が tally の院は tally:<列キー> 形式で投影する。
 * GET /api/register/transactions?date=yyyy-MM-dd … 当日一覧（再印刷・確認用、自院のみ）
 *
 * clinic_id は認証（clinic_users＋デプロイ固定）で確定し、リクエスト内の値は使わない。
 * customer_id / appointment_id / staff_id / course_id は自院のものか検証する。
 */
import { authenticateRegister, registerJson, registerOptions } from "@/lib/register-server";
import {
  buildProjectionRows,
  todayJst,
  validateRegisterTransaction,
} from "@/lib/register-core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function OPTIONS() {
  return registerOptions();
}

export async function POST(request: Request) {
  const authResult = await authenticateRegister(request);
  if (!authResult.ok) return authResult.response;
  const { clinicId, userId, role, service, clinic } = authResult.auth;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return registerJson({ ok: false, error: "リクエスト形式が不正です" }, 400);
  }

  const validated = validateRegisterTransaction(body, { todayJst: todayJst(), role });
  if (!validated.ok) return registerJson({ ok: false, error: validated.error }, 400);
  const tx = validated.value;

  // 紐付けIDが自院のものか検証（他院の患者・予約・スタッフ・コースを混ぜない）
  const checks: Promise<boolean>[] = [];
  if (tx.customer_id) {
    checks.push(
      Promise.resolve(
        service.from("customers").select("id").eq("id", tx.customer_id).eq("clinic_id", clinicId).maybeSingle(),
      ).then((r) => !!r.data),
    );
  }
  if (tx.appointment_id) {
    checks.push(
      Promise.resolve(
        service.from("appointments").select("id").eq("id", tx.appointment_id).eq("clinic_id", clinicId).maybeSingle(),
      ).then((r) => !!r.data),
    );
  }
  if (tx.staff_id) {
    checks.push(
      Promise.resolve(
        service.from("reservation_staff").select("id").eq("id", tx.staff_id).eq("clinic_id", clinicId).maybeSingle(),
      ).then((r) => !!r.data),
    );
  }
  const courseIds = [...new Set(tx.lines.map((l) => l.course_id).filter(Boolean))] as string[];
  if (courseIds.length > 0) {
    checks.push(
      Promise.resolve(
        service.from("reservation_courses").select("id").eq("clinic_id", clinicId).in("id", courseIds),
      ).then((r) => (r.data?.length ?? 0) === courseIds.length),
    );
  }
  const results = await Promise.all(checks);
  if (results.some((ok) => !ok)) {
    return registerJson({ ok: false, error: "紐付け先がこの院のデータではありません" }, 400);
  }

  const projections = buildProjectionRows(tx.lines, {
    salesInputMode: clinic.salesInputMode,
    tallyColumnKeys: clinic.tallyColumns.map((c) => c.key),
    tallyProjection: clinic.registerSettings.tally_projection,
  });

  const payload = {
    ...tx,
    lines: tx.lines.map((l, i) => ({ ...l, sort_order: i })),
    projections,
  };

  const { data, error } = await service.rpc("register_create_transaction", {
    p_clinic_id: clinicId,
    p_created_by: userId,
    p_payload: payload,
  });
  if (error) {
    console.error("[register] create transaction failed:", error.message);
    return registerJson({ ok: false, error: "会計の登録に失敗しました" }, 500);
  }

  return registerJson({
    ok: true,
    duplicated: data?.duplicated === true,
    transaction_id: data?.id,
    receipt_no: data?.receipt_no,
    status: data?.status,
    total_amount: data?.total_amount,
    sales_input_mode: clinic.salesInputMode,
    projection_fallback: projections.some((p) => p.projection_fallback),
  });
}

export async function GET(request: Request) {
  const authResult = await authenticateRegister(request);
  if (!authResult.ok) return authResult.response;
  const { clinicId, service } = authResult.auth;

  const dateParam = new URL(request.url).searchParams.get("date") ?? "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : todayJst();

  const { data, error } = await service
    .from("register_transactions")
    .select(
      "id, receipt_no, sale_date, customer_name, medical_record_number, total_amount, insurance_copay_amount, self_pay_amount, goods_amount, tax_breakdown, tender_type, received_amount, change_amount, status, created_at",
    )
    .eq("clinic_id", clinicId)
    .eq("sale_date", date)
    .order("created_at", { ascending: true });
  if (error) return registerJson({ ok: false, error: "会計一覧の取得に失敗しました" }, 500);

  return registerJson({ ok: true, date, transactions: data ?? [] });
}
