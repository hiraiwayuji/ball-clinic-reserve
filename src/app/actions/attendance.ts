"use server";

import { createClient as createServiceClient } from "@supabase/supabase-js";
import { PUBLIC_CLINIC_ID } from "@/lib/default-clinic-id";
import { CLINIC_CONFIG } from "@/lib/clinic-config";
import { pushLineToOwners } from "@/lib/admin-notify";
import { requireRole } from "@/app/actions/auth";
import { OVERTIME_REASON_LABEL } from "@/lib/attendance-constants";
import { judgeOvertime } from "@/lib/attendance-judgment";
import type { OvertimeReasonType, AttendanceJudgment } from "@/lib/attendance-judgment";
import {
  isAttendanceDeviceUnlocked,
  setAttendanceDeviceUnlocked,
  verifyAttendancePasscode,
  hashAttendancePasscode,
  isWageViewUnlocked,
  setWageViewUnlocked,
  clearWageViewUnlocked,
  verifyWagePasscode,
  hashWagePasscode,
} from "@/lib/attendance-device";
import { writeAudit } from "@/lib/audit";
import { calcLedgerDay, formatMinutes } from "@/lib/attendance-pay";

/**
 * 勤怠（出退勤の打刻）＋残業の見える化 [Phase 1]
 * - 打刻ページはログイン不要（受付PC / 各自スマホ・名前選択）→ service role で
 *   PUBLIC_CLINIC_ID に限定。
 * - オーナー用（設定・一覧・時給）は requireRole(['owner'])（自院のみ）。
 * - 時給・コストは owner 専用。打刻側では一切返さない。
 */

// ── 共通 ───────────────────────────────────────────────

// 残業理由の型と判定は "@/lib/attendance-judgment"（純粋関数・単体テスト可）に置く。
// ここからは型を再 export するだけ（"use server" は値を export できないが型は消えるのでOK）。
export type { OvertimeReasonType, AttendanceJudgment } from "@/lib/attendance-judgment";

// 値（OVERTIME_REASONS / OVERTIME_REASON_LABEL / JUDGMENT_LABEL）は
// "@/lib/attendance-constants" に分離（"use server" は値を export できないため）。

export type AttendanceStaff = { id: string; name: string; display_color: string | null };

export type AttendanceConfig = {
  enabled: boolean;
  workEndTarget: string;        // "HH:mm"（原則退社の目標）
  /**
   * "HH:mm"。シフトが登録されていない日の残業判定に使うフォールバック。
   * シフトがある日は「シフト終了＋overtimeGraceMinutes」で判定するので使わない。
   */
  overtimeReasonAfter: string;
  /** シフト終了から何分までは残業扱いにしないか（既定10分） */
  overtimeGraceMinutes: number;
  closingAllowanceUntil: string;
  closingStaffId: string | null;
};

function admin() {
  return createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  );
}

/** 現在時刻を JST で {勤務日, 0時からの分数} に。env のタイムゾーンに依存しない。 */
function jstNow(): { iso: string; date: string; minutes: number } {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  let hour = parseInt(get("hour"), 10);
  if (hour === 24) hour = 0; // 一部環境で 24:00 表記になる対策
  const minute = parseInt(get("minute"), 10);
  return { iso: now.toISOString(), date: `${get("year")}-${get("month")}-${get("day")}`, minutes: hour * 60 + minute };
}

function hhmm(t: string | null | undefined, fallback: string): string {
  if (!t) return fallback;
  const m = /^(\d{1,2}):(\d{2})/.exec(t);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : fallback;
}
function toMinutes(hhmmStr: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmmStr);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : 0;
}
/** 0〜120 に収めた猶予分（DB の値が壊れていても判定が暴走しないように） */
function graceOf(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 120) return 10;
  return Math.round(n);
}

/**
 * その日の「シフト終了時刻（0時からの分）」。無ければ null。
 * 優先順位は勤務表と同じ: 単発の override（kind=work）> 曜日テンプレ（staff_working_hours）。
 * 休み（kind=off/leave）の日は null を返す＝シフトが無い扱い。
 * ※打刻はログイン不要なので service role で引く。clinicId は呼び出し側で必ず渡す。
 */
async function getShiftEndMinutes(
  db: ReturnType<typeof admin>,
  clinicId: string,
  staffId: string,
  dateStr: string,
): Promise<number | null> {
  // 曜日は JST の正午基準で出す（サーバーのタイムゾーンに左右されないように）
  const dayOfWeek = new Date(`${dateStr}T12:00:00+09:00`).getDay();
  const [{ data: override }, { data: weekly }] = await Promise.all([
    db.from("staff_working_overrides")
      .select("start_time, end_time, kind")
      .eq("clinic_id", clinicId).eq("staff_id", staffId).eq("date", dateStr)
      .neq("kind", "break")
      .maybeSingle(),
    db.from("staff_working_hours")
      .select("end_time")
      .eq("clinic_id", clinicId).eq("staff_id", staffId).eq("day_of_week", dayOfWeek)
      .maybeSingle(),
  ]);

  if (override) {
    if (override.kind === "off" || override.kind === "leave") return null;
    if (override.end_time) return toMinutes(String(override.end_time).slice(0, 5));
  }
  if (weekly?.end_time) return toMinutes(String(weekly.end_time).slice(0, 5));
  return null;
}

/**
 * その日その人の「これを過ぎたら残業（＝理由の入力が要る）」時刻を分で返す。
 *
 * シフトが登録されている日 … シフト終了 ＋ 猶予（clinic_settings.overtime_grace_minutes、既定10分）
 * シフトが無い日           … 固定時刻（clinic_settings.overtime_reason_after、既定20:15）
 *
 * ※退勤打刻(clockOut)と院長の時刻修正(setAttendanceTimes)の両方がこの1本を使う。
 *   片方だけ直すと「打刻では残業なのに一覧では定時」のような食い違いが出るため、
 *   計算式をここ以外に書かないこと。
 */
async function overtimeThresholdMinutes(
  db: ReturnType<typeof admin>,
  clinicId: string,
  staffId: string,
  dateStr: string,
  cfg: AttendanceConfig,
): Promise<number> {
  const shiftEndMin = await getShiftEndMinutes(db, clinicId, staffId, dateStr);
  return shiftEndMin != null
    ? shiftEndMin + cfg.overtimeGraceMinutes
    : toMinutes(cfg.overtimeReasonAfter);
}

// ── 打刻ページ（ログイン不要） ─────────────────────────

/** クリニック名（打刻画面の見出し用・ビルド時固定） */
export async function getAttendanceClinicName(): Promise<string> {
  return CLINIC_CONFIG.name;
}

/** 名前選択用：自院のアクティブスタッフ（ログイン不要・時給は返さない） */
export async function listAttendanceStaff(): Promise<AttendanceStaff[]> {
  const { data } = await admin()
    .from("reservation_staff")
    .select("id, name, display_color")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("is_active", true)
    .eq("attendance_excluded", false)
    .order("sort_order")
    .order("created_at");
  return (data ?? []) as AttendanceStaff[];
}

/** 打刻画面が使う運用設定（ログイン不要・しきい値のみ） */
export async function getAttendanceConfig(): Promise<AttendanceConfig> {
  const { data } = await admin()
    .from("clinic_settings")
    .select("attendance_enabled, work_end_target, overtime_reason_after, overtime_grace_minutes, closing_allowance_until, closing_staff_id")
    .eq("id", PUBLIC_CLINIC_ID)
    .maybeSingle();
  return {
    enabled: !!data?.attendance_enabled,
    workEndTarget: hhmm(data?.work_end_target as string | null, "20:00"),
    overtimeReasonAfter: hhmm(data?.overtime_reason_after as string | null, "20:15"),
    overtimeGraceMinutes: graceOf(data?.overtime_grace_minutes),
    closingAllowanceUntil: hhmm(data?.closing_allowance_until as string | null, "20:30"),
    closingStaffId: (data?.closing_staff_id as string | null) ?? null,
  };
}

// ── 端末ロック（院のPCでのみ打刻できるようにする） ─────────

export type AttendanceGate = {
  deviceLock: boolean; // 端末ロックが有効か
  unlocked: boolean;   // この端末が登録済み（打刻してよい）か
};

/**
 * 打刻画面の端末ロック状態（ログイン不要）。
 * deviceLock=ON かつ unlocked=false のときは、打刻の前に合言葉入力が必要。
 */
