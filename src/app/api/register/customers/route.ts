/**
 * GET /api/register/customers?q=名前の一部
 * 患者検索（自院のみ・最小情報: 氏名とカルテ番号だけ。電話・住所・生年月日は返さない）。
 */
import { authenticateRegister, registerJson, registerOptions } from "@/lib/register-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function OPTIONS() {
  return registerOptions();
}

export async function GET(request: Request) {
  const authResult = await authenticateRegister(request);
  if (!authResult.ok) return authResult.response;
  const { clinicId, service } = authResult.auth;

  const q = (new URL(request.url).searchParams.get("q") ?? "").trim();
  if (q.length < 1) return registerJson({ ok: true, customers: [] });

  // ilike のワイルドカードをエスケープして部分一致検索
  const escaped = q.replace(/[%_\\]/g, (m) => `\\${m}`);
  const { data, error } = await service
    .from("customers")
    .select("id, name, medical_record_number")
    .eq("clinic_id", clinicId)
    .ilike("name", `%${escaped}%`)
    .order("name", { ascending: true })
    .limit(20);
  if (error) return registerJson({ ok: false, error: "患者検索に失敗しました" }, 500);

  return registerJson({
    ok: true,
    customers: (data ?? []).map((c) => ({
      customer_id: c.id,
      customer_name: c.name,
      medical_record_number: c.medical_record_number ?? null,
    })),
  });
}
