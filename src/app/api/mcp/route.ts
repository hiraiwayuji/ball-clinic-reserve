/**
 * 接骨院ツール予約 MCP サーバー（読み取り専用・最小実装）
 *
 * Muse のカスタムコネクタ（custom.ball-clinic-reserve）から
 * Streamable HTTP / JSON-RPC で呼ばれる。依存追加なしの手書き実装で、
 * 既存クライアントの要求（initialize → notifications/initialized に 202 →
 * tools/list / tools/call、ステートレス）だけを満たす。
 *
 * 安全側の決まり:
 * - Bearer 認証: 環境変数 MCP_API_KEY と定数時間比較。不一致は 401、
 *   未設定なら 503（fail-closed）。この env はボール院プロジェクトにだけ設定する。
 * - ボール院デプロイ以外（からだ等）では 404 を返し、他院データを一切返さない。
 *   同一リポジトリを複数院で使う構成のため、ここが他院漏れ防止の要。
 * - clinic_id は呼び出し側から受け取らず PUBLIC_CLINIC_ID で固定する。
 * - 患者名・電話番号は select しない（customers を join しない）。
 * - 書き込み系ツールは持たない。DB はサーバー側のみ service role を使う。
 */
import { NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";
import { PUBLIC_CLINIC_ID } from "@/lib/default-clinic-id";
import { CLINIC_CONFIG } from "@/lib/clinic-config";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const CLINIC_ID = PUBLIC_CLINIC_ID;

type Row = Record<string, unknown>;

// ───────────────────────── 共通ユーティリティ ─────────────────────────

function getSupabase(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("サーバー設定エラー（DB接続情報が未設定です）");
  return createClient(url, key, { auth: { persistSession: false } });
}

/** JSTでの「今日」(yyyy-MM-dd)。Vercel の実行環境は UTC なので日付判定は必ずこれ。 */
function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

const jstHm = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Tokyo",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** ISO時刻 → JST "HH:MM"（不正値は null） */
function hmJst(iso: unknown): string | null {
  if (typeof iso !== "string" || !iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : jstHm.format(d);
}

/** "HH:MM:SS" / "HH:MM" → "HH:MM"（未設定は null） */
function normTime(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const t = v.trim();
  return t.length >= 5 ? t.slice(0, 5) : t;
}

function isValidDateStr(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function requireDate(v: unknown, field: string): string {
  if (!isValidDateStr(v)) {
    throw new Error(`${field} は YYYY-MM-DD 形式の日付で指定してください`);
  }
  return v;
}

/** from〜to の日数（両端含む）。from > to なら 0 以下。 */
function daySpan(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.floor(ms / 86_400_000) + 1;
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Supabase の既定上限（1000行）を超える期間でも欠けないようページングして全行取る。
 * build は range 付きクエリを返す関数（clinic_id フィルタは呼び出し側のチェーンに含める）。
 */
async function fetchAll(
  build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<Row[]> {
  const PAGE = 1000;
  const rows: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await build(offset, offset + PAGE - 1);
    if (error) throw new Error(`データ取得に失敗しました: ${error.message}`);
    const batch = (data ?? []) as Row[];
    rows.push(...batch);
    if (batch.length < PAGE) return rows;
  }
}

// ───────────────────────── ツール実装（読み取り専用） ─────────────────────────

async function getClinicInfo(): Promise<Row> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from("clinic_settings")
    .select("clinic_name, slot_duration_minutes, booking_horizon_days")
    .eq("id", CLINIC_ID)
    .maybeSingle();
  if (error) throw new Error(`データ取得に失敗しました: ${error.message}`);
  const slot = num(data?.slot_duration_minutes);
  const horizon = num(data?.booking_horizon_days);
  return {
    clinicId: CLINIC_ID,
    clinicName: str(data?.clinic_name) ?? CLINIC_CONFIG.name,
    slotDurationMinutes: slot > 0 ? slot : 30,
    bookingWindowDays: horizon >= 1 ? Math.min(Math.floor(horizon), 365) : 30,
    todayJst: todayJst(),
    timezone: "Asia/Tokyo",
    readOnly: true,
  };
}

async function getDaySchedule(args: Row): Promise<Row> {
  const date = args.date === undefined ? todayJst() : requireDate(args.date, "date");
  const sb = getSupabase();
  const dayStart = `${date}T00:00:00+09:00`;
  const dayEnd = `${date}T23:59:59+09:00`;

  const [appointments, blocked, holidays] = await Promise.all([
    fetchAll((from, to) =>
      sb
        .from("appointments")
        .select("start_time, end_time, status, course_id, course_name, staff_id, staff_name")
        .eq("clinic_id", CLINIC_ID)
        .gte("start_time", dayStart)
        .lte("start_time", dayEnd)
        .order("start_time", { ascending: true })
        .range(from, to),
    ),
    fetchAll((from, to) =>
      sb
        .from("clinic_blocked_slots")
        .select("start_time, end_time, reason, staff_id")
        .eq("clinic_id", CLINIC_ID)
        .eq("date", date)
        .order("start_time", { ascending: true })
        .range(from, to),
    ),
    fetchAll((from, to) =>
      sb
        .from("clinic_holidays")
        .select("date")
        .eq("clinic_id", CLINIC_ID)
        .eq("date", date)
        .range(from, to),
    ),
  ]);

  // 非正規化名（course_name / staff_name）が空の行だけ、メニュー・担当名を引いて補う
  const courseIds = [...new Set(appointments.filter((a) => !str(a.course_name) && str(a.course_id)).map((a) => a.course_id as string))];
  const staffIds = [
    ...new Set(
      [
        ...appointments.filter((a) => !str(a.staff_name) && str(a.staff_id)).map((a) => a.staff_id as string),
        ...blocked.filter((b) => str(b.staff_id)).map((b) => b.staff_id as string),
      ],
    ),
  ];
  const courseNameById = new Map<string, string>();
  const staffNameById = new Map<string, string>();
  if (courseIds.length > 0) {
    const rows = await fetchAll((from, to) =>
      sb.from("reservation_courses").select("id, name").eq("clinic_id", CLINIC_ID).in("id", courseIds).range(from, to),
    );
    for (const r of rows) if (str(r.id) && str(r.name)) courseNameById.set(r.id as string, r.name as string);
  }
  if (staffIds.length > 0) {
    const rows = await fetchAll((from, to) =>
      sb.from("reservation_staff").select("id, name").eq("clinic_id", CLINIC_ID).in("id", staffIds).range(from, to),
    );
    for (const r of rows) if (str(r.id) && str(r.name)) staffNameById.set(r.id as string, r.name as string);
  }

  const reservations = appointments.map((a) => ({
    start: hmJst(a.start_time),
    end: hmJst(a.end_time),
    status: str(a.status),
    menu: str(a.course_name) ?? (str(a.course_id) ? courseNameById.get(a.course_id as string) ?? null : null),
    staff: str(a.staff_name) ?? (str(a.staff_id) ? staffNameById.get(a.staff_id as string) ?? null : null),
  }));
  const cancelled = reservations.filter((r) => r.status === "cancelled").length;

  return {
    date,
    isHoliday: holidays.length > 0,
    counts: {
      total: reservations.length,
      confirmed: reservations.length - cancelled,
      cancelled,
    },
    reservations,
    blocks: blocked.map((b) => ({
      start: normTime(b.start_time),
      end: normTime(b.end_time),
      reason: str(b.reason),
      staff: str(b.staff_id) ? staffNameById.get(b.staff_id as string) ?? null : null,
    })),
  };
}

async function getPeriodCounts(args: Row): Promise<Row> {
  const from = requireDate(args.from, "from");
  const to = requireDate(args.to, "to");
  const span = daySpan(from, to);
  if (span < 1) throw new Error("from は to 以前の日付で指定してください");
  if (span > 62) throw new Error("期間は最大62日までです");

  const sb = getSupabase();
  const rows = await fetchAll((f, t) =>
    sb
      .from("appointments")
      .select("start_time, status")
      .eq("clinic_id", CLINIC_ID)
      .neq("status", "cancelled")
      .gte("start_time", `${from}T00:00:00+09:00`)
      .lte("start_time", `${to}T23:59:59+09:00`)
      .order("start_time", { ascending: true })
      .range(f, t),
  );

  const byDate = new Map<string, number>();
  for (let i = 0; i < span; i++) byDate.set(addDays(from, i), 0);
  const jstDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  for (const r of rows) {
    if (typeof r.start_time !== "string") continue;
    const d = jstDate.format(new Date(r.start_time));
    if (byDate.has(d)) byDate.set(d, (byDate.get(d) ?? 0) + 1);
  }
  const days = [...byDate.entries()].map(([date, count]) => ({ date, count }));
  return { from, to, total: days.reduce((s, d) => s + d.count, 0), days };
}

async function getSalesSummary(args: Row): Promise<Row> {
  const from = requireDate(args.from, "from");
  const to = requireDate(args.to, "to");
  const span = daySpan(from, to);
  if (span < 1) throw new Error("from は to 以前の日付で指定してください");
  if (span > 400) throw new Error("期間は最大400日までです");

  const sb = getSupabase();
  // 保険入金は payment_month（対象月の1日）単位で記録されるため、月単位で範囲を取る
  const insFrom = `${from.slice(0, 7)}-01`;
  const insTo = `${to.slice(0, 7)}-01`;
  const [cashRows, insRows] = await Promise.all([
    fetchAll((f, t) =>
      sb
        .from("cash_sales")
        .select("treatment_fee")
        .eq("clinic_id", CLINIC_ID)
        .gte("sale_date", from)
        .lte("sale_date", to)
        .range(f, t),
    ),
    fetchAll((f, t) =>
      sb
        .from("insurance_payments")
        .select("amount")
        .eq("clinic_id", CLINIC_ID)
        .gte("payment_month", insFrom)
        .lte("payment_month", insTo)
        .range(f, t),
    ),
  ]);

  const counterSalesTotal = cashRows.reduce((s, r) => s + num(r.treatment_fee), 0);
  const insuranceIncomeTotal = insRows.reduce((s, r) => s + num(r.amount), 0);
  return {
    from,
    to,
    counterSalesTotal,
    counterSalesRows: cashRows.length,
    insuranceIncomeTotal,
    insuranceRows: insRows.length,
    insuranceBasis: `payment_month（対象月）が ${insFrom}〜${insTo} の分`,
    grandTotal: counterSalesTotal + insuranceIncomeTotal,
  };
}

async function getDailyTasks(args: Row): Promise<Row> {
  const date = args.date === undefined ? todayJst() : requireDate(args.date, "date");
  const sb = getSupabase();

  const [dailyRows, staffRows] = await Promise.all([
    fetchAll((from, to) =>
      sb
        .from("daily_tasks")
        .select("task_name, status")
        .eq("clinic_id", CLINIC_ID)
        .eq("task_date", date)
        .order("created_at", { ascending: true })
        .range(from, to),
    ),
    fetchAll((from, to) =>
      sb
        .from("staff_tasks")
        .select("title, status, priority, staff_id")
        .eq("clinic_id", CLINIC_ID)
        .eq("due_date", date)
        .order("created_at", { ascending: true })
        .range(from, to),
    ),
  ]);

  const staffIds = [...new Set(staffRows.map((r) => str(r.staff_id)).filter((v): v is string => !!v))];
  const staffNameById = new Map<string, string>();
  if (staffIds.length > 0) {
    const rows = await fetchAll((from, to) =>
      sb.from("reservation_staff").select("id, name").eq("clinic_id", CLINIC_ID).in("id", staffIds).range(from, to),
    );
    for (const r of rows) if (str(r.id) && str(r.name)) staffNameById.set(r.id as string, r.name as string);
  }

  const isDone = (status: unknown) => status === "completed" || status === "done";
  const dailyTasks = dailyRows.map((r) => ({ title: str(r.task_name), done: isDone(r.status) }));
  const byStaff = new Map<string, { title: string | null; priority: string | null; done: boolean }[]>();
  for (const r of staffRows) {
    const name = (str(r.staff_id) && staffNameById.get(r.staff_id as string)) || "未割当";
    const list = byStaff.get(name) ?? [];
    list.push({ title: str(r.title), priority: str(r.priority), done: isDone(r.status) });
    byStaff.set(name, list);
  }
  const staffTasks = [...byStaff.entries()].map(([staff, tasks]) => ({
    staff,
    done: tasks.filter((t) => t.done).length,
    remaining: tasks.filter((t) => !t.done).length,
    tasks,
  }));

  const all = [...dailyTasks, ...staffTasks.flatMap((s) => s.tasks)];
  return {
    date,
    counts: {
      total: all.length,
      done: all.filter((t) => t.done).length,
      remaining: all.filter((t) => !t.done).length,
    },
    dailyTasks,
    staffTasks,
  };
}

// ───────────────────────── ツール定義 ─────────────────────────

const TOOLS = [
  {
    name: "get_clinic_info",
    description: "接続先クリニック名・予約枠の分数・予約可能期間（日数）・日本時間の今日の日付を返す。読み取り専用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => getClinicInfo(),
  },
  {
    name: "get_day_schedule",
    description: "指定日（省略時は今日）の予約を時刻順に返す。件数（確定/キャンセル）、時刻、メニュー、担当、休憩・ブロック、休診日を含む。患者名・電話番号は含まない。",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "YYYY-MM-DD（省略時は今日）" } },
      additionalProperties: false,
    },
    run: getDaySchedule,
  },
  {
    name: "get_period_counts",
    description: "from〜to（最大62日）の日別・合計予約件数を返す。キャンセルは数えない。",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "開始日 YYYY-MM-DD" },
        to: { type: "string", description: "終了日 YYYY-MM-DD" },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    run: getPeriodCounts,
  },
  {
    name: "get_sales_summary",
    description: "from〜to（最大400日）の窓口売上合計と保険入金合計を返す。個人別の金額は含まない。保険入金は対象月（payment_month）単位。",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "開始日 YYYY-MM-DD" },
        to: { type: "string", description: "終了日 YYYY-MM-DD" },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    run: getSalesSummary,
  },
  {
    name: "get_daily_tasks",
    description: "指定日（省略時は今日）のタスクを返す。日次タスクと、担当者別のスタッフタスク（完了/残り件数つき）。",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "YYYY-MM-DD（省略時は今日）" } },
      additionalProperties: false,
    },
    run: getDailyTasks,
  },
] as const;