export async function getAttendanceGate(): Promise<AttendanceGate> {
  const { data } = await admin()
    .from("clinic_settings")
    .select("attendance_device_lock, attendance_device_version")
    .eq("id", PUBLIC_CLINIC_ID)
    .maybeSingle();
  const deviceLock = !!data?.attendance_device_lock;
  if (!deviceLock) return { deviceLock: false, unlocked: true };
  return { deviceLock: true, unlocked: await isAttendanceDeviceUnlocked(PUBLIC_CLINIC_ID, Number(data?.attendance_device_version ?? 0)) };
}

/**
 * 合言葉でこの端末を「院のPC」として登録（解錠）する（ログイン不要）。
 * 成功するとこのブラウザに長期 Cookie を保存し、以後は合言葉なしで打刻できる。
 */
export async function unlockAttendanceDevice(
  passcode: string,
): Promise<{ success: boolean; error?: string }> {
  const { data } = await admin()
    .from("clinic_settings")
    .select("attendance_device_lock, attendance_passcode_hash, attendance_device_version")
    .eq("id", PUBLIC_CLINIC_ID)
    .maybeSingle();
  // そもそもロックしていなければ登録不要
  if (!data?.attendance_device_lock) return { success: true };
  const ok = await verifyAttendancePasscode(passcode, data?.attendance_passcode_hash as string | null);
  if (!ok) return { success: false, error: "パスワードが違います" };
  await setAttendanceDeviceUnlocked(PUBLIC_CLINIC_ID, Number(data?.attendance_device_version ?? 0));
  return { success: true };
}

/**
 * 打刻の共通ガード。端末ロックが有効で、この端末が未登録なら打刻を拒否する。
 * 画面側のガードを突破されても、ここ（サーバー）で必ず止まる。
 */
async function ensureDeviceAllowed(): Promise<{ ok: boolean; error?: string }> {
  const { data } = await admin()
    .from("clinic_settings")
    .select("attendance_device_lock, attendance_device_version")
    .eq("id", PUBLIC_CLINIC_ID)
    .maybeSingle();
  if (!data?.attendance_device_lock) return { ok: true };
  if (await isAttendanceDeviceUnlocked(PUBLIC_CLINIC_ID, Number(data?.attendance_device_version ?? 0))) return { ok: true };
  return { ok: false, error: "この端末では打刻できません。院のパソコンで行ってください。" };
}

export type TodayAttendance = {
  clockInAt: string | null;
  clockOutAt: string | null;
  isOvertime: boolean;
  reasonType: OvertimeReasonType | null;
  reasonNote: string | null;
};

/** 指定スタッフの本日の打刻状態（ログイン不要） */
export async function getTodayAttendance(staffId: string): Promise<TodayAttendance | null> {
  if (!staffId) return null;
  const { date } = jstNow();
  const { data } = await admin()
    .from("staff_attendance")
    .select("clock_in_at, clock_out_at, is_overtime, overtime_reason_type, overtime_reason_note")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("staff_id", staffId)
    .eq("work_date", date)
    .maybeSingle();
  if (!data) return null;
  return {
    clockInAt: (data.clock_in_at as string | null) ?? null,
    clockOutAt: (data.clock_out_at as string | null) ?? null,
    isOvertime: !!data.is_overtime,
    reasonType: (data.overtime_reason_type as OvertimeReasonType | null) ?? null,
    reasonNote: (data.overtime_reason_note as string | null) ?? null,
  };
}

// ── スタッフ本人の記録確認・打刻もれ ──────────────────────

export type MyAttendanceDay = {
  workDate: string;         // "YYYY-MM-DD"
  weekday: string;          // "月"〜"日"
  clockIn: string | null;   // "HH:mm"
  clockOut: string | null;
  breakMinutes: number;
  /** 出勤か退勤のどちらかが抜けている＝打刻もれ */
  missing: boolean;
  /** 実働 "H:MM"（両方そろっている日だけ） */
  worked: string | null;
};

/**
 * スタッフ本人が自分の出退勤を確認する用（ログイン不要・打刻画面から）。
 * 直近 days 日ぶんを新しい順で返す。
 * 金額・時給・他人の記録は一切返さない（見えるのは自分の出退勤だけ）。
 */
export async function getMyAttendance(
  staffId: string,
  days = 45,
): Promise<{ records: MyAttendanceDay[]; missingCount: number }> {
  if (!staffId) return { records: [], missingCount: 0 };
  const db = admin();
  if (!(await verifyStaff(db, staffId))) return { records: [], missingCount: 0 };
  // 休憩の記録が無い日は、その人の「いつもの休憩」で実働を出す（院長の一覧・勤怠管理表と同じ）
  const { data: staffBreak } = await db
    .from("reservation_staff")
    .select("default_break_minutes")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("id", staffId)
    .maybeSingle();
  const staffDefaultBreak = (staffBreak?.default_break_minutes as number | null | undefined) ?? null;

  const { date: today } = jstNow();
  const from = new Date(`${today}T00:00:00+09:00`);
  from.setUTCDate(from.getUTCDate() - days);
  const fromStr = from.toISOString().slice(0, 10);

  const { data } = await db
    .from("staff_attendance")
    .select("work_date, clock_in_at, clock_out_at, break_minutes")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("staff_id", staffId)
    .gte("work_date", fromStr)
    .lte("work_date", today)
    .order("work_date", { ascending: false });

  const hm = (iso: string | null) =>
    iso
      ? new Intl.DateTimeFormat("ja-JP", {
          timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false,
        }).format(new Date(iso))
      : null;
  const WD = ["日", "月", "火", "水", "木", "金", "土"];

  const records: MyAttendanceDay[] = ((data ?? []) as any[]).map((r) => {
    const clockIn = hm(r.clock_in_at);
    const clockOut = hm(r.clock_out_at);
    const [y, m, d] = String(r.work_date).split("-").map(Number);
    // 実働は院長の「勤怠一覧・給与」・勤怠管理表と同じルール（lib/attendance-pay.ts）で出す。
    // 別の式で出すと、本人の画面と院長の画面で実働が食い違う。
    const day = calcLedgerDay({
      clockIn,
      clockOut,
      breakMinutes: r.break_minutes == null ? null : Number(r.break_minutes),
    }, null, staffDefaultBreak);
    const worked: string | null = day.split ? formatMinutes(day.split.total) : null;
    return {
      workDate: r.work_date as string,
      weekday: WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()],
      clockIn,
      clockOut,
      breakMinutes: day.breakUsed,
      // 今日はまだ勤務中かもしれないので、打刻もれとは見なさない
      missing: r.work_date !== today && (!clockIn || !clockOut),
      worked,
    };
  });

  return { records, missingCount: records.filter((r) => r.missing).length };
}

/**
 * スタッフ本人が、自分の過去の打刻もれをその場で直す（ログイン不要）。
 *
 * 押し忘れは必ず起きる。院長を待たないと直せないと現場が止まるので、
 * 本人が直せるようにする。ただし直せるのは
 *   ・自分の記録だけ（staffId 検証あり）
 *   ・出勤か退勤が抜けている日だけ（両方入っている記録は本人には触らせない）
 *   ・当日は対象外（勤務中の可能性があるため）
 * とし、誰がいつ何を入れたかは監査ログに残す。
 */
export async function fixMyMissingPunch(
  staffId: string,
  workDate: string,
  clockInHm: string | null,
  clockOutHm: string | null,
): Promise<{ success: boolean; error?: string }> {
  const db = admin();
  const staffName = await verifyStaff(db, staffId);
  if (!staffName) return { success: false, error: "お名前を選び直してください" };

  const isHm = (v: string | null) => v === null || /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  if (!isHm(clockInHm) || !isHm(clockOutHm)) {
    return { success: false, error: "時刻は 09:30 のような形で入力してください" };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) return { success: false, error: "日付が不正です" };

  const { date: today } = jstNow();
  if (workDate >= today) return { success: false, error: "本日ぶんは打刻ボタンから記録してください" };

  const { data: rec } = await db
    .from("staff_attendance")
    .select("id, clock_in_at, clock_out_at")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("staff_id", staffId)
    .eq("work_date", workDate)
    .maybeSingle();
  if (!rec) return { success: false, error: "その日の記録が見つかりません" };
  if (rec.clock_in_at && rec.clock_out_at) {
    return { success: false, error: "この日はすでに両方記録されています。直すときは院長に相談してください" };
  }

  const toIso = (hmv: string | null) =>
    hmv === null ? null : new Date(`${workDate}T${hmv}:00+09:00`).toISOString();
  // 抜けている側だけ埋める（入っている側は本人には上書きさせない）
  const clockInAt = rec.clock_in_at ?? toIso(clockInHm);
  let clockOutAt = rec.clock_out_at ?? toIso(clockOutHm);
  if (!clockInAt || !clockOutAt) return { success: false, error: "出勤と退勤の両方を入力してください" };
  // 日をまたいだ勤務（22:00→翌0:30）はマイナスにならないよう翌日扱いにする
  if (new Date(clockOutAt) <= new Date(clockInAt)) {
    const d = new Date(clockOutAt);
    d.setUTCDate(d.getUTCDate() + 1);
    clockOutAt = d.toISOString();
  }

  const { error } = await db
    .from("staff_attendance")
    .update({ clock_in_at: clockInAt, clock_out_at: clockOutAt, updated_at: new Date().toISOString() })
    .eq("id", rec.id)
    .eq("clinic_id", PUBLIC_CLINIC_ID);
  if (error) return { success: false, error: "保存に失敗しました。もう一度お試しください" };

  await writeAudit({
    clinicId: PUBLIC_CLINIC_ID,
    actorRole: "staff",
    actionType: "attendance.self_fix",
    targetTable: "staff_attendance",
    targetId: rec.id as string,
    before: { staff_name: staffName, work_date: workDate, clock_in_at: rec.clock_in_at, clock_out_at: rec.clock_out_at },
    after: { staff_name: staffName, work_date: workDate, clock_in_at: clockInAt, clock_out_at: clockOutAt },
  }).catch(() => {});

  return { success: true };
}

