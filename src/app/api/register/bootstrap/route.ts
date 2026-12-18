/**
 * GET /api/register/bootstrap?date=yyyy-MM-dd
 * Androidレジ起動時に必要な一式を、その院の分だけ返す。
 * - 院情報（領収書の院名・住所・TEL・レジ番号・インボイス番号）
 * - 今日の予約（氏名・カルテ番号・時刻・コース名のみ。電話・住所・生年月日は返さない）
 * - 実費メニュー（reservation_courses active・売上計上対象のみ）
 * - 支払区分 / 担当スタッフ / グッズ価格（院設定）/ 記帳モード
 * すべて clinic_id で絞る。他院のデータは返さない。
 */
import { authenticateRegister, registerJson, registerOptions } from "@/lib/register-server";
import { todayJst } from "@/lib/register-core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function OPTIONS() {
  return registerOptions();
}

export async function GET(request: Request) {
  const authResult = await authenticateRegister(request);
  if (!authResult.ok) return authResult.response;
  const { clinicId, service, clinic } = authResult.auth;

  const url = new URL(request.url);
  const dateParam = url.searchParams.get("date") ?? "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : todayJst();

  const [apptsRes, coursesRes, categoriesRes, staffRes] = await Promise.all([
    service
      .from("appointments")
      .select(
        "id, customer_id, start_time, end_time, is_first_visit, course_id, course_name, additional_courses, staff_id, checkin_status, customers(id, name, medical_record_number, clinic_id)",
      )
      .eq("clinic_id", clinicId)
      .neq("status", "cancelled")
      .gte("start_time", `${date}T00:00:00+09:00`)
      .lte("start_time", `${date}T23:59:59+09:00`)
      .order("start_time", { ascending: true }),
    service
      .from("reservation_courses")
      .select("id, name, duration_minutes, price, first_visit_price, price_note, category, sort_order, exclude_from_sales")
      .eq("clinic_id", clinicId)
      .eq("is_active", true)
      .order("sort_order", { ascending: true }),
    service
      .from("payment_categories")
      .select("key, label, sort_order")
      .eq("clinic_id", clinicId)
      .eq("is_active", true)
      .order("sort_order", { ascending: true }),
    service
      .from("reservation_staff")
      .select("id, name, sort_order")
      .eq("clinic_id", clinicId)
      .eq("is_active", true)
      .order("sort_order", { ascending: true }),
  ]);

  const appointments = (apptsRes.data ?? [])
    .map((a: Record<string, unknown>) => {
      const custRaw = a.customers as Record<string, unknown> | Record<string, unknown>[] | null;
      const cust = Array.isArray(custRaw) ? custRaw[0] : custRaw;
      // 念のため: 患者の clinic_id が自院と違う予約は返さない（混入防止の二重チェック）
      if (cust && cust.clinic_id && cust.clinic_id !== clinicId) return null;
      const additional = Array.isArray(a.additional_courses)
        ? (a.additional_courses as { course_name?: string | null }[])
            .map((c) => c?.course_name)
            .filter(Boolean)
        : [];
      return {
        appointment_id: a.id,
        customer_id: a.customer_id ?? cust?.id ?? null,
        customer_name: (cust?.name as string) ?? "",
        medical_record_number: (cust?.medical_record_number as string) ?? null,
        start_time: a.start_time,
        end_time: a.end_time,
        course_id: a.course_id ?? null,
        course_name: [a.course_name, ...additional].filter(Boolean).join("＋") || null,
        staff_id: a.staff_id ?? null,
        is_first_visit: a.is_first_visit === true,
        checkin_status: a.checkin_status ?? null,
      };
    })
    .filter((a) => a !== null && a.customer_name);

  const menus = (coursesRes.data ?? [])
    .filter((c: Record<string, unknown>) => c.exclude_from_sales !== true)
    .map((c: Record<string, unknown>) => ({
      course_id: c.id,
      name: c.name,
      duration_minutes: c.duration_minutes ?? null,
      price: typeof c.price === "number" ? c.price : null, // 税込。nullならレジで手入力
      first_visit_price: typeof c.first_visit_price === "number" ? c.first_visit_price : null,
      price_note: c.price_note ?? null,
      category: c.category ?? null,
    }));

  return registerJson({
    ok: true,
    date,
    clinic: {
      id: clinic.id,
      name: clinic.name,
      address: clinic.address,
      phone: clinic.phone,
      register_no: clinic.registerSettings.register_no,
      invoice_no: clinic.registerSettings.invoice_no,
      sales_input_mode: clinic.salesInputMode,
      tally_columns: clinic.salesInputMode === "tally" ? clinic.tallyColumns : [],
    },
    appointments,
    menus,
    payment_categories: categoriesRes.data ?? [],
    staff: staffRes.data ?? [],
    goods: clinic.registerSettings.goods,
  });
}
