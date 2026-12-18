/**
 * POST /api/register/transactions/:id/void … 会計取消
 * 削除せず voided にし、投影した cash_sales 行のマイナス行を立てる（RPC）。
 * 自院の会計だけ取消できる（clinic_id で絞る）。
 */
import { authenticateRegister, registerJson, registerOptions } from "@/lib/register-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function OPTIONS() {
  return registerOptions();
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const authResult = await authenticateRegister(request);
  if (!authResult.ok) return authResult.response;
  const { clinicId, userId, service } = authResult.auth;
  const { id } = await context.params;

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return registerJson({ ok: false, error: "会計IDが不正です" }, 400);
  }

  let reason: string | null = null;
  try {
    const body = (await request.json()) as { reason?: unknown };
    if (typeof body?.reason === "string") reason = body.reason.slice(0, 200);
  } catch {
    // 理由なし取消も可
  }

  const { data, error } = await service.rpc("register_void_transaction", {
    p_clinic_id: clinicId,
    p_transaction_id: id,
    p_voided_by: userId,
    p_reason: reason,
  });
  if (error) {
    console.error("[register] void transaction failed:", error.message);
    return registerJson({ ok: false, error: "取消に失敗しました" }, 500);
  }
  if (data?.ok !== true) {
    return registerJson({ ok: false, error: "会計が見つかりません" }, 404);
  }

  return registerJson({
    ok: true,
    already_voided: data.already_voided === true,
    transaction_id: data.id,
    receipt_no: data.receipt_no,
    status: data.status,
  });
}