/** 自院の実在アクティブスタッフか検証（共通リンクの最低限の防御）。staff_name を返す。 */
async function verifyStaff(db: ReturnType<typeof admin>, staffId: string): Promise<string | null> {
  const { data } = await db
    .from("reservation_staff")
    .select("name")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("id", staffId)
    .eq("is_active", true)
    .maybeSingle();
  return (data?.name as string | undefined) ?? null;
}

// ── 当日の業務チェックリスト（役割別テンプレ → 出勤時に生成・退勤時に申告） ──

/** テンプレ項目の曜日/時期プレフィックス（例 "火:入金確認" "月初:レセプト"）を判定 */
function templateAppliesToday(title: string, dateStr: string): { applies: boolean; clean: string } {
  const m = title.match(/^(月初|月末|月|火|水|木|金|土|日):(.+)$/);
  if (!m) return { applies: true, clean: title };
  const d = new Date(dateStr + "T00:00:00+09:00");
  const dow = "日月火水木金土"[d.getDay()];
  const day = d.getDate();
  const tag = m[1];
  const applies =
    tag === "月初" ? day <= 5 :
    tag === "月末" ? day >= 25 :
    tag === dow;
  return { applies, clean: m[2].trim() };
}

/** 出勤時：所属グループのテンプレから当日タスクを生成（無いものだけ。承認済み扱い） */
async function ensureTodayTasks(db: ReturnType<typeof admin>, staffId: string, dateStr: string): Promise<void> {
  const [{ data: staff }, { data: settings }, { data: existing }] = await Promise.all([
    db.from("reservation_staff").select("task_groups").eq("id", staffId).eq("clinic_id", PUBLIC_CLINIC_ID).maybeSingle(),
    db.from("clinic_settings").select("daily_task_templates").eq("id", PUBLIC_CLINIC_ID).maybeSingle(),
    db.from("staff_tasks").select("title").eq("clinic_id", PUBLIC_CLINIC_ID).eq("staff_id", staffId).eq("due_date", dateStr),
  ]);
  const groups: string[] = (staff?.task_groups as string[] | null) ?? [];
  const templates = (settings?.daily_task_templates as Record<string, string[]> | null) ?? {};
  const wanted: string[] = [];
  for (const g of groups) {
    for (const t of templates[g] ?? []) {
      const { applies, clean } = templateAppliesToday(t, dateStr);
      if (applies && !wanted.includes(clean)) wanted.push(clean);
    }
  }
  const have = new Set((existing ?? []).map((r: any) => r.title as string));
  const rows = wanted.filter((t) => !have.has(t)).map((title) => ({
    clinic_id: PUBLIC_CLINIC_ID, staff_id: staffId, title, due_date: dateStr,
    status: "pending", priority: "normal", task_kind: "other", approved: true, source: "manual",
  }));
  if (rows.length > 0) await db.from("staff_tasks").insert(rows);
}

export type TodayTask = { id: string; title: string; outcome: "done" | "not_done" | null; outcomeReason: string | null };

/** 当日の自分の業務リスト（ログイン不要・打刻画面用） */
export async function getTodayTasks(staffId: string): Promise<TodayTask[]> {
  if (!staffId) return [];
  const db = admin();
  const { date } = jstNow();
  const { data } = await db.from("staff_tasks")
    .select("id, title, outcome, outcome_reason")
    .eq("clinic_id", PUBLIC_CLINIC_ID).eq("staff_id", staffId).eq("due_date", date).eq("approved", true)
    .order("created_at");
  return (data ?? []).map((r: any) => ({
    id: r.id, title: r.title,
    outcome: (r.outcome as "done" | "not_done" | null) ?? null,
    outcomeReason: (r.outcome_reason as string | null) ?? null,
  }));
}

/** 業務の申告（できた/できない）。できない場合は理由を残せる（ログイン不要） */
export async function reportTask(
  staffId: string, taskId: string, outcome: "done" | "not_done", reason?: string,
): Promise<{ success: boolean; error?: string }> {
  if (!staffId || !taskId) return { success: false, error: "不正なリクエストです" };
  const gate = await ensureDeviceAllowed();
  if (!gate.ok) return { success: false, error: gate.error };
  const db = admin();
  const name = await verifyStaff(db, staffId);
  if (!name) return { success: false, error: "スタッフが見つかりません" };
  const { iso } = jstNow();
  const { error } = await db.from("staff_tasks")
    .update({
      outcome,
      outcome_reason: outcome === "not_done" ? (reason?.trim() || null) : null,
      status: outcome === "done" ? "done" : "pending",
      completed_at: outcome === "done" ? iso : null,
    })
    .eq("id", taskId).eq("clinic_id", PUBLIC_CLINIC_ID).eq("staff_id", staffId);
  return error ? { success: false, error: error.message } : { success: true };
}

/** 出勤打刻（ログイン不要）。当日の業務リストも役割テンプレから自動生成する */
export async function clockIn(staffId: string): Promise<{ success: boolean; error?: string }> {
  if (!staffId) return { success: false, error: "お名前を選んでください" };
  const gate = await ensureDeviceAllowed();
  if (!gate.ok) return { success: false, error: gate.error };
  const db = admin();
  const name = await verifyStaff(db, staffId);
  if (!name) return { success: false, error: "スタッフが見つかりません。お名前を選び直してください。" };

  const { iso, date } = jstNow();
  const { error } = await db.from("staff_attendance").upsert(
    { clinic_id: PUBLIC_CLINIC_ID, staff_id: staffId, staff_name: name, work_date: date, clock_in_at: iso, updated_at: iso },
    { onConflict: "clinic_id, staff_id, work_date" },
  );
  if (error) return { success: false, error: error.message };
  // 今日の業務チェックリストを用意（失敗しても打刻は成立させる）
  try { await ensureTodayTasks(db, staffId, date); } catch (e) { console.error("[attendance] ensureTodayTasks:", e); }
  return { success: true };
}

/**
 * 退勤打刻（ログイン不要）。
 * しきい値(既定20:15)以降の退社は残業扱い→理由が無ければ requireReason を返す。
 */