// ───────────────────────── JSON-RPC / 認証 ─────────────────────────

function rpcResult(id: unknown, result: unknown) {
  return NextResponse.json({ jsonrpc: "2.0", id, result }, { headers: { "Cache-Control": "no-store" } });
}

function rpcError(id: unknown, code: number, message: string, status = 200) {
  return NextResponse.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

/** Bearer トークンを MCP_API_KEY と定数時間比較する。env 未設定は null（fail-closed）。 */
function checkAuth(req: Request): "ok" | "unauthorized" | "unconfigured" {
  const expected = process.env.MCP_API_KEY;
  if (!expected) return "unconfigured";
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return "unauthorized";
  return timingSafeEqual(a, b) ? "ok" : "unauthorized";
}

export async function POST(req: Request) {
  // ボール院デプロイ以外では存在しないものとして扱う（他院データを返さない）
  if (!CLINIC_CONFIG.isDefaultClinic) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const auth = checkAuth(req);
  if (auth === "unconfigured") {
    return rpcError(null, -32000, "MCP is not configured on this server", 503);
  }
  if (auth !== "ok") {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } },
      { status: 401, headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" } },
    );
  }

  let body: Row;
  try {
    body = (await req.json()) as Row;
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  const method = typeof body.method === "string" ? body.method : "";
  const id = body.id;
  const params = (body.params && typeof body.params === "object" ? body.params : {}) as Row;

  // 通知（id なし）は 202 で受け取るだけ（notifications/initialized 等）
  if (id === undefined || id === null) {
    return new NextResponse(null, { status: 202, headers: { "Cache-Control": "no-store" } });
  }

  try {
    switch (method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return rpcResult(id, {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "ball-clinic-reserve", version: "1.0.0" },
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, {
          tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        });
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const tool = TOOLS.find((t) => t.name === name);
        if (!tool) {
          return rpcResult(id, {
            content: [{ type: "text", text: `unknown tool: ${name}` }],
            isError: true,
          });
        }
        const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Row;
        try {
          const data = await tool.run(args);
          return rpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
            isError: false,
          });
        } catch (err) {
          return rpcResult(id, {
            content: [{ type: "text", text: err instanceof Error ? err.message : "tool error" }],
            isError: true,
          });
        }
      }
      default:
        return rpcError(id, -32601, `method not found: ${method}`);
    }
  } catch (err) {
    console.error("[mcp] internal error:", err);
    return rpcError(id, -32603, "internal error");
  }
}