export async function clockOut(
  staffId: string,
  reason?: { type?: OvertimeReasonType; note?: string },
): Promise<{ success: boolean; requireReason?: boolean; isOvertime?: boolean; requireTaskReport?: boolean; remainingTasks?: number; error?: string }> {
  if (!staffId) return { success: false, error: "お名前を選んでください" };
  const gate = await ensureDeviceAllowed();
  if (!gate.ok) return { success: false, error: gate.error };
  const db = admin();
  const name = await verifyStaff(db, staffId);
  if (!name) return { success: false, error: "スタッフが見つかりません。お名前を選び直してください。" };

  const cfg = await getAttendanceConfig();
  const { iso, date, minutes } = jstNow();

  // ── 残業かどうかは「その人のシフト終了＋猶予(既定10分)」で決める ──
  // シフト終わりから10分以内の退社は残業扱いにしない。それを過ぎたら理由の入力が要る。
  // シフトが登録されていない日（休みの日に出た／曜日テンプレも単発設定も無い）は、
  // 判定材料が無いので従来どおり固定時刻（既定20:15）にフォールバックする。
  const overtimeAfterMin = await overtimeThresholdMinutes(db, PUBLIC_CLINIC_ID, staffId, date, cfg);
  const isOvertime = minutes > overtimeAfterMin;

  // ── 退勤ゲート：当日の業務が全部「できた/できない」申告済みでないと退勤できない ──
  const { data: taskRows } = await db.from("staff_tasks")
    .select("outcome")
    .eq("clinic_id", PUBLIC_CLINIC_ID).eq("staff_id", staffId).eq("due_date", date).eq("approved", true);
  const tasksTotal = (taskRows ?? []).length;
  const unreported = (taskRows ?? []).filter((r: any) => r.outcome == null).length;
  if (unreported > 0) {
    return { success: false, requireTaskReport: true, remainingTasks: unreported };
  }
  const tasksDone = (taskRows ?? []).filter((r: any) => r.outcome === "done").length;

  if (isOvertime) {
    if (!reason?.type) return { success: false, requireReason: true, isOvertime: true };
    // 旧タイプ "valid"（正当な理由）用のガード。現在の選択肢には無いので通常は通らないが、
    // 古い画面を開きっぱなしのタブから送られてきたときのために残す。
    if (reason.type === "valid" && !reason.note?.trim()) {
      return { success: false, requireReason: true, isOvertime: true, error: "「正当な理由」を選んだ場合は内容を入力してください。" };
    }
  }

  const { error } = await db.from("staff_attendance").upsert(
    {
      clinic_id: PUBLIC_CLINIC_ID,
      staff_id: staffId,
      staff_name: name,
      work_date: date,
      clock_out_at: iso,
      is_overtime: isOvertime,
      overtime_reason_type: isOvertime ? (reason?.type ?? null) : null,
      overtime_reason_note: isOvertime ? (reason?.note?.trim() || null) : null,
      tasks_total: tasksTotal,
      tasks_done: tasksDone,
      updated_at: iso,
    },
    { onConflict: "clinic_id, staff_id, work_date" },
  );
  if (error) return { success: false, error: error.message };

  // 残業退社はオーナーへLINEで知らせる（依頼/締め以外は特に把握したい）
  if (isOvertime) {
    const label = reason?.type ? OVERTIME_REASON_LABEL[reason.type] : "理由なし";
    const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
    const mm = String(minutes % 60).padStart(2, "0");
    try {
      await pushLineToOwners(
        PUBLIC_CLINIC_ID,
        `🕘 残業退社の記録\n${name}さん（${hh}:${mm} 退社）\n理由：${label}${reason?.note ? `（${reason.note}）` : ""}\n管理画面の「勤怠」でご確認いただけます。`,
      );
    } catch (e) {
      console.error("[attendance] owner LINE notify failed:", e);
    }
  }
  return { success: true, isOvertime };
}

// ── オーナー用（管理画面・自院のみ・owner専用） ───────────

export type OwnerStaffWage = { id: string; name: string; display_color: string | null; hourlyWage: number | null };

/** オーナー設定の取得（しきい値＋締め担当） */
export async function getAttendanceSettings(): Promise<AttendanceConfig> {
  await requireRole(["owner"]);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase
    .from("clinic_settings")
    .select("attendance_enabled, work_end_target, overtime_reason_after, overtime_grace_minutes, closing_allowance_until, closing_staff_id")
    .eq("id", process.env.NEXT_PUBLIC_CLINIC_ID!)
    .maybeSingle();
  return {
    enabled: !!data?.attendance_enabled,
    workEndTarget: hhmm(data?.work_end_target as string | null, "20:00"),
    overtimeReasonAfter: hhmm(data?.overtime_reason_after as string | null, "20:15"),
    overtimeGraceMinutes: graceOf(data?.overtime_grace_minutes),
    closingAllowanceUntil: hhmm(data?.closing_allowance_until as string | null, "20:30"),
    closingStaffId: (data?.closing_staff_id as string | null) ?? null,
  };
}

/** オーナー設定の保存 */
export async function setAttendanceSettings(input: AttendanceConfig): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { error } = await supabase
    .from("clinic_settings")
    .update({
      attendance_enabled: input.enabled,
      work_end_target: input.workEndTarget,
      overtime_reason_after: input.overtimeReasonAfter,
      overtime_grace_minutes: graceOf(input.overtimeGraceMinutes),
      closing_allowance_until: input.closingAllowanceUntil,
      closing_staff_id: input.closingStaffId,
    })
    .eq("id", clinicId);
  return error ? { success: false, error: error.message } : { success: true };
}

// ── 端末ロックの管理（owner専用） ─────────────────────────

export type AttendanceDeviceSettings = {
  deviceLock: boolean;  // 院のPC限定が有効か
  hasPasscode: boolean; // 打刻用パスワードが設定済みか
};

/** オーナー：端末ロックの状態取得（パスワードそのものは返さない） */
export async function getAttendanceDeviceSettings(): Promise<AttendanceDeviceSettings> {
  await requireRole(["owner"]);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase
    .from("clinic_settings")
    .select("attendance_device_lock, attendance_passcode_hash, attendance_device_version")
    .eq("id", process.env.NEXT_PUBLIC_CLINIC_ID!)
    .maybeSingle();
  return {
    deviceLock: !!data?.attendance_device_lock,
    hasPasscode: !!(data?.attendance_passcode_hash as string | null),
  };
}

/** オーナー：打刻用パスワードの設定・変更（4文字以上・ハッシュで保存） */
export async function setAttendancePasscode(
  passcode: string,
): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  const code = passcode.trim();
  if (code.length < 4) return { success: false, error: "パスワードは4文字以上にしてください" };
  const hash = await hashAttendancePasscode(code);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { error } = await supabase
    .from("clinic_settings")
    .update({ attendance_passcode_hash: hash })
    .eq("id", clinicId);
  return error ? { success: false, error: error.message } : { success: true };
}

/** オーナー：院のPC限定 ON/OFF。ON にするにはパスワード設定済みが必須 */
export async function setAttendanceDeviceLock(
  enabled: boolean,
): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  if (enabled) {
    const { data } = await supabase
      .from("clinic_settings")
      .select("attendance_passcode_hash")
      .eq("id", clinicId)
      .maybeSingle();
    if (!(data?.attendance_passcode_hash as string | null)) {
      return { success: false, error: "先に打刻用パスワードを設定してください" };
    }
  }
  const { error } = await supabase
    .from("clinic_settings")
    .update({ attendance_device_lock: enabled })
    .eq("id", clinicId);
  return error ? { success: false, error: error.message } : { success: true };
}

/** オーナー：登録済みの打刻パソコンをすべて無効にする（パソコン変更時） */
export async function revokeAttendanceDevices(): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase.from("clinic_settings").select("attendance_device_version").eq("id", clinicId).maybeSingle();
  const next = Number(data?.attendance_device_version ?? 0) + 1;
  const { error } = await supabase.from("clinic_settings").update({ attendance_device_version: next }).eq("id", clinicId);
  return error ? { success: false, error: error.message } : { success: true };
}

// ── 時給の表示ロック（owner専用＋院長の合言葉） ─────────────
//
// 時給は role としては owner 専用だが、受付PCが院のオーナーアカウントで
// ログインしっぱなしになるため、スタッフがメニューから「勤怠」を開けば
// 見えてしまっていた。そこで owner であることに加えて、表示のたびに
// 院長の合言葉を求める（15分で自動的にまた隠れる）。
// 打刻端末の合言葉とは別物（あちらは受付でスタッフの前で入力するため）。

export type WageGate = {
  hasPasscode: boolean; // 院長の合言葉が設定済みか
  unlocked: boolean;    // いま時給を表示してよいか
};

export async function getWageGate(): Promise<WageGate> {
  const { clinicId } = await requireRole(["owner"]);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase
    .from("clinic_settings")
    .select("wage_passcode_hash")
    .eq("id", clinicId)
    .maybeSingle();
  const hasPasscode = !!(data?.wage_passcode_hash as string | null);
  return { hasPasscode, unlocked: hasPasscode && (await isWageViewUnlocked(clinicId)) };
}

/** 院長：時給用の合言葉を決める・変更する（4文字以上・ハッシュで保存） */
export async function setWagePasscode(passcode: string): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  const code = passcode.trim();
  if (code.length < 4) return { success: false, error: "合言葉は4文字以上にしてください" };
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { error } = await supabase
    .from("clinic_settings")
    .update({ wage_passcode_hash: await hashWagePasscode(code) })
    .eq("id", clinicId);
  if (error) return { success: false, error: error.message };
  // 決めた本人はそのまま見られるようにする
  await setWageViewUnlocked(clinicId);
  return { success: true };
}

/** 合言葉を入れて時給を表示する（15分） */
export async function unlockWageView(passcode: string): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase
    .from("clinic_settings")
    .select("wage_passcode_hash")
    .eq("id", clinicId)
    .maybeSingle();
  const ok = await verifyWagePasscode(passcode, data?.wage_passcode_hash as string | null);
  if (!ok) return { success: false, error: "合言葉が違います" };
  await setWageViewUnlocked(clinicId);
  return { success: true };
}

/** 時給を隠す（離席するときに手で閉じる用） */
export async function lockWageView(): Promise<{ success: boolean }> {
  await requireRole(["owner"]);
  await clearWageViewUnlocked();
  return { success: true };
}

/** 時給を出してよいか。owner かつ合言葉で解錠済みのときだけ true。 */
async function canSeeWages(clinicId: string): Promise<boolean> {
  return await isWageViewUnlocked(clinicId);
}

/**
 * オーナー：自院スタッフ＋時給（owner専用＋合言葉）。
 * 合言葉で解錠していないときは名前だけ返し、金額は null にする。
 */
export async function listStaffWages(): Promise<OwnerStaffWage[]> {
  const { clinicId } = await requireRole(["owner"]);
  const unlocked = await canSeeWages(clinicId);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { data } = await supabase
    .from("reservation_staff")
    .select("id, name, display_color, hourly_wage")
    .eq("clinic_id", clinicId)
    .eq("is_active", true)
    .eq("attendance_excluded", false)
    .order("sort_order")
    .order("created_at");
  return (data ?? []).map((s) => ({
    id: s.id as string,
    name: s.name as string,
    display_color: (s.display_color as string | null) ?? null,
    // 解錠していない画面には金額そのものを渡さない（DevTools でも見えないように）
    hourlyWage: unlocked ? ((s.hourly_wage as number | null) ?? null) : null,
  }));
}

/** オーナー：時給の保存（owner専用＋合言葉） */
export async function setStaffWage(staffId: string, wage: number | null): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  if (!(await canSeeWages(clinicId))) {
    return { success: false, error: "先に合言葉を入力してください" };
  }
  if (wage != null && (!Number.isFinite(wage) || wage < 0 || wage > 100000)) {
    return { success: false, error: "時給の値が正しくありません" };
  }
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const { error } = await supabase
    .from("reservation_staff")
    .update({ hourly_wage: wage })
    .eq("clinic_id", clinicId)
    .eq("id", staffId);
  return error ? { success: false, error: error.message } : { success: true };
}

export type AttendanceRecord = {
  id: string;
  staffId: string;
  staffName: string;
  displayColor: string | null;
  workDate: string;        // "YYYY-MM-DD"
  clockInAt: string | null;
  clockOutAt: string | null;
  isOvertime: boolean;
  reasonType: OvertimeReasonType | null;
  reasonNote: string | null;
};

/**
 * オーナー：打刻時刻の修正（owner専用）。
 *
 * 打刻そのものはサーバー時刻で入るのでスタッフには動かせない。ただし押し忘れ・
 * 二度押しは必ず起きるので、院長だけが後から直せるようにする。
 * 直したら残業判定（シフト終了＋猶予）もその場で計算し直す。
 * 誰がいつ何を直したかは audit_log に残す。
 */
export async function setAttendanceTimes(
  recordId: string,
  clockInHm: string | null,   // "HH:mm" / null=クリア
  clockOutHm: string | null,
  /** 休憩（分）。undefined＝変えない／null＝未記録に戻す（いつもの休憩→法定の最低ラインで計算） */
  breakMinutes?: number | null,
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireRole(["owner"]);
  const isHm = (v: string | null) => v === null || /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  if (!isHm(clockInHm) || !isHm(clockOutHm)) {
    return { success: false, error: "時刻は HH:MM で入力してください" };
  }
  if (breakMinutes !== undefined && !isValidBreak(breakMinutes)) {
    return { success: false, error: "休憩は0〜600分の整数で入力してください" };
  }

  const db = admin();
  const { data: before } = await db
    .from("staff_attendance")
    .select("id, staff_id, staff_name, work_date, clock_in_at, clock_out_at, is_overtime, overtime_reason_type, break_minutes")
    .eq("id", recordId)
    .eq("clinic_id", auth.clinicId)
    .maybeSingle();
  if (!before) return { success: false, error: "対象の記録が見つかりません" };

  const workDate = before.work_date as string;
  const toIso = (hm: string | null) =>
    hm === null ? null : new Date(`${workDate}T${hm}:00+09:00`).toISOString();
  const clockInAt = toIso(clockInHm);
  const clockOutAt = toIso(clockOutHm);

  if (clockInAt && clockOutAt && new Date(clockOutAt) <= new Date(clockInAt)) {
    return { success: false, error: "退勤は出勤より後の時刻にしてください" };
  }

  // 退勤を直したら残業かどうかも判定し直す（時刻だけ直って判定が古いままだと辻褄が合わない）
  const cfg = await getAttendanceConfig();
  const overtimeAfterMin = await overtimeThresholdMinutes(db, auth.clinicId, before.staff_id as string, workDate, cfg);
  const isOvertime = clockOutAt
    ? jstPartsOf(clockOutAt).minutes > overtimeAfterMin
    : false;

  const payload: Record<string, unknown> = {
    clock_in_at: clockInAt,
    clock_out_at: clockOutAt,
    is_overtime: isOvertime,
    updated_at: new Date().toISOString(),
  };
  if (breakMinutes !== undefined) payload.break_minutes = breakMinutes;
  // 残業でなくなったら、残業理由も一緒に消す（残っていると一覧の判定が矛盾する）
  if (!isOvertime) {
    payload.overtime_reason_type = null;
    payload.overtime_reason_note = null;
  }

  const { error } = await db
    .from("staff_attendance")
    .update(payload)
    .eq("id", recordId)
    .eq("clinic_id", auth.clinicId);
  if (error) return { success: false, error: error.message };

  await writeAudit({
    clinicId: auth.clinicId,
    actorUserId: auth.userId,
    actorEmail: auth.email,
    actorRole: auth.role,
    actionType: "attendance.times.update",
    targetTable: "staff_attendance",
    targetId: recordId,
    before: {
      staff_name: before.staff_name, work_date: workDate,
      clock_in_at: before.clock_in_at, clock_out_at: before.clock_out_at,
      is_overtime: before.is_overtime, break_minutes: before.break_minutes,
    },
    after: {
      staff_name: before.staff_name, work_date: workDate,
      clock_in_at: clockInAt, clock_out_at: clockOutAt,
      is_overtime: isOvertime,
      break_minutes: breakMinutes !== undefined ? breakMinutes : before.break_minutes,
    },
  });

  return { success: true };
}

/** 休憩の分数として正しいか（null＝未記録はOK） */
function isValidBreak(v: number | null): boolean {
  return v === null || (Number.isInteger(v) && v >= 0 && v <= 600);
}

// ── 勤怠一覧・給与（全員の打刻を一覧で見る・時給で計算する・直す）─────────

export type LedgerStaff = {
  id: string;
  name: string;
  displayColor: string | null;
  /** 時給。合言葉で解錠していないときは必ず null（金額そのものを画面に渡さない） */
  hourlyWage: number | null;
  /** いつもの休憩（分）。null＝未設定（法定の最低ラインで計算） */
  defaultBreakMinutes: number | null;
};

export type LedgerRecord = {
  id: string;
  staffId: string;
  staffName: string;
  workDate: string;            // "YYYY-MM-DD"
  clockIn: string | null;      // "HH:mm"（JST）
  clockOut: string | null;     // "HH:mm"（JST）
  breakMinutes: number | null; // 記録値。null＝未記録（いつもの休憩→法定の最低ラインで計算）
  isOvertime: boolean;
};

/**
 * オーナー：指定月の全員の打刻（勤怠一覧・給与ページ用）。owner専用。
 * 載せる人は勤怠管理表と同じ「今いる打刻対象のスタッフ＋その月に打刻がある人（退職者を含む）」。
 * 時間と金額の計算は画面側で lib/attendance-pay.ts を使う（修正ダイアログで保存前に結果を見せるため）。
 */
export async function getAttendanceLedger(month: string): Promise<{
  success: boolean;
  staff?: LedgerStaff[];
  records?: LedgerRecord[];
  wagesUnlocked?: boolean;
  hasWagePasscode?: boolean;
  today?: string;
  error?: string;
}> {
  const { clinicId } = await requireRole(["owner"]);
  if (!/^\d{4}-\d{2}$/.test(month)) return { success: false, error: "月の指定が不正です" };
  const [yy, mm] = month.split("-").map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = `${month}-${String(new Date(yy, mm, 0).getDate()).padStart(2, "0")}`;

  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const [wagesUnlocked, { data: settings }, { data: staffRows, error: staffErr }, attendanceRes] = await Promise.all([
    canSeeWages(clinicId),
    supabase.from("clinic_settings").select("wage_passcode_hash").eq("id", clinicId).maybeSingle(),
    supabase.from("reservation_staff")
      .select("id, name, display_color, hourly_wage, default_break_minutes, sort_order, is_active, attendance_excluded, created_at")
      .eq("clinic_id", clinicId)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true }),
    // 1か月×スタッフ数なので1000行には届かない（11人×31日=341行）
    supabase.from("staff_attendance")
      .select("id, staff_id, staff_name, work_date, clock_in_at, clock_out_at, break_minutes, is_overtime")
      .eq("clinic_id", clinicId)
      .gte("work_date", monthStart).lte("work_date", monthEnd)
      .order("work_date", { ascending: true }),
  ]);
  if (staffErr) return { success: false, error: staffErr.message };
  if (attendanceRes.error) return { success: false, error: attendanceRes.error.message };

  const hm = (iso: string | null) =>
    iso
      ? new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso))
      : null;

  type LedgerAttendanceRow = {
    id: string; staff_id: string; staff_name: string; work_date: string;
    clock_in_at: string | null; clock_out_at: string | null; break_minutes: number | null; is_overtime: boolean | null;
  };
  type LedgerStaffRow = {
    id: string; name: string; display_color: string | null; hourly_wage: number | null;
    default_break_minutes: number | null; is_active: boolean | null; attendance_excluded: boolean | null;
  };
  const rows = (attendanceRes.data ?? []) as LedgerAttendanceRow[];
  const punched = new Set(rows.map((r) => r.staff_id));
  const staff: LedgerStaff[] = ((staffRows ?? []) as LedgerStaffRow[])
    .filter((s) => (s.is_active !== false && s.attendance_excluded !== true) || punched.has(s.id as string))
    .map((s) => ({
      id: s.id as string,
      name: s.name as string,
      displayColor: (s.display_color as string | null) ?? null,
      hourlyWage: wagesUnlocked ? ((s.hourly_wage as number | null) ?? null) : null,
      defaultBreakMinutes: (s.default_break_minutes as number | null) ?? null,
    }));

  const records: LedgerRecord[] = rows.map((r) => ({
    id: r.id as string,
    staffId: r.staff_id as string,
    staffName: r.staff_name as string,
    workDate: r.work_date as string,
    clockIn: hm(r.clock_in_at),
    clockOut: hm(r.clock_out_at),
    breakMinutes: r.break_minutes == null ? null : Number(r.break_minutes),
    isOvertime: !!r.is_overtime,
  }));

  return {
    success: true,
    staff,
    records,
    wagesUnlocked,
    hasWagePasscode: !!(settings?.wage_passcode_hash as string | null),
    today: jstNow().date,
  };
}

/**
 * オーナー：スタッフの「いつもの休憩（分）」を決める。owner専用。
 * 休憩の記録が無い日の実働・支給額の目安はこの値で計算する。null＝未設定（法定の最低ライン）。
 */
export async function setStaffDefaultBreak(
  staffId: string,
  minutes: number | null,
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireRole(["owner"]);
  if (!isValidBreak(minutes)) return { success: false, error: "休憩は0〜600分の整数で入力してください" };
  const db = admin();
  const { data: before } = await db
    .from("reservation_staff")
    .select("id, name, default_break_minutes")
    .eq("clinic_id", auth.clinicId)
    .eq("id", staffId)
    .maybeSingle();
  if (!before) return { success: false, error: "スタッフが見つかりません" };
  const { error } = await db
    .from("reservation_staff")
    .update({ default_break_minutes: minutes })
    .eq("clinic_id", auth.clinicId)
    .eq("id", staffId);
  if (error) return { success: false, error: error.message };
  await writeAudit({
    clinicId: auth.clinicId,
    actorUserId: auth.userId,
    actorEmail: auth.email,
    actorRole: auth.role,
    actionType: "staff.default_break.update",
    targetTable: "reservation_staff",
    targetId: staffId,
    before: { name: before.name, default_break_minutes: before.default_break_minutes },
    after: { name: before.name, default_break_minutes: minutes },
  });
  return { success: true };
}

/**
 * オーナー：打刻が1件も無い日の記録を追加する（出勤も退勤も押し忘れた日など）。owner専用。
 * すでにその日の記録があるときは追加しない（一覧の「修正」から直してもらう）。
 * 残業かどうかは打刻・時刻修正と同じ基準（シフト終了＋猶予）で判定し、追加は監査ログに残す。
 */
export async function addAttendanceRecord(
  staffId: string,
  workDate: string,         // "YYYY-MM-DD"
  clockInHm: string,        // "HH:mm"
  clockOutHm: string | null,
  breakMinutes: number | null,
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireRole(["owner"]);
  const isHm = (v: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) return { success: false, error: "日付が不正です" };
  if (!clockInHm || !isHm(clockInHm)) return { success: false, error: "出勤の時刻を入力してください" };
  if (clockOutHm !== null && !isHm(clockOutHm)) return { success: false, error: "退勤の時刻は HH:MM で入力してください" };
  if (!isValidBreak(breakMinutes)) return { success: false, error: "休憩は0〜600分の整数で入力してください" };
  if (workDate > jstNow().date) return { success: false, error: "これから先の日付には追加できません" };

  const db = admin();
  const { data: staffRow } = await db
    .from("reservation_staff")
    .select("id, name")
    .eq("clinic_id", auth.clinicId)
    .eq("id", staffId)
    .maybeSingle();
  if (!staffRow) return { success: false, error: "スタッフが見つかりません" };

  const clockInAt = new Date(`${workDate}T${clockInHm}:00+09:00`).toISOString();
  const clockOutAt = clockOutHm ? new Date(`${workDate}T${clockOutHm}:00+09:00`).toISOString() : null;
  if (clockOutAt && new Date(clockOutAt) <= new Date(clockInAt)) {
    return { success: false, error: "退勤は出勤より後の時刻にしてください" };
  }

  const { data: existing } = await db
    .from("staff_attendance")
    .select("id")
    .eq("clinic_id", auth.clinicId)
    .eq("staff_id", staffId)
    .eq("work_date", workDate)
    .maybeSingle();
  if (existing) return { success: false, error: "この日の記録はすでにあります。一覧の「修正」から直してください" };

  const cfg = await getAttendanceConfig();
  const overtimeAfterMin = await overtimeThresholdMinutes(db, auth.clinicId, staffId, workDate, cfg);
  const isOvertime = clockOutAt ? jstPartsOf(clockOutAt).minutes > overtimeAfterMin : false;

  const { data: inserted, error } = await db
    .from("staff_attendance")
    .insert({
      clinic_id: auth.clinicId,
      staff_id: staffId,
      staff_name: staffRow.name as string,
      work_date: workDate,
      clock_in_at: clockInAt,
      clock_out_at: clockOutAt,
      break_minutes: breakMinutes,
      is_overtime: isOvertime,
      updated_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (error) {
    // 同時に打刻が入った場合など（1人1日1件の制約）
    if ((error as { code?: string }).code === "23505") {
      return { success: false, error: "この日の記録はすでにあります。一覧の「修正」から直してください" };
    }
    return { success: false, error: error.message };
  }

  await writeAudit({
    clinicId: auth.clinicId,
    actorUserId: auth.userId,
    actorEmail: auth.email,
    actorRole: auth.role,
    actionType: "attendance.record.create",
    targetTable: "staff_attendance",
    targetId: inserted.id as string,
    before: null,
    after: {
      staff_name: staffRow.name, work_date: workDate,
      clock_in_at: clockInAt, clock_out_at: clockOutAt,
      break_minutes: breakMinutes, is_overtime: isOvertime,
    },
  });

  return { success: true };
}

// ── Phase 2/3: 無駄な被り判定＋コスト・折半計算 ──────────

// AttendanceJudgment の型定義と判定関数は "@/lib/attendance-judgment"、
// JUDGMENT_LABEL の値は "@/lib/attendance-constants" に分離。

export type NotDoneTask = { title: string; reason: string | null };

export type AttendanceReportRecord = AttendanceRecord & {
  judgment: AttendanceJudgment | null; // null = 定時（残業ではない）
  overtimeMinutes: number;             // シフト終了（無ければ退社目標）を超えた分
  /** その日のシフト終わり "HH:mm"。null＝シフト未登録（固定時刻で判定した日） */
  shiftEnd: string | null;
  hourlyWage: number | null;
  fullPayYen: number | null;           // wasteful の満額残業代相当（時給未設定なら null）
  splitPayYen: number | null;          // 折半後の支給額
  tasksTotal: number;
  tasksDone: number;
  /** 「できなかった」と申告された業務（理由つき） */
  notDoneTasks: NotDoneTask[];
};

export type AttendanceSummary = {
  recordDays: number;
  overtimeCount: number;
  wastefulCount: number;
  overlapDays: number;        // 2人以上が残業退社した日
  wastefulFullYen: number;    // ムダな残業代（満額）合計
  wastefulSplitYen: number;   // 折半後の合計
  savedYen: number;           // 折半で抑えられる額（満額 - 折半後）
  wageMissing: boolean;       // 時給未設定の wasteful がある（金額が過小評価の可能性）
  notDoneTaskCount: number;   // 今月「できなかった」業務の件数
  /** 時給の合言葉で解錠していない＝金額は伏せている */
  wagesLocked: boolean;
};

/** timestamptz を JST の {勤務日, 0時からの分数} に変換 */
function jstPartsOf(iso: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  let hour = parseInt(get("hour"), 10);
  if (hour === 24) hour = 0;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, minutes: hour * 60 + parseInt(get("minute"), 10) };
}

/**
 * オーナー：指定月の勤怠レポート（一覧＋判定＋コスト）。owner専用。
 * 予約表（appointments）と突合して「ムダな被り」を自動判定し、時給からコスト・折半額を計算する。
 */
export async function getAttendanceReport(
  month: string,
): Promise<{ success: boolean; records?: AttendanceReportRecord[]; summary?: AttendanceSummary; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  if (!/^\d{4}-\d{2}$/.test(month)) return { success: false, error: "月の指定が不正です" };
  const wagesUnlocked = await canSeeWages(clinicId);
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();

  const [yy, mm] = month.split("-").map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = `${month}-${String(new Date(yy, mm, 0).getDate()).padStart(2, "0")}`;

  const [
    { data: settings }, { data: staffRows }, attendanceRes, apptRes,
    { data: overrideRows }, { data: weeklyRows }, { data: taskRows },
  ] = await Promise.all([
    supabase.from("clinic_settings")
      .select("work_end_target, overtime_reason_after, overtime_grace_minutes, closing_allowance_until, closing_staff_id")
      .eq("id", clinicId).maybeSingle(),
    supabase.from("reservation_staff").select("id, display_color, hourly_wage").eq("clinic_id", clinicId),
    supabase.from("staff_attendance")
      .select("id, staff_id, staff_name, work_date, clock_in_at, clock_out_at, is_overtime, overtime_reason_type, overtime_reason_note")
      .eq("clinic_id", clinicId)
      .gte("work_date", monthStart).lte("work_date", monthEnd)
      .order("work_date", { ascending: false }).order("clock_out_at", { ascending: true }),
    // シフト終わりより後まで続く予約の担当を割り出すため、月内に終わる非キャンセル予約を取得
    supabase.from("appointments")
      .select("end_time, staff_id, additional_staff")
      .eq("clinic_id", clinicId)
      .neq("status", "cancelled")
      .gte("end_time", `${monthStart}T00:00:00+09:00`)
      .lte("end_time", `${monthEnd}T23:59:59+09:00`),
    // 月内の単発シフト（勤務表と同じ優先順位で使う）
    supabase.from("staff_working_overrides")
      .select("staff_id, date, end_time, kind")
      .eq("clinic_id", clinicId)
      .neq("kind", "break")
      .gte("date", monthStart).lte("date", monthEnd),
    // 曜日テンプレのシフト
    supabase.from("staff_working_hours")
      .select("staff_id, day_of_week, end_time")
      .eq("clinic_id", clinicId),
    // 当月の業務（できなかったものを一覧に出す）
    supabase.from("staff_tasks")
      .select("staff_id, due_date, title, outcome, outcome_reason")
      .eq("clinic_id", clinicId)
      .eq("approved", true)
      .gte("due_date", monthStart).lte("due_date", monthEnd),
  ]);
  if (attendanceRes.error) return { success: false, error: attendanceRes.error.message };

  const workEndMin = toMinutes(hhmm(settings?.work_end_target as string | null, "20:00"));
  const fallbackOvertimeMin = toMinutes(hhmm(settings?.overtime_reason_after as string | null, "20:15"));
  const graceMin = graceOf(settings?.overtime_grace_minutes);
  const closingUntilMin = toMinutes(hhmm(settings?.closing_allowance_until as string | null, "20:30"));
  const closingStaffId = (settings?.closing_staff_id as string | null) ?? null;

  const colorOf = new Map<string, string | null>();
  const wageOf = new Map<string, number | null>();
  for (const s of staffRows ?? []) {
    colorOf.set(s.id as string, (s.display_color as string | null) ?? null);
    wageOf.set(s.id as string, (s.hourly_wage as number | null) ?? null);
  }

  // ── (スタッフ, 日) → シフト終了（分）。打刻時と同じ優先順位で解決する ──
  const overrideEnd = new Map<string, number | null>(); // "staff|date" → 分 / null=休み
  for (const o of overrideRows ?? []) {
    const key = `${o.staff_id}|${o.date}`;
    if (o.kind === "off" || o.kind === "leave") { overrideEnd.set(key, null); continue; }
    if (o.end_time) overrideEnd.set(key, toMinutes(String(o.end_time).slice(0, 5)));
  }
  const weeklyEnd = new Map<string, number>(); // "staff|dow" → 分
  for (const w of weeklyRows ?? []) {
    if (w.end_time) weeklyEnd.set(`${w.staff_id}|${w.day_of_week}`, toMinutes(String(w.end_time).slice(0, 5)));
  }
  const shiftEndOf = (staffId: string, date: string): number | null => {
    const k = `${staffId}|${date}`;
    if (overrideEnd.has(k)) return overrideEnd.get(k) ?? null;
    const dow = new Date(`${date}T12:00:00+09:00`).getDay();
    return weeklyEnd.get(`${staffId}|${dow}`) ?? null;
  };

  // 予約表突合: "staff|date" → その日そのスタッフの予約の最終終了時刻（分）
  const lastApptEnd = new Map<string, number>();
  for (const a of apptRes.data ?? []) {
    const end = a.end_time as string | null;
    if (!end) continue;
    const { date, minutes } = jstPartsOf(end);
    const ids: string[] = [];
    if (a.staff_id) ids.push(a.staff_id as string);
    for (const ex of (a.additional_staff as { staff_id: string }[] | null) ?? []) {
      if (ex?.staff_id) ids.push(ex.staff_id);
    }
    for (const id of ids) {
      const k = `${id}|${date}`;
      lastApptEnd.set(k, Math.max(lastApptEnd.get(k) ?? 0, minutes));
    }
  }

  // 当日の業務（できなかったもの）を "staff|date" でまとめる
  const tasksOf = new Map<string, { total: number; done: number; notDone: NotDoneTask[] }>();
  for (const t of taskRows ?? []) {
    if (!t.staff_id || !t.due_date) continue;
    const k = `${t.staff_id}|${t.due_date}`;
    const cur = tasksOf.get(k) ?? { total: 0, done: 0, notDone: [] };
    cur.total++;
    if (t.outcome === "done") cur.done++;
    else if (t.outcome === "not_done") {
      cur.notDone.push({ title: t.title as string, reason: (t.outcome_reason as string | null) ?? null });
    }
    tasksOf.set(k, cur);
  }

  const overtimeByDate = new Map<string, number>();
  const records: AttendanceReportRecord[] = (attendanceRes.data ?? []).map((r) => {
    const staffId = r.staff_id as string;
    const isOvertime = !!r.is_overtime;
    const reasonType = (r.overtime_reason_type as OvertimeReasonType | null) ?? null;
    const clockOutAt = (r.clock_out_at as string | null) ?? null;
    const workDate = r.work_date as string;
    // 合言葉で解錠していないときは金額を一切のせない（画面にも DevTools にも出ない）
    const wage = wagesUnlocked ? (wageOf.get(staffId) ?? null) : null;

    let judgment: AttendanceJudgment | null = null;
    let overtimeMinutes = 0;
    let fullPayYen: number | null = null;
    let splitPayYen: number | null = null;

    // その日のシフト終わり。無い日は従来どおり固定時刻を基準にする。
    const shiftEndMin = shiftEndOf(staffId, workDate);
    const baseMin = shiftEndMin ?? workEndMin;

    if (isOvertime) {
      overtimeByDate.set(workDate, (overtimeByDate.get(workDate) ?? 0) + 1);
      const coMin = clockOutAt ? jstPartsOf(clockOutAt).minutes : baseMin;
      // 残業時間は「シフト終わりから何分オーバーしたか」。猶予(10分)ぶんは差し引かない
      // ＝10分を超えた時点で、シフト終わりからの超過分すべてが残業になる。
      overtimeMinutes = Math.max(0, coMin - baseMin);

      // その日そのスタッフの予約が、シフト終わりより後まで入っていたか
      const apptEnd = lastApptEnd.get(`${staffId}|${workDate}`) ?? 0;
      const hasLateReservation = apptEnd > baseMin;

      judgment = judgeOvertime({
        reasonType,
        hasLateReservation,
        isClosingStaff: closingStaffId === staffId,
        withinClosingAllowance: coMin <= closingUntilMin,
      });

      if (judgment === "wasteful" && wage != null) {
        fullPayYen = Math.round((wage * overtimeMinutes) / 60);
        splitPayYen = Math.round(fullPayYen / 2);
      }
    }

    const t = tasksOf.get(`${staffId}|${workDate}`);

    return {
      id: r.id as string,
      staffId,
      staffName: r.staff_name as string,
      displayColor: colorOf.get(staffId) ?? null,
      workDate,
      clockInAt: (r.clock_in_at as string | null) ?? null,
      clockOutAt,
      isOvertime,
      reasonType,
      reasonNote: (r.overtime_reason_note as string | null) ?? null,
      judgment,
      overtimeMinutes,
      shiftEnd: shiftEndMin != null
        ? `${String(Math.floor(shiftEndMin / 60)).padStart(2, "0")}:${String(shiftEndMin % 60).padStart(2, "0")}`
        : null,
      hourlyWage: wage,
      fullPayYen,
      splitPayYen,
      tasksTotal: t?.total ?? 0,
      tasksDone: t?.done ?? 0,
      notDoneTasks: t?.notDone ?? [],
    };
  });

  const wasteful = records.filter((r) => r.judgment === "wasteful");
  const summary: AttendanceSummary = {
    recordDays: new Set(records.map((r) => r.workDate)).size,
    overtimeCount: records.filter((r) => r.isOvertime).length,
    wastefulCount: wasteful.length,
    overlapDays: [...overtimeByDate.values()].filter((n) => n >= 2).length,
    wastefulFullYen: wasteful.reduce((s, r) => s + (r.fullPayYen ?? 0), 0),
    wastefulSplitYen: wasteful.reduce((s, r) => s + (r.splitPayYen ?? 0), 0),
    savedYen: wasteful.reduce((s, r) => s + ((r.fullPayYen ?? 0) - (r.splitPayYen ?? 0)), 0),
    // 解錠していないときは「時給未設定」ではなく「伏せている」だけなので警告を出さない
    wageMissing: wagesUnlocked && wasteful.some((r) => r.hourlyWage == null),
    notDoneTaskCount: records.reduce((s, r) => s + r.notDoneTasks.length, 0),
    wagesLocked: !wagesUnlocked,
  };

  return { success: true, records, summary };
}

// ── 月次勤怠表（Excel）の元データ ──────────────────────────

/** 1日ぶんの打刻。休診日はDBを見ずに isClosed=true で返す（備考に「院休診」を出すため） */
export type AttendanceExcelDay = {
  day: number;              // 1〜31
  weekday: string;          // "月"〜"日"
  clockIn: string | null;   // "HH:mm"
  clockOut: string | null;  // "HH:mm"
  /** 休憩（分）。人によって違う（森川=120／森藤=45／パートは0）ので日ごとに持つ。null＝未記録（いつもの休憩→法定で計算） */
  breakMinutes: number | null;
  isClosed: boolean;
};

export type AttendanceExcelStaff = {
  staffId: string;
  staffName: string;
  /** いつもの休憩（分）。null＝未設定（法定の最低ライン） */
  defaultBreakMinutes: number | null;
  days: AttendanceExcelDay[];
};

/**
 * 月次勤怠表（藤川先生が今まで手作業で作っていたExcelと同じ形式）を
 * 自動生成するための元データ。owner専用。日は1日〜月末まで全部返す
 * （打刻が無い日も行として出すため）。
 * 各セルの合計・残業時間はブラウザ側（lib/attendance-excel.ts）で計算する。
 */
export async function getMonthlyAttendanceForExcel(
  month: string,
): Promise<{ success: boolean; staff?: AttendanceExcelStaff[]; error?: string }> {
  const { clinicId } = await requireRole(["owner"]);
  if (!/^\d{4}-\d{2}$/.test(month)) return { success: false, error: "月の指定が不正です" };
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();

  const [yy, mm] = month.split("-").map(Number);
  const daysInMonth = new Date(yy, mm, 0).getDate();
  const monthStart = `${month}-01`;
  const monthEnd = `${month}-${String(daysInMonth).padStart(2, "0")}`;

  const [{ data: staffRows }, { data: settings }, { data: holidays }, attendanceRes] = await Promise.all([
    // 退職者も含めて全員取る。誰を表に載せるかは下で決める
    // （退職した人でもその月に働いていれば、給与のために勤怠管理表が要る）
    supabase.from("reservation_staff")
      .select("id, name, sort_order, is_active, attendance_excluded, default_break_minutes")
      .eq("clinic_id", clinicId)
      .order("sort_order", { ascending: true }),
    supabase.from("clinic_settings").select("closed_weekdays").eq("id", clinicId).maybeSingle(),
    supabase.from("clinic_holidays").select("date").eq("clinic_id", clinicId)
      .gte("date", monthStart).lte("date", monthEnd),
    supabase.from("staff_attendance")
      .select("staff_id, work_date, clock_in_at, clock_out_at, break_minutes")
      .eq("clinic_id", clinicId)
      .gte("work_date", monthStart).lte("work_date", monthEnd),
  ]);
  if (attendanceRes.error) return { success: false, error: attendanceRes.error.message };

  const closedWeekdays = new Set(
    ((settings?.closed_weekdays as string | null) ?? "0,3").split(",").map((s) => parseInt(s.trim(), 10)),
  );
  const holidaySet = new Set((holidays ?? []).map((h: any) => h.date as string));
  const WD = ["日", "月", "火", "水", "木", "金", "土"];

  const hm = (iso: string | null) => {
    if (!iso) return null;
    return new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date(iso));
  };

  // (staff_id, work_date) -> {clockIn, clockOut, break}。同日複数打刻は最初の出勤・最後の退勤を使う
  const byKey = new Map<string, { in: string | null; out: string | null; brk: number | null }>();
  for (const r of (attendanceRes.data ?? []) as any[]) {
    const key = `${r.staff_id}|${r.work_date}`;
    const cur = byKey.get(key) ?? { in: null, out: null, brk: null };
    const inT = hm(r.clock_in_at);
    const outT = hm(r.clock_out_at);
    if (inT && (!cur.in || inT < cur.in)) cur.in = inT;
    if (outT && (!cur.out || outT > cur.out)) cur.out = outT;
    // 0 は「休憩なし」、null は「未記録」。0 を未記録と混ぜると、休憩なしの人からも休憩が引かれる
    if (r.break_minutes != null) cur.brk = Math.max(cur.brk ?? 0, Number(r.break_minutes) || 0);
    byKey.set(key, cur);
  }

  // 表に載せる人＝「今いる打刻対象のスタッフ」＋「その月に打刻がある人（退職者を含む）」。
  // 退職で is_active=false にした人を外してしまうと、最終月の勤怠管理表が出せなくなる。
  const punchedThisMonth = new Set(
    ((attendanceRes.data ?? []) as any[]).map((r) => r.staff_id as string),
  );
  const targetStaff = ((staffRows ?? []) as any[]).filter((s) => {
    const active = s.is_active !== false && s.attendance_excluded !== true;
    return active || punchedThisMonth.has(s.id as string);
  });

  const staff: AttendanceExcelStaff[] = targetStaff.map((s) => {
    const days: AttendanceExcelDay[] = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${month}-${String(d).padStart(2, "0")}`;
      // 曜日は暦日そのものから出す。"YYYY-MM-DDT00:00:00+09:00" を new Date して
      // getUTCDay すると UTC では前日になり、曜日が1日ずれる。
      const weekdayIdx = new Date(Date.UTC(yy, mm - 1, d)).getUTCDay();
      const rec = byKey.get(`${s.id}|${dateStr}`);
      days.push({
        day: d,
        weekday: WD[weekdayIdx],
        clockIn: rec?.in ?? null,
        clockOut: rec?.out ?? null,
        breakMinutes: rec?.brk ?? null,
        isClosed: closedWeekdays.has(weekdayIdx) || holidaySet.has(dateStr),
      });
    }
    return {
      staffId: s.id as string,
      staffName: s.name as string,
      defaultBreakMinutes: (s.default_break_minutes as number | null) ?? null,
      days,
    };
  });

  return { success: true, staff };
}
