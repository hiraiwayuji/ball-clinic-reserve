"use server";

import { PUBLIC_CLINIC_ID } from "@/lib/default-clinic-id";
import { pushLineToOwners, sendEmailToOwners } from "@/lib/admin-notify";
import { getLineUidFromCookie } from "@/app/actions/family-line";
import { resolveBookingCustomer, normalizeNameForMatch, pickCustomerByNameAndPhone } from "@/lib/booking-customer";
import { normalizePhone } from "@/lib/phone";
import { detectClinicMisconfig, CLINIC_MISCONFIG_USER_MESSAGE } from "@/lib/clinic-guard";

async function notifyOwner(
  name: string,
  phone: string,
  rawDate: string,
  time: string,
  visitType: string,
  symptoms: string,
  reservationNumber: string,
  isWaiting: boolean | null,
  courseName?: string | null,
  staffName?: string | null,
) {
  const visitLabel = visitType === "new" ? "初診" : "再診";
  const statusLabel = isWaiting ? "⏳【キャンセル待ち登録】" : "🔔【新規予約】";
  const courseLine = courseName ? `\nコース: ${courseName}` : "";
  const staffLine = staffName ? `\n指名: ${staffName}` : "";
  const messageText = `${statusLabel}\n\n患者名: ${name}\n日時: ${rawDate} ${time}\n電話: ${phone || "未入力"}\n種別: ${visitLabel}${courseLine}${staffLine}\n症状: ${symptoms || "なし"}\n予約番号: ${reservationNumber}`;

  await Promise.all([
    pushLineToOwners(PUBLIC_CLINIC_ID, messageText),
    sendEmailToOwners(
      PUBLIC_CLINIC_ID,
      `${statusLabel} ${name}様 ${rawDate} ${time}`,
      messageText,
    ),
  ]);
}


import { createClient as createServerClient } from "@/lib/supabase/server";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { getTimeSlots, isDateWithinAllowedRange, isTimeSlotWithinTwoHours, isTodayJST, isAddonSpanWithinBusinessHours, isNightBookingCutoff } from "@/lib/time-slots";
import { isFeatureEnabled } from "@/lib/feature-flags";
import { buildStaffSpans } from "@/lib/staff-spans";
import { fetchStaffDateBreaks } from "@/lib/staff-break-overrides";
import { getStaffSchedulesForDate } from "@/lib/staff-day-schedules";
import { countUnavailableOnlyStaff, isPoolFull, countsTowardPool, hitsBlockedSlot, type StaffNgBlock } from "@/lib/staff-ng-capacity";
import { getSpecialDayForDate } from "@/app/actions/special-days";
import { isTimeWithinStaffHoursYmd, isStaffAvailableOnYmd, isStaffSpanBookableYmd, buildStaffSchedule, offDutyStaffAt, type StaffSchedule } from "@/lib/staff-availability";

/** "HH:MM:SS"/"HH:MM"/null → "HH:MM"/null。スタッフ出勤時間（TIMEカラム）の正規化用 */
function normStaffTime(v: string | null | undefined): string | null {
  if (v == null) return null;
  const t = String(v).trim();
  if (!t) return null;
  return t.length >= 5 ? t.slice(0, 5) : t;
}

/**
 * スタッフの勤務表（曜日ごとの勤務時間・休憩）と、院の「準備・片付け分数」をまとめて取る。
 * 受付時間を勤務表から自動で出すために使う（手入力の受付時間があればそちらが優先）。
 * booking_follow_work_schedule が false の院では勤務表を返さない＝従来どおりの挙動。
 */
async function getStaffWeeklyHours(
  db: any,
  staffId: string,
): Promise<{ weekly: any[]; prep: number }> {
  try {
    const [{ data: weekly }, { data: settings }] = await Promise.all([
      db.from("staff_working_hours")
        .select("day_of_week, start_time, end_time, break_start, break_end")
        .eq("clinic_id", PUBLIC_CLINIC_ID)
        .eq("staff_id", staffId),
      db.from("clinic_settings")
        .select("booking_follow_work_schedule, booking_prep_minutes")
        .eq("id", PUBLIC_CLINIC_ID)
        .maybeSingle(),
    ]);
    if (!settings?.booking_follow_work_schedule) return { weekly: [], prep: 0 };
    const n = Number(settings?.booking_prep_minutes ?? 0);
    return { weekly: weekly ?? [], prep: Number.isFinite(n) && n > 0 ? n : 0 };
  } catch {
    return { weekly: [], prep: 0 };
  }
}
import { getBookingHorizonDays, getCurrentSchedule, getCurrentSlotDuration, getRequireLineLink, getCurrentPatientCanPickStaff } from "@/app/actions/clinic-slot";
import { getCustomerLineState } from "@/lib/line-links";
import { unstable_noStore as noStore } from "next/cache";

/**
 * 追加メニュー（水素・ヘッドスパ・汎用アドオン）を、その担当レーンに置いてよいかの共通ガード。
 *
 * 追加メニューは本予約の終了直後に自動で置かれる＝患者は開始時刻を選べない。
 * ここで担当スタッフの「休み・受付時間・休憩」を見ずに入れてしまうと、
 * 休憩中のスタッフに予約が刺さる（2026-08-22 からだ: 森川先生の休憩12:00〜14:00に
 * 13:00の「整体 全身」が入り、現場が対応不能になった）。
 * 本予約（required_staff / 指名）と同じ判定を必ず通して、置けないときは追加しない。
 *
 * - staffId が無い（レーン指定なしの追加メニュー）→ true（院の定員判定にまかせる）
 * - スケジュール設定が何も無いスタッフ → true（従来どおり制限なし）
 * - 判定に失敗（DBエラー等）→ true。ここで false にすると障害時に全院の追加メニューが
 *   黙って消え、院側が気づけないため。衝突は仮予約なので確定前に人の目が入る。
 */
async function canStaffTakeAddonSpan(
  db: any,
  staffId: string | null,
  ymd: string,
  startHHMM: string,
  durationMinutes: number,
): Promise<boolean> {
  if (!staffId) return true;
  try {
    const [{ data: st }, { data: ovr }, { data: offRows }] = await Promise.all([
      db.from("reservation_staff")
        .select("schedule_based_booking, booking_weekdays, booking_start_time, booking_end_time, booking_break_start, booking_break_end, booking_until")
        .eq("id", staffId).eq("clinic_id", PUBLIC_CLINIC_ID).maybeSingle(),
      db.from("staff_booking_dates").select("available, start_time, end_time")
        .eq("clinic_id", PUBLIC_CLINIC_ID).eq("staff_id", staffId).eq("date", ymd).maybeSingle(),
      db.from("staff_working_overrides").select("kind, start_time, blocks_booking")
        .eq("clinic_id", PUBLIC_CLINIC_ID).eq("staff_id", staffId).eq("date", ymd),
    ]);
    if (!st) return true;
    // 出勤調整の「終日休み」はレーンごと閉じる（pickStaffForBooking と同じ判定）
    const dayOff = (offRows ?? []).some(
      (o: any) => (o.kind === "off" || o.kind === "leave") && !o.start_time && o.blocks_booking !== false,
    );
    if (dayOff) return false;
    const { weekly, prep } = await getStaffWeeklyHours(db, staffId);
    const sched = buildStaffSchedule(
      st,
      ovr ? [{ date: ymd, available: !!ovr.available, start: normStaffTime(ovr.start_time), end: normStaffTime(ovr.end_time) }] : [],
      weekly,
      prep,
      (await fetchStaffDateBreaks(db, PUBLIC_CLINIC_ID, { date: ymd, staffIds: [staffId] })).get(staffId) ?? [],
    );
    if (!sched) return true;
    if (!isStaffAvailableOnYmd(ymd, sched)) return false;
    // 開始〜終了まで丸ごと受付時間内で、休憩をまたがないか
    if (!isStaffSpanBookableYmd(ymd, startHHMM, durationMinutes, sched)) return false;
    return true;
  } catch (e) {
    console.error("[canStaffTakeAddonSpan] failed:", e);
    return true;
  }
}

async function getSupabase() {
  return await createServerClient();
}

// 可用性チェック専用の管理者クライアント（RLSをバイパスして予約有無だけを確認するため）
function getAdminSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createSupabaseClient(url, key, {
    global: {
      fetch: (fetchUrl, options) => fetch(fetchUrl, { ...options, cache: 'no-store' })
    }
  });
}

const DEFAULT_CLINIC_ID = PUBLIC_CLINIC_ID;
const MAX_CAPACITY = 1; // 単一枠モード（AILUS/RELAQ等）の1枠あたり定員

/**
 * 夜のオンライン予約締切（feature_flags.night_booking_cutoff がONの院だけ）。
 * 夜8時を過ぎたら当日の22:00以降開始枠をオンラインで受けない。
 * フラグ取得に失敗したら従来どおり（締切なし）にする。管理画面の手動登録には使わない。
 */
async function isNightCutoffActive(db: any, dateStr: string, timeStr: string): Promise<boolean> {
  if (!isNightBookingCutoff(dateStr, timeStr)) return false;
  try {
    const { data } = await db
      .from("clinic_settings")
      .select("feature_flags")
      .eq("id", PUBLIC_CLINIC_ID)
      .maybeSingle();
    return isFeatureEnabled(data?.feature_flags, "night_booking_cutoff");
  } catch {
    return false;
  }
}

// 日付文字列 "YYYY-MM-DD" の曜日(0=日)。既存の required_staff チェックと同じ算出方法で統一。
function weekdayOf(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00`).getDay();
}

/**
 * その日の「同時受付枠数（定員）」を返す。
 * - clinic_settings.booking_capacity_mode = 'per_available_staff' の院:
 *     その日にオンライン受付できるスタッフ(レーン)数。
 *     ・schedule_based でないスタッフは常時1レーン
 *     ・schedule_based は staff_booking_dates の当日上書き優先、無ければ booking_weekdays
 *   ※ 0 にはせず最低1（設定ミスで全枠ロックを防ぐ）。
 * - それ以外（'single' / 未設定）: 常に 1（従来挙動・AILUS/RELAQ 等は不変）。
 */
async function getDayCapacity(
  db: { from: (t: string) => any },
  clinicId: string,
  dateStr: string,
): Promise<number> {
  return (await getDayPool(db, clinicId, dateStr)).capacity;
}

/**
 * getDayCapacity の中身。定員（capacity）に加えて「定員に数えた先生のID」も返す。
 * 先生1人だけの予約NG（clinic_blocked_slots.staff_id）を定員から引くときに、
 * 「その先生はそもそも定員に数えているか」を確かめるのに使う（staff-ng-capacity.ts）。
 * staffIds が null のときは誰を数えたか分からない（単一枠モード・取得失敗）＝NGは引かない。
 */
async function getDayPool(
  db: { from: (t: string) => any },
  clinicId: string,
  dateStr: string,
): Promise<{ capacity: number; staffIds: string[] | null }> {
  try {
    const { data: settings } = await db
      .from("clinic_settings")
      .select("booking_capacity_mode")
      .eq("id", clinicId)
      .maybeSingle();
    const mode = (settings?.booking_capacity_mode as string | undefined) ?? "single";
    if (mode !== "per_available_staff") return { capacity: MAX_CAPACITY, staffIds: null };

    const { data: staff } = await db
      .from("reservation_staff")
      .select("id, schedule_based_booking, booking_weekdays, booking_until")
      .eq("clinic_id", clinicId)
      .eq("is_active", true)
      .or("available_for_online_booking.is.null,available_for_online_booking.eq.true");
    if (!staff || staff.length === 0) return { capacity: 1, staffIds: null };

    const wd = weekdayOf(dateStr);
    const { data: overrides } = await db
      .from("staff_booking_dates")
      .select("staff_id, available")
      .eq("clinic_id", clinicId)
      .eq("date", dateStr);
    const ovrMap = new Map(
      (overrides ?? []).map((o: { staff_id: string; available: boolean }) => [o.staff_id, !!o.available]),
    );

    // その日「休み」で登録されているスタッフ（予約カレンダーのスタッフ別で名前をクリック→休み）。
    // 終日休みだけを対象にする（時間指定の私用・研修は枠を丸ごと閉じない）。
    // これを見ないと、先生が休みでも同時受付人数が減らず、院ごと休診にするしかなかった。
    const { data: offRows } = await db
      .from("staff_working_overrides")
      .select("staff_id, kind, start_time, blocks_booking")
      .eq("clinic_id", clinicId)
      .eq("date", dateStr);
    const offSet = new Set(
      (offRows ?? [])
        .filter((o: { kind?: string; start_time?: string | null; blocks_booking?: boolean | null }) =>
          (o.kind === "off" || o.kind === "leave") && !o.start_time && o.blocks_booking !== false)
        .map((o: { staff_id: string }) => o.staff_id),
    );

    const counted: string[] = [];
    for (const s of staff as Array<{ id: string; schedule_based_booking?: boolean; booking_weekdays?: string; booking_until?: string | null }>) {
      // 退職などで受付終了日を過ぎたスタッフは定員に数えない
      if (s.booking_until && dateStr > String(s.booking_until).slice(0, 10)) continue;
      // その日が休み → 定員から外す（曜日設定や schedule_based_booking より優先）
      if (offSet.has(s.id)) continue;
      // 日付ごとの上書き（staff_booking_dates）は schedule_based_booking の ON/OFF に関係なく効かせる。
      // 「この日は受付しない」と明示したのに枠が減らない、という事故を防ぐため。
      if (ovrMap.has(s.id)) { if (ovrMap.get(s.id)) counted.push(s.id); continue; }
      if (!s.schedule_based_booking) { counted.push(s.id); continue; }
      const wds = String(s.booking_weekdays ?? "")
        .split(",").map((x) => x.trim()).filter(Boolean).map(Number);
      if (wds.includes(wd)) counted.push(s.id);
    }
    // 誰も数えられなかったときは従来どおり最低1（設定ミスで全枠ロックを防ぐ）。
    // このとき staffIds は null にして、NG で 0 まで引かれないようにする。
    if (counted.length === 0) return { capacity: 1, staffIds: null };
    return { capacity: counted.length, staffIds: counted };
  } catch (e) {
    console.error("getDayCapacity failed; falling back to 1", e);
    return { capacity: 1, staffIds: null };
  }
}



/**
 * 患者が担当を選ばない院で、予約に担当（レーン）を院側のルールで自動で割り当てる。
 *
 * からだ鍼灸整骨院の運用ルール（藤川先生／2026-08-10）:
 *   - 患者に担当を見せない・選ばせない（指名制は無し）
 *   - 院としての優先順位があり、優先の先生の枠から埋めたい
 * そのため「そのメニューはこの先生しかできない（required_staff_id）」とは別に、
 * 「優先的にこの先生に入れたい（preferred_staff_id）」を用意している。
 * 優先の先生がその日休み・その時間に別の予約がある場合は、他の受付可能な先生に回す。
 *
 * 戻り値:
 *   { staff: 割り当てたスタッフ, failed: false } … 割り当てられた
 *   { staff: null, failed: false }              … 誰も受けられない。**呼び出し側は予約を断る**
 *                                                 （担当未設定のまま入れない。2026-09-24 からだ 9/24 17:40）
 *   { staff: null, failed: true }               … DB障害などで判定できなかった。従来どおり
 *                                                 担当未設定で受け付ける（障害中に全院が止まらないように）
 */
async function pickStaffForBooking(
  db: any,
  clinicId: string,
  dateStr: string,
  time: string,
  startIso: string,
  endIso: string,
  durationMinutes: number,
  preferredStaffId: string | null,
): Promise<{ staff: { id: string; name: string | null } | null; failed: boolean }> {
  try {
    const { data: staffRows } = await db
      .from("reservation_staff")
      .select("id, name, sort_order, schedule_based_booking, booking_weekdays, booking_start_time, booking_end_time, booking_break_start, booking_break_end, booking_until")
      .eq("clinic_id", clinicId)
      .eq("is_active", true)
      .or("available_for_online_booking.is.null,available_for_online_booking.eq.true");
    if (!staffRows || staffRows.length === 0) return { staff: null, failed: true };

    // その日の個別設定（受付しない日・時間の上書き）と、終日休みの登録
    const [{ data: dateRows }, { data: offRows }, { data: weeklyRows }, { data: settings }] = await Promise.all([
      db.from("staff_booking_dates").select("staff_id, available, start_time, end_time")
        .eq("clinic_id", clinicId).eq("date", dateStr),
      db.from("staff_working_overrides").select("staff_id, kind, start_time, blocks_booking")
        .eq("clinic_id", clinicId).eq("date", dateStr),
      db.from("staff_working_hours").select("staff_id, day_of_week, start_time, end_time, break_start, break_end")
        .eq("clinic_id", clinicId),
      db.from("clinic_settings").select("booking_follow_work_schedule, booking_prep_minutes")
        .eq("id", clinicId).maybeSingle(),
    ]);

    const followSchedule = !!settings?.booking_follow_work_schedule;
    const prep = followSchedule ? Number(settings?.booking_prep_minutes ?? 0) || 0 : 0;
    const offSet = new Set(
      (offRows ?? [])
        .filter((o: any) => (o.kind === "off" || o.kind === "leave") && !o.start_time && o.blocks_booking !== false)
        .map((o: any) => o.staff_id),
    );

    // 先生1人だけの予約NG（clinic_blocked_slots.staff_id）は、担当自由のコースで
    // 自動割当する候補からも除外する。ここを見ないと、受付がNGにした先生に
    // まさにその時間の予約が自動で入ってしまう（fail-closedの抜け穴になる）。
    const { data: staffBreaks } = await db
      .from("clinic_blocked_slots")
      .select("start_time, end_time, staff_id")
      .eq("clinic_id", clinicId)
      .eq("date", dateStr)
      .not("staff_id", "is", null);
    const toDayMin = (hm?: string | null) => {
      if (!hm) return null;
      const [h, m] = hm.slice(0, 5).split(":").map(Number);
      return h * 60 + m;
    };
    const reqStart = toDayMin(time)!;
    const reqEnd = reqStart + durationMinutes;
    const ngBlockedStaffIds = new Set(
      (staffBreaks ?? [])
        .filter((b: any) => {
          const bs = toDayMin(b.start_time);
          const be = toDayMin(b.end_time);
          if (bs === null || be === null) return false;
          return reqStart < be && reqEnd > bs;
        })
        .map((b: any) => b.staff_id as string),
    );

    // その日だけの休憩（予約表で動かした休憩）。勤務表の毎週の休憩より優先する。
    const dateBreaksByStaff = await fetchStaffDateBreaks(db, clinicId, { date: dateStr });

    // 優先の先生を先頭に、あとは表示順
    const ordered = [...staffRows].sort((a: any, b: any) => {
      if (preferredStaffId) {
        if (a.id === preferredStaffId) return -1;
        if (b.id === preferredStaffId) return 1;
      }
      return (a.sort_order ?? 999) - (b.sort_order ?? 999);
    });

    for (const st of ordered as any[]) {
      if (st.booking_until && dateStr > String(st.booking_until).slice(0, 10)) continue;
      if (offSet.has(st.id)) continue;
      if (ngBlockedStaffIds.has(st.id)) continue;

      const ovr = (dateRows ?? []).find((d: any) => d.staff_id === st.id);
      const sched = buildStaffSchedule(
        st,
        ovr ? [{ date: dateStr, available: !!ovr.available, start: normStaffTime(ovr.start_time), end: normStaffTime(ovr.end_time) }] : [],
        followSchedule ? (weeklyRows ?? []).filter((w: any) => w.staff_id === st.id) : [],
        prep,
        dateBreaksByStaff.get(st.id) ?? [],
      );
      if (sched) {
        if (!isStaffAvailableOnYmd(dateStr, sched)) continue;
        if (!isTimeWithinStaffHoursYmd(dateStr, time, sched)) continue;
        if (!isStaffSpanBookableYmd(dateStr, time, durationMinutes, sched)) continue;
      }

      // その時間に別の予約が入っていないか
      const { data: conflict } = await db
        .from("appointments")
        .select("id")
        .eq("clinic_id", clinicId)
        .eq("staff_id", st.id)
        .neq("status", "cancelled")
        .lt("start_time", endIso)
        .gt("end_time", startIso)
        .limit(1);
      if (conflict && conflict.length > 0) continue;

      return { staff: { id: st.id as string, name: (st.name as string) ?? null }, failed: false };
    }
    // 誰も受けられない。呼び出し側はここで予約を止める（担当未設定で入れない）。
    return { staff: null, failed: false };
  } catch (e) {
    // DB障害などで判定できなかった場合。ここを「誰も受けられない」と同じ扱いにすると
    // 障害中に全院のWeb予約が黙って止まるので、従来どおり担当未設定で受け付ける。
    console.error("[pickStaffForBooking] failed:", e);
    return { staff: null, failed: true };
  }
}

// キャンセル待ちを時間帯範囲で登録するアクション（例: 15:00 〜 20:00）
export async function createWaitlistReservation(formData: FormData) {
  try {
    // ── クリニック識別ガード（他院ドメインのボール・フォールバック時は書き込みを止める） ──
    const guard = await detectClinicMisconfig();
    if (guard.misconfigured) {
      console.error("[clinic-guard] waitlist blocked:", guard.reason);
      void pushLineToOwners(
        PUBLIC_CLINIC_ID,
        `🚨【キャンセル待ちブロック】クリニック設定の不整合を検知し、書き込みを停止しました。\n理由: ${guard.reason}`,
      );
      return { success: false, error: CLINIC_MISCONFIG_USER_MESSAGE };
    }

    const dateStr = formData.get("date") as string;
    const startTime = formData.get("startTime") as string;
    const endTime = formData.get("endTime") as string;
    const name = formData.get("name") as string;
    const phone = formData.get("phone") as string;
    const symptoms = formData.get("symptoms") as string | null;

    if (!dateStr || !startTime || !endTime || !name || !phone) {
      return { success: false, error: "必須項目が不足しています" };
    }

    // 予約可能期間（院ごと clinic_settings.booking_horizon_days）のチェック
    const horizonDays = await getBookingHorizonDays();
    const reservationDate = new Date(dateStr);
    if (!isDateWithinAllowedRange(reservationDate, false, horizonDays)) {
      return { success: false, error: `${horizonDays}日より先の予約はできません。` };
    }

    // 2時間前制限のチェック
    if (isTimeSlotWithinTwoHours(dateStr, startTime)) {
      return { success: false, error: "直前（2時間以内）のキャンセル待ちはWebからは受け付けておりません。" };
    }

    const supabase = await getSupabase();
    if (supabase) {
      const adminDb = getAdminSupabase() || supabase;

      // ── 顧客照合（通常予約と同じゲート。未登録ならアンケート誘導＝bypass禁止） ──
      // ※ これまでキャンセル待ちは無条件に customer を新規作成しており、初めての方が
      //   アンケート未記入のまま登録される bypass になっていた（2026-06-02 修正）。
      const normalizedPhone = normalizePhone(phone);
      const lineUid = await getLineUidFromCookie();
      const resolved = await resolveBookingCustomer(adminDb, {
        clinicId: DEFAULT_CLINIC_ID,
        name,
        phone: normalizedPhone,
        requestedCustomerId: (formData.get("customerId") as string) || null,
        lineUid,
        confirmedSamePerson: formData.get("confirmedSamePerson") === "true",
      });
      if (!resolved.ok) {
        return {
          success: false,
          error: resolved.error,
          requiresQuestionnaire: resolved.requiresQuestionnaire ?? false,
          needsIdentityConfirm: resolved.needsIdentityConfirm ?? false,
        };
      }
      const customerId = resolved.customerId;

      // ── LINE連携必須ゲート（通常予約と同じ。キャンセル待ちこそ連絡手段が必須） ──
      {
        const lineState = await getCustomerLineState(customerId, DEFAULT_CLINIC_ID, adminDb);
        if (!lineState.linked && (await getRequireLineLink())) {
          if (lineState.phoneDigitCount < 4 && /^\d{10,11}$/.test(normalizedPhone)) {
            await adminDb
              .from("customers")
              .update({ phone: normalizedPhone })
              .eq("id", customerId)
              .eq("clinic_id", DEFAULT_CLINIC_ID);
          }
          const phoneLast4 =
            lineState.phoneLast4 ??
            (/^\d{10,11}$/.test(normalizedPhone) ? normalizedPhone.slice(-4) : null);
          if (phoneLast4) {
            return {
              success: false,
              requiresLineLink: true,
              phoneLast4,
              error: "キャンセル待ちの受付には LINE の連携が必要です。友だち追加のうえ、電話番号の下4桁をトークで送ってください。",
            };
          }
        }
      }

      // キャンセル待ち予約を作成
      // start_time = 希望範囲の開始、end_time = 希望範囲の終了、status = "waiting"
      const startDateTime = `${dateStr}T${startTime}:00+09:00`;
      const endDateTime = `${dateStr}T${endTime}:00+09:00`;
      const memo = `【キャンセル待ち希望時間帯: ${startTime}〜${endTime}】${symptoms ? ` ${symptoms}` : ""}`;

      const { data: appointment, error: aptErr } = await adminDb
        .from("appointments")
        .insert([{
          customer_id: customerId,
          start_time: startDateTime,
          end_time: endDateTime,
          memo,
          is_first_visit: false,
          status: "waiting",
          clinic_id: DEFAULT_CLINIC_ID
        }])
        .select()
        .single();

      if (aptErr || !appointment) {
        return { success: false, error: "キャンセル待ち登録に失敗しました" };
      }

      const reservationNumber = appointment.id.split('-')[0].toUpperCase();
      return { success: true, reservationNumber };
    } else {
      // デモモード（Supabase未設定）
      await new Promise(resolve => setTimeout(resolve, 800));
      const demoNumber = Math.random().toString(36).substring(2, 8).toUpperCase();
      return { success: true, reservationNumber: demoNumber };
    }
  } catch (err) {
    console.error(err);
    return { success: false, error: "エラーが発生しました。お手数ですが、お電話またはLINEにてご予約ください。" };
  }
}

/**
 * LINE連携必須ゲートのポーリング用：お名前＋電話番号から顧客を特定し、
 * LINE連携が完了したかだけを返す（個人情報は返さない）。
 * 照合ルールは createReservation と同じ（pickCustomerByNameAndPhone）。
 */
export async function getLineLinkStatus(params: { name?: string; phone?: string; confirmedSamePerson?: boolean }): Promise<{ linked: boolean }> {
  noStore();
  try {
    const adminDb = getAdminSupabase();
    if (!adminDb) return { linked: false };
    // 照合ルールは createReservation（resolveBookingCustomer）と同じ pickCustomerByNameAndPhone。
    // 以前は「電話が一致した人」を先に選んでいたため、兄弟で電話を共有していると
    // 兄の連携状況を見て「連携済み」と返し、弟の予約が連携待ちのまま進まなかった。
    const { data: clinicCustomers } = await adminDb
      .from("customers")
      .select("id, name, phone")
      .eq("clinic_id", PUBLIC_CLINIC_ID);
    const picked = pickCustomerByNameAndPhone(
      (clinicCustomers ?? []) as { id: string; name: string | null; phone: string | null }[],
      { name: params.name ?? "", phone: params.phone ?? "" },
    );
    const customerId =
      picked.kind === "match" || (picked.kind === "phone_only" && params.confirmedSamePerson)
        ? picked.customer.id
        : null;
    if (!customerId) return { linked: false };

    const state = await getCustomerLineState(customerId, PUBLIC_CLINIC_ID, adminDb);
    return { linked: state.linked };
  } catch (e) {
    console.error("[getLineLinkStatus] error:", e);
    return { linked: false };
  }
}

// 指定月の各日の予約数を取得するアクション
export async function getMonthlyAvailability(year: number, month: number): Promise<Record<string, number>> {
  noStore();
  const supabase = getAdminSupabase() || await getSupabase();
  if (!supabase) return {};

  try {
    const startOfMonth = `${year}-${String(month).padStart(2, '0')}-01T00:00:00+09:00`;
    const lastDay = new Date(year, month, 0).getDate();
    const endOfMonth = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59+09:00`;

    const { data, error } = await supabase
      .from("appointments")
      .select("start_time, end_time")
      .eq("clinic_id", DEFAULT_CLINIC_ID)
      .gte("start_time", startOfMonth)
      .lte("start_time", endOfMonth)
      .neq("status", "cancelled");

    if (error) {
      console.error("Failed to fetch monthly availability:", error);
      return {};
    }

    // 日付ごとの予約数をカウント（1枠＝院の予約枠サイズ。営業時間内のみ）。
    // 30分決め打ちだと、20分刻みの院（からだ鍼灸整骨院）で 11:30 のような
    // 存在しない時刻を数え、実在する 11:20 を数え落として混み具合がズレる。
    const slotMinutes = await getCurrentSlotDuration();
    const counts: Record<string, number> = {};
    data.forEach((app: { start_time: string, end_time?: string }) => {
      // データベースから返される時刻はUTCとして解釈されるべき (例: "2026-03-16T04:00:00+00:00")
      const dStart = new Date(app.start_time);
      const dEnd = app.end_time ? new Date(app.end_time) : new Date(dStart.getTime() + slotMinutes * 60000);

      let current = dStart.getTime();
      while (current < dEnd.getTime()) {
        // JavascriptのDateはシステムのローカルタイムゾーンで解釈されるため、明示的にJSTへフォーマットする
        // サーバーがUTCで動いている場合を考慮し、JST(+9h)を足してISO文字列の先頭を使うなどの手動計算はズレやすい。
        // 代わりに toLocaleString で JST の文字列を取得してから必要な部分を抽出する。
        const jstFormatter = new Intl.DateTimeFormat('ja-JP', {
          timeZone: 'Asia/Tokyo',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
        
        const parts = jstFormatter.formatToParts(new Date(current));
        const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
        const dateKey = `${p.year}-${p.month}-${p.day}`; // YYYY-MM-DD
        const slotTime = `${p.hour}:${p.minute}`; // HH:mm
        
        const slotDateObj = new Date(`${dateKey}T00:00:00+09:00`);
        const businessSlots = getTimeSlots(slotDateObj, { slotMinutes });

        if (businessSlots.includes(slotTime)) {
          counts[dateKey] = (counts[dateKey] || 0) + 1;
        }
        current += slotMinutes * 60000;
      }
    });

    // 1日の総枠数 * 定員 でしきい値を計算（カレンダーの「残りわずか」等の判定用）
    return counts;
  } catch (err) {
    console.error(err);
    return {};
  }
}

// メニュー未選択の呼び出しに返す「終日ふさがり」リスト（5分刻みの全時刻）。
// どの slotMinutes 設定（15/20/30分）のグリッドでも includes() が必ずヒットする。
const ALL_DAY_BLOCKED: string[] = (() => {
  const out: string[] = [];
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 5) {
      out.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
    }
  }
  return out;
})();

// 指定日の予約状況（埋まっている時間帯）を取得するアクション
// courseId を渡すと、そのコースの担当(レーン)の空きで判定する（レーンが空いていれば予約可）。
// 担当未設定のコースは、その日の定員(プール)で判定する。
//
// 🚨 courseId 無しでは空き判定をしない（fail-closed＝全枠ふさがりを返す）。
// メニュー未選択だと定員プール判定になり、ボール枠が埋まっていても さみ/水素 等の
// 別レーンが空いていれば「◯空き」に見えてしまい、ダブルブッキングの温床になるため。
// 例外は予約変更（コース無しの旧予約）だけで、opts.allowWithoutCourse で明示する。
export async function getDailyAvailability(
  dateStr: string,
  courseId?: string | null,
  opts?: { allowWithoutCourse?: boolean },
) {
  noStore();
  const supabase = getAdminSupabase() || await getSupabase();
  if (!supabase) return [];

  if (!courseId && !opts?.allowWithoutCourse) {
    return ALL_DAY_BLOCKED;
  }

  try {
    const startOfDay = `${dateStr}T00:00:00+09:00`;
    const endOfDay = `${dateStr}T23:59:59+09:00`;

    // コースに担当(レーン)が設定されていれば、そのレーンの空きで判定する
    let requiredStaffId: string | null = null;
    // メニューの所要時間。定員から「NG・受付時間外の先生」を引くときの判定幅に使う。
    // 登録ガード（createReservation）も同じ所要時間で判定するので、ここを 5分固定にすると
    // 「画面では選べるのに登録で弾かれる」になる。
    let courseMinutes: number | null = null;
    if (courseId) {
      const { data: c } = await supabase
        .from("reservation_courses")
        .select("id, required_staff_id, duration_minutes")
        .eq("id", courseId)
        .eq("clinic_id", DEFAULT_CLINIC_ID)
        .maybeSingle();
      // 自院に存在しない courseId（他院IDや無効値）も fail-closed
      if (!c) return ALL_DAY_BLOCKED;
      requiredStaffId = (c?.required_staff_id as string | null) ?? null;
      const d = Number((c as { duration_minutes?: number | null }).duration_minutes ?? 0);
      courseMinutes = Number.isFinite(d) && d > 0 ? d : null;
    }

    const dayPool = await getDayPool(supabase, DEFAULT_CLINIC_ID, dateStr);
    const dayCapacity = dayPool.capacity;

    const { data, error } = await supabase
      .from("appointments")
      .select("start_time, end_time, staff_id, status, course_id, additional_staff, additional_courses")
      .eq("clinic_id", DEFAULT_CLINIC_ID)
      .gte("start_time", startOfDay)
      .lte("start_time", endOfDay)
      .neq("status", "cancelled");

    if (error) {
      console.error("Failed to fetch availability:", error);
      return [];
    }

    // 🚨 1件の予約を2人の先生が前後に分けて受け持つことがある（からだ鍼灸整骨院）。
    //   例) 的場様 14:20-15:00 ＝ 森川（保険施術20分）14:20-14:40 ＋ 森藤（鍼灸1部位20分）14:40-15:00
    // 主担当(staff_id)だけを見て予約まるごとを塞ぐと、
    //   ・森川先生は 14:40 に空いているのに患者さんが予約できない
    //   ・森藤先生は 14:40 が埋まっているのに空きに見えて二重に予約できてしまう
    // 院内側（adminDaySlots / findLaneConflict）は buildStaffSpans で先生ごとに
    // 分けて判定しているので、患者さん側もそろえる（2026-08-29）。
    // メニューの所要時間は交代時刻を決めるのに使う。
    const slotMinutes = await getCurrentSlotDuration();
    const spanCourseIds = new Set<string>();
    for (const app of (data ?? []) as { course_id?: string | null; additional_courses?: { course_id?: string }[] | null }[]) {
      if (app.course_id) spanCourseIds.add(app.course_id);
      for (const ac of app.additional_courses ?? []) if (ac?.course_id) spanCourseIds.add(ac.course_id);
    }
    const spanDurationById = new Map<string, number>();
    if (spanCourseIds.size > 0) {
      const { data: spanCourses } = await supabase
        .from("reservation_courses")
        .select("id, duration_minutes")
        .eq("clinic_id", DEFAULT_CLINIC_ID)
        .in("id", [...spanCourseIds]);
      for (const c of (spanCourses ?? []) as { id: string; duration_minutes: number | null }[]) {
        if (c.duration_minutes && c.duration_minutes > 0) spanDurationById.set(c.id, c.duration_minutes);
      }
    }
    /** 指定の先生が、その予約で実際に受け持つ時間帯（担当していなければ null） */
    const laneSpanOf = (
      app: {
        start_time: string; end_time?: string | null; staff_id?: string | null;
        course_id?: string | null;
        additional_staff?: { staff_id: string }[] | null;
        additional_courses?: { course_id: string }[] | null;
      },
      staffId: string,
    ): { start: Date; end: Date } | null => {
      const spans = buildStaffSpans({
        startTime: app.start_time,
        endTime: app.end_time ?? null,
        staffId: app.staff_id ?? null,
        mainMinutes: app.course_id ? (spanDurationById.get(app.course_id) ?? null) : null,
        additionalStaff: app.additional_staff ?? null,
        additionalCourses: app.additional_courses ?? null,
        additionalMinutes: (app.additional_courses ?? []).map((ac) =>
          ac?.course_id ? (spanDurationById.get(ac.course_id) ?? null) : null,
        ),
        fallbackMinutes: slotMinutes,
      });
      const mine = spans.find((sp) => sp.staffId === staffId);
      return mine ? { start: new Date(mine.startIso), end: new Date(mine.endIso) } : null;
    };

    // 取得した予約日時の開始・終了から、時刻ごとの予約数をカウント。
    // 🚨 以前は 30分刻みで展開していたため、20分刻みの院（からだ鍼灸整骨院）で
    //    10:00〜10:40 の予約が「10:00」「10:30」になり、実在する枠 10:20 が
    //    空きのまま残っていた（患者さんには空きに見えるのに予約すると弾かれる）。
    //    休憩枠と同じ 5分刻みで展開すれば 10/15/20/30分 どの院でも正しく塞がる。
    const EXPAND_STEP_MS = 5 * 60000;
    const slotCounts: Record<string, number> = {};
    // その時刻に自分の予約を持っている先生（先生個別NGを定員から二重に引かないために使う）
    const busyStaffByTime: Record<string, Set<string>> = {};
    // 定員に数えた先生の予約＋担当未設定の実予約だけの数（NGで減らした定員と比べる側）
    const poolIds = new Set(dayPool.staffIds ?? []);
    const poolCounts: Record<string, number> = {};
    (data ?? []).forEach((app: {
      start_time: string, end_time?: string, staff_id?: string | null, status?: string,
      course_id?: string | null,
      additional_staff?: { staff_id: string }[] | null,
      additional_courses?: { course_id: string }[] | null,
    }) => {
      // コース担当が指定されている場合は、そのレーンの予約を数える。
      // 担当未設定の実予約（pending/confirmed）はどのレーンを使うか確定していないため、
      // 安全側に倒して全レーンの埋まり扱いにする（キャンセル待ち waiting は時間帯の希望
      // 登録であって枠を持たないので除外）。
      //
      // その先生が主担当でも追加担当でも、受け持つのは予約まるごとではなく自分の時間帯だけ。
      let start = new Date(app.start_time);
      let end = app.end_time ? new Date(app.end_time) : new Date(start.getTime() + EXPAND_STEP_MS);
      if (requiredStaffId) {
        const mine = laneSpanOf(app, requiredStaffId);
        if (mine) {
          // 主担当・追加担当のどちらでも、この先生が受け持つ時間だけを塞ぐ
          start = mine.start;
          end = mine.end;
        } else {
          // この先生は担当していない。担当未設定の実予約だけは安全側に倒して塞ぐ。
          const isUnassignedRealBooking = !app.staff_id && app.status !== "waiting";
          if (!isUnassignedRealBooking) return;
        }
      }

      let current = start.getTime();
      while (current < end.getTime()) {
        const jstFormatter = new Intl.DateTimeFormat('ja-JP', {
          timeZone: 'Asia/Tokyo',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        });

        const timeKey = jstFormatter.format(new Date(current)); // "HH:mm" in JST

        slotCounts[timeKey] = (slotCounts[timeKey] || 0) + 1;
        if (app.staff_id) (busyStaffByTime[timeKey] ??= new Set()).add(app.staff_id);
        if (countsTowardPool(app, poolIds)) poolCounts[timeKey] = (poolCounts[timeKey] || 0) + 1;
        current += EXPAND_STEP_MS;
      }
    });

    // 担当レーン指定時は1名で満枠、未指定時はその日の定員で判定
    const threshold = requiredStaffId ? 1 : dayCapacity;

    const { data: breaks } = await supabase
      .from("clinic_blocked_slots")
      .select("start_time, end_time, staff_id")
      .eq("clinic_id", DEFAULT_CLINIC_ID)
      .eq("date", dateStr);

    // 🚨 担当自由のメニューは、先生個別の予約NG（対応不可）と、その時間に
    // 受付時間外・休憩の先生のぶんだけ定員を減らす。
    // これをしないと、NGにした先生・もう受付が終わっている先生も「空いている1人」に数えられ、
    // 実際には誰も受けられない時間まで ◯空き に見える。
    //   2026-09-21 からだ 9/22: NG の先生が定員に残っていた
    //   2026-09-24 からだ 9/24 17:40: 森川=対応不可・森藤=受付17:30まで で誰も受けられないのに ◯
    // サーバー側の最終ガード（createReservation）も同じ countUnavailableOnlyStaff を使う。
    const spanMinutes = courseMinutes ?? slotMinutes;
    // 担当固定コースはその先生、担当自由コースは定員に数えた先生ぜんいんの受付時間・休憩を読む。
    // 🚨 担当固定コースで読まないと、画面側は開始時刻しか見ない filterSlotsByStaffSchedule だけになり、
    // 受付 17:30 までの先生に 17:20 の20分枠が ◯ で出て、申し込みの最後に
    // 「受付時間・休憩にかかってしまいます」で弾かれる（2026-09-24 検品3回目）。
    const scheduleStaffIds = requiredStaffId ? [requiredStaffId] : [...poolIds];
    const staffSchedules = scheduleStaffIds.length > 0
      ? await getStaffSchedulesForDate(supabase, DEFAULT_CLINIC_ID, dateStr, scheduleStaffIds)
      : new Map<string, StaffSchedule | null>();
    const poolSchedules = requiredStaffId ? new Map<string, StaffSchedule | null>() : staffSchedules;
    const hasStaffNg = !requiredStaffId && poolIds.size > 0
      && ((breaks ?? []).some((b: StaffNgBlock) => !!b.staff_id && poolIds.has(b.staff_id))
        || [...poolSchedules.values()].some((s) => !!s));
    const keyOfMin = (min: number) =>
      `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
    /**
     * その時刻「から」メニューを始められないか。
     *
     * 🚨 返すのは「開始できない時刻」であって「その一瞬だけ埋まっている時刻」ではない。
     * 施術の終わりまで（timeKey 〜 timeKey+所要時間）を丸ごと見る:
     *   - 定員から引くのは、その施術時間ぜんぶを受けられない先生（NG・受付時間外・休憩）
     *   - 途中の5分でも定員が埋まっていたら開始できない
     *   - 休憩（院ぜんたいの休憩・担当固定コースならその先生の予約NG）に少しでもかかったら不可
     * 登録ガード（createReservation）も所要時間ぶんの重なりで判定しているので、ここを
     * 「その一瞬だけ」にすると「選べるのに登録できない」に戻る（2026-09-24 検品指摘）。
     * 画面側で所要時間ぶんの連続枠を数え直す必要も無くなる（数えると二重に塞がる）。
     */
    const isFullAt = (timeKey: string): boolean => {
      const [h, m] = timeKey.split(":").map(Number);
      const t = h * 60 + m;
      const end = t + spanMinutes;
      // 🚨 休憩に「食い込む」開始時刻も塞ぐ（2026-09-24 検品2回目の指摘）。
      // 例: 祝日の休憩 13:00〜13:40 に 40分メニューの 12:40 を選ぶと 12:40〜13:20 が休憩に
      // かぶる。ここを見ないと、患者さんは 12:40 を選べるのに、お名前やアンケートを
      // 全部入れたあと登録ガード（hitBreak）で弾かれる。条件は登録ガードと同じで、
      // 先生1人だけの予約NGは、その先生が必須のコース（requiredStaffId一致）だけを塞ぐ。
      if (hitsBlockedSlot((breaks ?? []) as StaffNgBlock[], t, end, requiredStaffId)) return true;
      // 担当固定コースは、その先生が施術の終わりまで受けられる時間だけ ◯ にする。
      // 開始時刻だけ見ていると、受付 17:30 までの先生に 17:20 の20分枠が出てしまう。
      if (requiredStaffId && offDutyStaffAt(staffSchedules, dateStr, timeKey, spanMinutes).has(requiredStaffId)) {
        return true;
      }
      // 施術時間のどこかで自分の予約を持っている先生は、予約数の側で数えているので二重に引かない
      let ngOnly = 0;
      if (hasStaffNg) {
        const busyInSpan = new Set<string>();
        for (let u = t; u < end; u += 5) {
          for (const id of busyStaffByTime[keyOfMin(u)] ?? []) busyInSpan.add(id);
        }
        ngOnly = countUnavailableOnlyStaff(
          (breaks ?? []) as StaffNgBlock[], poolIds, t, end, busyInSpan,
          offDutyStaffAt(poolSchedules, dateStr, timeKey, spanMinutes),
        );
      }
      for (let u = t; u < end; u += 5) {
        const k = keyOfMin(u);
        const total = slotCounts[k] || 0;
        if (!hasStaffNg) {
          if (total >= threshold) return true;
          continue;
        }
        if (isPoolFull({ totalCount: total, poolCount: poolCounts[k] || 0, capacity: threshold, ngOnly })) return true;
      }
      return false;
    };

    // 臨時の休憩枠（clinic_blocked_slots）も予約不可として合流させる。
    // 患者のスロット粒度（15/20/30分）に依存せず確実に塞ぐため、休憩 [start, end) を
    // 5分刻みのキーに展開して union する（ALL_DAY_BLOCKED と同じ粒度）。
    const blockedSet = new Set<string>();
    // 予約が1件も無い時刻でも、NG・受付時間外で定員が0になっていれば塞ぐ
    for (const key of ALL_DAY_BLOCKED) {
      if (isFullAt(key)) blockedSet.add(key);
    }
    (breaks ?? []).forEach((b: { start_time?: string; end_time?: string; staff_id?: string | null }) => {
      // staff_id 指定の枠（受付が特定の先生だけを予約NGにしたもの）は、
      // その先生が必須のコース（requiredStaffId一致）だけを塞ぐ。担当自由のコースは
      // 他の先生が空いていれば予約できるので、ここでは塞がない。
      if (b.staff_id && b.staff_id !== requiredStaffId) return;
      const toMin = (hm?: string) => {
        if (!hm) return null;
        const [h, m] = hm.slice(0, 5).split(":").map(Number);
        return h * 60 + m;
      };
      const s = toMin(b.start_time);
      const e = toMin(b.end_time);
      if (s === null || e === null) return;
      for (let t = s; t < e; t += 5) {
        blockedSet.add(`${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`);
      }
    });

    // 夜のオンライン予約締切（ONの院だけ）: 20時を過ぎたら当日の22時以降を表示上も予約不可にする
    if (await isNightCutoffActive(supabase, dateStr, "22:00")) {
      for (const key of ALL_DAY_BLOCKED) {
        if (key >= "22:00") blockedSet.add(key);
      }
    }

    return Array.from(blockedSet);
  } catch (err) {
    console.error(err);
    return [];
  }
}

export async function createReservation(formData: FormData) {
  try {
    // ── クリニック識別ガード（他院ドメインのボール・フォールバック時は書き込みを止める） ──
    const guard = await detectClinicMisconfig();
    if (guard.misconfigured) {
      console.error("[clinic-guard] reservation blocked:", guard.reason);
      void pushLineToOwners(
        PUBLIC_CLINIC_ID,
        `🚨【予約ブロック】クリニック設定の不整合を検知し、Web予約の書き込みを停止しました。\n理由: ${guard.reason}\n→ env(NEXT_PUBLIC_CLINIC_ID/NAME)を確認し、Build Cache OFF で再デプロイしてください。`,
      );
      return { success: false, error: CLINIC_MISCONFIG_USER_MESSAGE };
    }

    const rawDate = formData.get("date") as string;
    const time = formData.get("time") as string;
    const name = formData.get("name") as string;
    const rawPhone = formData.get("phone") as string;
    // ハイフン・スペースを除去して正規化（アンケートDBと形式を統一）
    const phone = normalizePhone(rawPhone);
    const visitType = formData.get("visitType") as string;
    const symptoms = formData.get("symptoms") as string;
    const isWaitlistIntent = formData.get("isWaitlistIntent") === "true";
    const courseId = (formData.get("courseId") as string) || null;
    let courseName = (formData.get("courseName") as string) || null;
    let courseDurationStr = formData.get("courseDurationMinutes") as string | null;
    let staffId = (formData.get("staffId") as string) || null;
    let staffName = (formData.get("staffName") as string) || null;
    // メニューに設定された「優先担当」。患者には見せず、院側の割り当てにだけ使う。
    let preferredStaffId: string | null = null;
    const roomId = (formData.get("roomId") as string) || null;
    const roomName = (formData.get("roomName") as string) || null;
    const requestedCustomerId = (formData.get("customerId") as string) || null;

    const isFirstVisit = visitType === "new";

    if (!rawDate || !time || !name) {
      return { success: false, error: "必須項目が不足しています" };
    }

    if (isFirstVisit && !phone) {
      return { success: false, error: "初診の場合は電話番号が必須です" };
    }

    // ── メニュー必須（フロントの抜け道対策としてサーバ側でも二重チェック） ──
    // メニュー未選択だと所要時間が分からず、レーン判定もできないまま
    // 「埋まっている時間への仮予約」が通ってしまう。コースを運用している院では必須。
    if (!courseId) {
      const checkDb = getAdminSupabase();
      if (checkDb) {
        const { count: activeCourseCount } = await checkDb
          .from("reservation_courses")
          .select("id", { count: "exact", head: true })
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .eq("is_active", true);
        if ((activeCourseCount ?? 0) > 0) {
          return {
            success: false,
            error: "施術メニューが選択されていません。お手数ですが、メニューを選んでからお申し込みください。",
            requiresCourse: true,
          };
        }
      }
    }

    // 予約可能期間（院ごと clinic_settings.booking_horizon_days）のチェック
    const horizonDays = await getBookingHorizonDays();
    const reservationDate = new Date(rawDate);
    if (!isDateWithinAllowedRange(reservationDate, false, horizonDays)) {
      return { success: false, error: `${horizonDays}日より先の予約はできません。` };
    }

    // 2時間前制限のチェック
    if (isTimeSlotWithinTwoHours(rawDate, time)) {
      return { success: false, error: "直前（2時間以内）のご予約はお電話またはLINEなどでお問い合わせください。" };
    }

    // 夜のオンライン予約締切（ONの院だけ）: 20時を過ぎたら当日の22時以降はオンライン不可
    if (await isNightCutoffActive(getAdminSupabase() || await getSupabase(), rawDate, time)) {
      return { success: false, error: "本日の22時以降のご予約は、20時を過ぎたためオンラインでは受け付けておりません。お電話またはLINEなどでお問い合わせください。" };
    }

    // 臨時営業日（clinic_special_days）による制限（休診・当日予約停止・臨時営業時間外）を弾く。
    // UI 側でも制御しているが、細工POST対策としてサーバ側でも二重チェック（fail-closed）。
    {
      const special = await getSpecialDayForDate(rawDate);
      if (special) {
        if (special.closed) {
          return { success: false, error: "申し訳ございません、この日は休診です。" };
        }
        if (special.blockSameDay && isTodayJST(rawDate)) {
          return { success: false, error: "この日は当日のご予約を受け付けておりません。前日までにご予約ください。" };
        }
        const toMinLocal = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
        const slotMin = toMinLocal(time);
        if (special.openTime && slotMin < toMinLocal(special.openTime)) {
          return { success: false, error: `この日は ${special.openTime}〜 の受付です。` };
        }
        if (special.closeTime && slotMin >= toMinLocal(special.closeTime)) {
          return { success: false, error: `この日は 〜${special.closeTime} の受付です。` };
        }
      }
    }

    const supabase = await getSupabase();
    if (supabase) {
      let customerId: string | null = null;

      const adminDb = getAdminSupabase() || supabase;

      // ── 担当固定コース（さみ整体など）の出勤日チェック＋担当の自動確定 ──
      // required_staff_id 付きコースは、そのスタッフが出勤している日だけ予約可。
      let staffViaRequiredCourse = false;
      if (courseId) {
        const { data: courseRow } = await adminDb
          .from("reservation_courses")
          .select("required_staff_id, preferred_staff_id, name, duration_minutes, is_active, is_bookable_addon")
          .eq("id", courseId)
          .eq("clinic_id", PUBLIC_CLINIC_ID)
          .maybeSingle();
        // 自院に実在する有効コースかをサーバ側で検証（他院IDや停止済みコースを弾く）
        if (!courseRow || courseRow.is_active === false) {
          return {
            success: false,
            error: "選択されたメニューが見つかりませんでした。お手数ですが、メニューを選び直してください。",
            requiresCourse: true,
          };
        }
        // 実費アドオン（鍼灸など）は単体では予約不可。土台メニューを主に選んでもらう（fail-closed）。
        // フロントは一覧に出さないが、直リンク・古い画面などの抜け道もサーバで塞ぐ。
        if (courseRow.is_bookable_addon === true) {
          return {
            success: false,
            error: "このメニューは単体ではご予約いただけません。まず施術メニュー（柔整・経絡・トータルリメイク・じっくり など）をお選びいただき、追加メニューとしてお選びください。",
            requiresCourse: true,
          };
        }
        // コース名・所要時間はクライアント申告ではなく DB の正値を使う
        courseName = (courseRow.name as string) ?? courseName;
        if (courseRow.duration_minutes != null) {
          courseDurationStr = String(courseRow.duration_minutes);
        }
        preferredStaffId = (courseRow?.preferred_staff_id as string | null) ?? null;
        const reqStaffId = (courseRow?.required_staff_id as string | null) ?? null;
        if (reqStaffId) {
          const { data: reqStaff } = await adminDb
            .from("reservation_staff")
            .select("id, name, schedule_based_booking, booking_weekdays, booking_start_time, booking_end_time, booking_break_start, booking_break_end, booking_until")
            .eq("id", reqStaffId)
            .eq("clinic_id", PUBLIC_CLINIC_ID)
            .maybeSingle();
          if (reqStaff) {
            const { data: ovr } = await adminDb
              .from("staff_booking_dates")
              .select("available, start_time, end_time")
              .eq("clinic_id", PUBLIC_CLINIC_ID)
              .eq("staff_id", reqStaffId)
              .eq("date", rawDate)
              .maybeSingle();
            const { weekly: reqWeekly, prep: reqPrep } = await getStaffWeeklyHours(adminDb, reqStaffId);
            const sched = buildStaffSchedule(
              reqStaff,
              ovr ? [{ date: rawDate, available: !!ovr.available, start: normStaffTime(ovr.start_time), end: normStaffTime(ovr.end_time) }] : [],
              reqWeekly,
              reqPrep,
              (await fetchStaffDateBreaks(adminDb, PUBLIC_CLINIC_ID, { date: rawDate, staffIds: [reqStaffId] })).get(reqStaffId) ?? [],
            );
            if (sched) {
              // 出勤日制（さみ・ヘッドスパ等）はその日に出勤していなければ予約不可
              if (!isStaffAvailableOnYmd(rawDate, sched)) {
                return { success: false, error: `${reqStaff.name ?? "担当"}さんはその日はご予約を受け付けていません。出勤日からお選びください。` };
              }
              // 受付時間・休憩が設定されていれば、その時間外は弾く
              if (!isTimeWithinStaffHoursYmd(rawDate, time, sched)) {
                return { success: false, error: `${reqStaff.name ?? "担当"}さんのその日の受付時間外です。お手数ですが受付時間内の時間をお選びください。` };
              }
              // 施術の終わりまで受付時間内か（休憩直前から始まる長いメニュー対策）
              const reqDur = Number(courseDurationStr) || 30;
              if (!isStaffSpanBookableYmd(rawDate, time, reqDur, sched)) {
                return { success: false, error: `このメニューは ${reqDur}分 かかるため、この時間から始めると${reqStaff.name ?? "担当"}さんの受付時間・休憩にかかってしまいます。別の時間をお選びください。` };
              }
            }
            // 担当(レーン)をそのスタッフに確定（schedule有無に関わらず）。
            // これにより各レーンが下部の「スタッフ重複チェック」で同時1名に制限される
            // （院長＝1人/水素＝1台/ヘッドスパ＝1人/さみ＝1人）。
            staffId = reqStaff.id as string;
            staffName = (reqStaff.name as string) ?? staffName;
            staffViaRequiredCourse = true;
          }
        }
      }

      // ── 患者の指名不可（patient_can_pick_staff=false）の院では、クライアントが
      // 送ってきた staffId を無条件に信用しない ──
      // required_staff_id 由来（staffViaRequiredCourse）はメニュー側の正当な固定担当なので通す。
      // それ以外の staffId（画面のタブ切り替えの状態不整合・古い画面・直接送信など）は
      // 「担当なし」として無視し、この後の pickStaffForBooking の自動割当（からだの場合
      // available_for_online_booking=false の先生は候補から除外される）に委ねる。
      // 2026-08-31: からだ・藤川先生の枠にリメイク/ピラティス以外の予約が入る事故で追加。
      if (staffId && !staffViaRequiredCourse && !(await getCurrentPatientCanPickStaff())) {
        staffId = null;
        staffName = null;
      }

      // ── 指名スタッフの出勤日チェック ──
      // 出勤日制スタッフ（さみ・ヘッドスパ等）を休みの日に指名した予約をサーバ側でも弾く
      // （フロントは出勤日以外を指名欄に出さないが、古い画面・直接送信の抜け道対策）。
      if (staffId && !staffViaRequiredCourse) {
        const { data: st } = await adminDb
          .from("reservation_staff")
          .select("name, schedule_based_booking, booking_weekdays, booking_start_time, booking_end_time, booking_break_start, booking_break_end, booking_until")
          .eq("id", staffId)
          .eq("clinic_id", PUBLIC_CLINIC_ID)
          .maybeSingle();
        if (!st) {
          // 自院に存在しない指名IDは無視して「指名なし」として続行
          staffId = null;
          staffName = null;
        } else {
          const { data: ovr } = await adminDb
            .from("staff_booking_dates")
            .select("available, start_time, end_time")
            .eq("clinic_id", PUBLIC_CLINIC_ID)
            .eq("staff_id", staffId)
            .eq("date", rawDate)
            .maybeSingle();
          const { weekly: namedWeekly, prep: namedPrep } = await getStaffWeeklyHours(adminDb, staffId);
          const sched = buildStaffSchedule(
            st,
            ovr ? [{ date: rawDate, available: !!ovr.available, start: normStaffTime(ovr.start_time), end: normStaffTime(ovr.end_time) }] : [],
            namedWeekly,
            namedPrep,
            (await fetchStaffDateBreaks(adminDb, PUBLIC_CLINIC_ID, { date: rawDate, staffIds: [staffId] })).get(staffId) ?? [],
          );
          if (sched) {
            if (!isStaffAvailableOnYmd(rawDate, sched)) {
              return { success: false, error: `${st.name ?? "ご指名の担当"}さんはその日はお休みです。指名なしにするか、別の日をお選びください。` };
            }
            // 受付時間・休憩が設定されていれば、その時間外は弾く
            if (!isTimeWithinStaffHoursYmd(rawDate, time, sched)) {
              return { success: false, error: `${st.name ?? "ご指名の担当"}さんのその日の受付時間外です。受付時間内の時間をお選びください。` };
            }
            const namedDur = Number(courseDurationStr) || 30;
            if (!isStaffSpanBookableYmd(rawDate, time, namedDur, sched)) {
              return { success: false, error: `このメニューは ${namedDur}分 かかるため、この時間から始めると${st.name ?? "ご指名の担当"}さんの受付時間・休憩にかかってしまいます。別の時間をお選びください。` };
            }
          }
        }
      }

      // ── 顧客照合（キャンセル待ち・カフェと同じ resolveBookingCustomer に一本化） ──
      // LINE家族選択 → 電話＋氏名 → 未登録ならアンケート誘導。
      // 🚨 以前はここに独自の「電話が一致したらその人＋名前を上書き」があり、
      //    兄弟で親の電話を共有していると弟の予約で兄のカルテ名が書き換わり、
      //    「同じ日にすでにご予約があります」で弾かれていた（2026-09-19）。
      const resolved = await resolveBookingCustomer(adminDb, {
        clinicId: PUBLIC_CLINIC_ID,
        name,
        phone,
        requestedCustomerId,
        lineUid: requestedCustomerId ? await getLineUidFromCookie() : null,
        confirmedSamePerson: formData.get("confirmedSamePerson") === "true",
      });
      if (!resolved.ok) {
        return {
          success: false,
          error: resolved.error,
          ...(resolved.requiresQuestionnaire ? { requiresQuestionnaire: true } : {}),
          ...(resolved.needsIdentityConfirm ? { needsIdentityConfirm: true } : {}),
        };
      }
      customerId = resolved.customerId;

      // ── LINE 連携状況と電話下4桁を取得（必須ゲート＋完了画面ポップアップ用） ──
      let lineState = await getCustomerLineState(customerId, PUBLIC_CLINIC_ID, adminDb);
      let lineLinked = lineState.linked;
      let phoneLast4 = lineState.phoneLast4;

      // ── LINE連携必須ゲート（clinic_settings.require_line_link が ON の院のみ） ──
      // 仮予約がNGだった時に院から連絡が取れるよう、連携が確認できるまで予約を作らない。
      // フロントは「友だち追加＋下4桁送信」画面を出し、連携を確認できたら同じ内容で自動再送信する。
      if (!lineLinked && (await getRequireLineLink())) {
        // 名前照合で見つかった顧客に電話が未登録だと、下4桁を送っても webhook 側で照合できない。
        // 今回フォームに入力された番号が有効なら顧客に登録して、連携コードとして使えるようにする。
        if (lineState.phoneDigitCount < 4 && /^\d{10,11}$/.test(phone)) {
          await adminDb
            .from("customers")
            .update({ phone })
            .eq("id", customerId)
            .eq("clinic_id", PUBLIC_CLINIC_ID);
          lineState = await getCustomerLineState(customerId, PUBLIC_CLINIC_ID, adminDb);
          phoneLast4 = lineState.phoneLast4;
        }
        if (lineState.phoneDigitCount >= 4) {
          return {
            success: false,
            requiresLineLink: true,
            phoneLast4,
            error: "ご予約の受付には LINE の連携が必要です。友だち追加のうえ、電話番号の下4桁をトークで送ってください。",
          };
        }
        // 有効な電話番号がどこにも無い場合は連携のしようがないため、従来どおり予約は通す
        // （完了画面のお願いポップアップでフォローする）。
      }

      const startDateTimeStr = `${rawDate}T${time}:00+09:00`;
      // ご本人が「院に確認済み」として別日重複の予約を続行したか
      const confirmedExisting = formData.get("confirmedExisting") === "true";

      // ── 重複予約チェック ──
      // 同じ日に予約がある    → ブロックして LINE へ誘導（二重予約防止）
      // 別の日に予約がある    → 警告し、ご本人が「院に確認済み」とした場合のみ通す（+オーナー通知）
      const nowIso = new Date().toISOString();
      const { data: existingAppts } = await adminDb
        .from("appointments")
        .select("id, start_time, status")
        .eq("clinic_id", PUBLIC_CLINIC_ID)
        .eq("customer_id", customerId)
        .in("status", ["pending", "confirmed", "waiting"])
        .gte("start_time", nowIso)
        .order("start_time", { ascending: true });

      const toJstDate = (iso: string) =>
        new Date(iso).toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" }); // YYYY-MM-DD
      const toJstTime = (iso: string) =>
        new Date(iso).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false });

      let hasOtherDayDuplicate = false;
      let otherDayInfo = "";
      if (existingAppts && existingAppts.length > 0) {
        const sameDay = existingAppts.find((a) => toJstDate(a.start_time) === rawDate);
        if (sameDay) {
          // 同じ日の重複 → ブロックして LINE へ誘導
          return {
            success: false,
            duplicate: "sameday",
            error: "選択された日には、すでにご予約をいただいております。お時間の変更・ご相談はLINEのメッセージよりお問い合わせください。",
          };
        }
        // 別の日にのみ予約がある場合
        const other = existingAppts[0];
        hasOtherDayDuplicate = true;
        otherDayInfo = `${toJstDate(other.start_time)} ${toJstTime(other.start_time)}`;
        if (!confirmedExisting) {
          return {
            success: false,
            duplicate: "otherday",
            existingInfo: otherDayInfo,
            error: "すでに別の日にご予約があります。",
          };
        }
        // confirmedExisting === true → 院に確認済みとして続行（予約成立後にオーナーへ通知）
      }

      // 所要時間と終了時刻（重複判定・定員判定に使用）
      // コースが選択されていればその所要時間、なければ初診60分/再診30分
      const durationMinutes = courseDurationStr
        ? Number(courseDurationStr)
        : isFirstVisit ? 60 : 30;
      const jstDate = new Date(startDateTimeStr);
      const endDate = new Date(jstDate.getTime() + durationMinutes * 60000);
      const endDateTimeStr = endDate.toISOString();

      // ── 休憩枠チェック（管理カレンダーで設定した臨時休憩は患者予約不可） ──
      // 患者が空きと思ってもサーバー側で必ず弾く（UI 抜けや細工 POST 対策・fail-closed）。
      {
        const toDayMin = (hm: string) => {
          const [h, m] = hm.slice(0, 5).split(":").map(Number);
          return h * 60 + m;
        };
        const reqStart = toDayMin(time);
        const reqEnd = reqStart + durationMinutes;
        const { data: dayBreaks } = await adminDb
          .from("clinic_blocked_slots")
          .select("start_time, end_time, staff_id")
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .eq("date", rawDate);
        const hitBreak = (dayBreaks ?? []).some((b: { start_time?: string; end_time?: string; staff_id?: string | null }) => {
          if (!b.start_time || !b.end_time) return false;
          // 先生1人だけの予約NG枠は、その先生で確定している予約だけを弾く（他の先生は空いていれば予約可）
          if (b.staff_id && b.staff_id !== staffId) return false;
          const bs = toDayMin(b.start_time);
          const be = toDayMin(b.end_time);
          return reqStart < be && reqEnd > bs; // 時間帯が重なる
        });
        if (hitBreak) {
          return { success: false, error: "申し訳ありません。その時間は受付時間外です。別のお時間をお選びください。" };
        }
      }

      // ── 予約枠の定員チェック（必ず自院のみで判定） ──
      // per_available_staff モード（ボール/からだ/マッスル）:
      //   その日の出勤レーン数まで同時受付可。時間帯が重なる予約数で判定。
      //   各レーンの「同時1名」は下部のスタッフ重複チェックで担保する。
      // single モード（AILUS/RELAQ 等）:
      //   従来通り同一開始時刻で1枠のみ（挙動を変えない）。
      const dayPool = await getDayPool(adminDb, DEFAULT_CLINIC_ID, rawDate);
      const dayCapacity = dayPool.capacity;
      let occupied = 0;
      // 時間帯が重なる予約（定員の判定と、先生個別NGの判定の両方で使う）
      const { data: overlapping } = await adminDb
        .from("appointments")
        .select("id, staff_id, status")
        .eq("clinic_id", DEFAULT_CLINIC_ID)
        .neq("status", "cancelled")
        .lt("start_time", endDateTimeStr)   // 既存の開始 < 新規の終了
        .gt("end_time", startDateTimeStr);  // 既存の終了 > 新規の開始
      if (dayCapacity <= 1) {
        const { data: sameStart } = await adminDb
          .from("appointments")
          .select("id")
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .eq("start_time", startDateTimeStr)
          .neq("status", "cancelled");
        occupied = sameStart?.length ?? 0;
      } else {
        occupied = overlapping?.length ?? 0;
      }

      // 🚨 担当が決まっていない予約（担当自由のメニュー）は、先生個別の予約NG（対応不可）と、
      // その時間に受付時間外・休憩の先生のぶんだけ定員を減らす。
      // 画面側（getDailyAvailability）と同じ countUnavailableOnlyStaff / isPoolFull / offDutyStaffAt を使う。
      // ここを揃えないと「画面では×なのに古い画面や細工POSTで入る」「担当未設定の仮予約が入る」が起きる。
      // 受付する先生が1人だけの日（dayCapacity<=1）でも同じように引く。
      // staffIds が null（単一枠モードの院など）は誰を数えたか分からないので引かない＝従来どおり。
      let ngOnly = 0;
      let poolOccupied = 0;
      if (!staffId && dayPool.staffIds && dayPool.staffIds.length > 0) {
        const { data: ngBlocks } = await adminDb
          .from("clinic_blocked_slots")
          .select("start_time, end_time, staff_id")
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .eq("date", rawDate)
          .not("staff_id", "is", null);
        const poolSchedules = await getStaffSchedulesForDate(adminDb, DEFAULT_CLINIC_ID, rawDate, dayPool.staffIds);
        const offDuty = offDutyStaffAt(poolSchedules, rawDate, time, durationMinutes);
        if ((ngBlocks && ngBlocks.length > 0) || offDuty.size > 0) {
          const poolIds = new Set<string>(dayPool.staffIds);
          const rows = (overlapping ?? []) as { staff_id?: string | null; status?: string | null }[];
          const [rh, rm] = time.slice(0, 5).split(":").map(Number);
          const reqStartMin = rh * 60 + rm;
          const busy = new Set<string>(rows.map((o) => o.staff_id).filter((x): x is string => !!x));
          ngOnly = countUnavailableOnlyStaff(
            (ngBlocks ?? []) as StaffNgBlock[], poolIds,
            reqStartMin, reqStartMin + durationMinutes, busy, offDuty,
          );
          poolOccupied = rows.filter((o) => countsTowardPool(o, poolIds)).length;
        }
      }
      const isCapacityFull = isPoolFull({
        totalCount: occupied, poolCount: poolOccupied, capacity: dayCapacity, ngOnly,
      });

      // ダブルブッキングの厳格な防御（ユーザーが空きだと思って押したのに埋まっていた場合）
      if (isCapacityFull && !isWaitlistIntent) {
        return { success: false, error: "申し訳ありません。タッチの差で予約が埋まりました。お手数ですが、別のお時間をお選びください。" };
      }

      const finalStatus = isCapacityFull ? "waiting" : "pending";

      // ── 個室の重複チェック ──
      // 同じ room_id で時間帯が重複するキャンセル以外の予約があればブロック
      if (roomId && !isCapacityFull) {
        const { data: roomConflict } = await adminDb
          .from("appointments")
          .select("id")
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .eq("room_id", roomId)
          .neq("status", "cancelled")
          .lt("start_time", endDateTimeStr)   // 既存の開始 < 新規の終了
          .gt("end_time", startDateTimeStr)   // 既存の終了 > 新規の開始
          .limit(1);
        if (roomConflict && roomConflict.length > 0) {
          return { success: false, error: "選択された個室はその時間帯すでに使用中です。別のお部屋または時間帯をお選びください。" };
        }
      }

      // ── 担当（レーン）の自動割り当て ──
      // からだ鍼灸整骨院のように患者が担当を選べない院では、ここまでで担当が決まっていない。
      // 担当未設定のまま入れると受付が毎回割り振ることになり、院の優先順位も反映されないため、
      // メニューの優先担当 → 他の受付可能なスタッフ、の順に「空いている人」を入れる。
      if (!staffId && !isCapacityFull) {
        const picked = await pickStaffForBooking(
          adminDb,
          DEFAULT_CLINIC_ID,
          rawDate,
          time,
          startDateTimeStr,
          endDateTimeStr,
          Number(courseDurationStr) || (await getCurrentSlotDuration()),
          preferredStaffId,
        );
        if (picked.staff) {
          staffId = picked.staff.id;
          staffName = picked.staff.name;
        } else if (!picked.failed && dayPool.staffIds && dayPool.staffIds.length > 0) {
          // 🚨 担当未設定のまま入れない（2026-09-24 からだ 9/24 17:40）。
          // 受けられる先生が1人もいないのに予約を作ると、予約表では担当未設定として
          // 先頭の列（からだなら藤川院長）に出てしまい、現場には「入れられない時間に
          // 予約が入った」ように見える。空き判定側（getDailyAvailability）も同じ材料で
          // 塞いでいるので、ここに来るのは古い画面・細工POST・すれ違いのときだけ。
          return {
            success: false,
            error: "申し訳ありません。その時間は対応できる担当がいなくなりました。お手数ですが、別のお時間をお選びください。",
          };
        }
      }

      // ── スタッフの重複チェック ──
      // 指名スタッフが同一時間帯に別予約を持つ場合はブロック
      if (staffId && !isCapacityFull) {
        const { data: staffConflict } = await adminDb
          .from("appointments")
          .select("id")
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .eq("staff_id", staffId)
          .neq("status", "cancelled")
          .lt("start_time", endDateTimeStr)
          .gt("end_time", startDateTimeStr)
          .limit(1);
        if (staffConflict && staffConflict.length > 0) {
          return { success: false, error: "ご指名のスタッフはその時間帯に別のご予約が入っています。他の担当者または時間帯をお選びください。" };
        }
        // 担当未設定の実予約（旧データ・メニュー無しで入った仮予約等）は
        // どのレーンを使うか確定していないため、安全側に倒して重複対象に含める
        // （キャンセル待ち waiting は時間帯の希望登録なので除外）。
        const { data: unassignedConflict } = await adminDb
          .from("appointments")
          .select("id")
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .is("staff_id", null)
          .in("status", ["pending", "confirmed"])
          .lt("start_time", endDateTimeStr)
          .gt("end_time", startDateTimeStr)
          .limit(1);
        if (unassignedConflict && unassignedConflict.length > 0) {
          return { success: false, error: "申し訳ありません。その時間帯はすでにご予約が入っています。お手数ですが、別のお時間をお選びください。" };
        }
      }

      const { error: appointmentErr, data: appointmentData } = await adminDb
        .from("appointments")
        .insert([{
          customer_id: customerId,
          start_time: startDateTimeStr,
          end_time: endDateTimeStr,
          memo: symptoms,
          is_first_visit: isFirstVisit,
          status: finalStatus,
          clinic_id: DEFAULT_CLINIC_ID,
          ...(courseId ? { course_id: courseId, course_name: courseName } : {}),
          ...(staffId ? { staff_id: staffId, staff_name: staffName } : {}),
          ...(roomId ? { room_id: roomId, room_name: roomName } : {}),
        }])
        .select()
        .single();

      if (appointmentErr || !appointmentData) {
        console.error("Appointment insertion error:", appointmentErr);
        // 除外制約（同じ担当レーンの時間かぶり＝ダブルブッキング）は DB が最終防衛で弾く。
        // PostgreSQL exclusion_violation = 23P01 / 制約名 appointments_single_resource_no_overlap。
        // 画面の空き表示とタッチの差で埋まった場合などに到達しうるので、専用の分かりやすい文言にする。
        const isOverlap =
          (appointmentErr as { code?: string })?.code === "23P01" ||
          /single_resource_no_overlap|exclusion/i.test((appointmentErr as { message?: string })?.message ?? "");
        if (isOverlap) {
          return { success: false, error: "申し訳ありません。そのお時間はすでにご予約が入っております。お手数ですが、別のお時間をお選びください。" };
        }
        return { success: false, error: "予約の登録に失敗しました。時間をおいて再度お試しいただくか、お電話・LINEにてご予約ください。" };
      }
      
      const reservationNumber = appointmentData.id.split('-')[0].toUpperCase();

      // 追加メニュー（水素・ヘッドスパ・汎用addon）の営業時間判定は、必ず院の実スケジュール
      // （営業時間・休憩時間）で行う。枠の目盛り(slot_duration_minutes)には合わせない
      // （本メニューの所要時間が枠サイズの倍数でないとズレて誤って弾かれるため）。
      const clinicSchedule = await getCurrentSchedule();

      // ── 「水素を追加」：施術の直後30分に水素予約も入れる ──
      // 施術が確定（キャンセル待ちでない）のときだけ。水素レーンが空いていて営業時間内なら追加。
      let hydrogenAdded = false;
      let hydrogenTime: string | null = null;
      let hydrogenError: string | null = null;
      const addHydrogen = formData.get("addHydrogen") === "true";
      if (addHydrogen && !isCapacityFull) {
        try {
          const { data: water } = await adminDb
            .from("reservation_courses")
            .select("id, name, duration_minutes, required_staff_id")
            .eq("clinic_id", DEFAULT_CLINIC_ID)
            .eq("name", "水素")
            .eq("is_active", true)
            .maybeSingle();
          if (water && water.id !== courseId) {
            const wDur = Number(water.duration_minutes ?? 30) || 30;
            const wStartIso = endDateTimeStr; // 施術終了直後
            const wStart = new Date(wStartIso);
            const wEndIso = new Date(wStart.getTime() + wDur * 60000).toISOString();
            const wStaffId = (water.required_staff_id as string | null) ?? null;
            // 開始スロット(HH:mm JST)が営業時間内か
            const wHHMM = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false }).format(wStart);
            // 曜日判定はサーバ(UTC)でも JST の暦日と一致させる（+09:00 を付けると前日にズレるので付けない）
            // 枠の目盛りではなく [開始, 開始+所要時間) が営業時間に収まるかで判定
            // （本メニューの所要時間が枠サイズの倍数でないと目盛りからズレて誤って弾かれるため）
            const inHours = isAddonSpanWithinBusinessHours(new Date(`${rawDate}T00:00:00`), wHHMM, wDur, clinicSchedule);
            // 水素レーンが空いているか
            let laneFree = true;
            if (wStaffId) {
              const { data: wConf } = await adminDb
                .from("appointments")
                .select("id")
                .eq("clinic_id", DEFAULT_CLINIC_ID)
                .eq("staff_id", wStaffId)
                .neq("status", "cancelled")
                .lt("start_time", wEndIso)
                .gt("end_time", wStartIso)
                .limit(1);
              laneFree = !(wConf && wConf.length > 0);
            }
            // 水素レーンの担当（水素＝1台）の休み・受付時間・休憩を見る
            const wStaffOk = await canStaffTakeAddonSpan(adminDb, wStaffId, rawDate, wHHMM, wDur);
            if (inHours && laneFree && wStaffOk) {
              const { error: wErr } = await adminDb.from("appointments").insert([{
                customer_id: customerId,
                start_time: wStartIso,
                end_time: wEndIso,
                memo: "【水素 追加】施術後に続けて",
                is_first_visit: false,
                status: "pending",
                clinic_id: DEFAULT_CLINIC_ID,
                course_id: water.id,
                course_name: water.name,
                ...(wStaffId ? { staff_id: wStaffId, staff_name: "水素" } : {}),
              }]);
              if (!wErr) { hydrogenAdded = true; hydrogenTime = wHHMM; }
              else { console.error("hydrogen insert error", wErr); hydrogenError = "水素が同じ時間にすでにご予約の可能性があります。お手数ですがLINEでお問い合わせ、または当日 院にお問い合わせください。"; }
            } else {
              // 同時刻に水素が入っている可能性 → お問い合わせへ案内（「営業時間外」など分かりにくい表現は出さない）
              hydrogenError = "水素が同じ時間にすでにご予約の可能性があります。お手数ですがLINEでお問い合わせ、または当日 院にお問い合わせください。";
            }
          }
        } catch (e) {
          console.error("hydrogen add failed", e);
          hydrogenError = "水素の追加でエラーが発生しました";
        }
      }

      // ── 「ヘッドスパを追加」：実費施術の直後にヘッドスパ(¥2000セット)を入れる ──
      // ヘッドスパが出勤日＆レーンが空き＆営業時間内のときだけ追加。価格は専用の
      // 組合せコース「ヘッドスパ（実費施術セット）」(¥2000)で反映する。
      let headspaAdded = false;
      let headspaTime: string | null = null;
      let headspaError: string | null = null;
      const addHeadspa = formData.get("addHeadspa") === "true";
      if (addHeadspa && !isCapacityFull) {
        try {
          const { data: hs } = await adminDb
            .from("reservation_courses")
            .select("id, name, duration_minutes, required_staff_id")
            .eq("clinic_id", DEFAULT_CLINIC_ID)
            .eq("name", "ヘッドスパ（実費施術セット）")
            .maybeSingle();
          if (hs && hs.id !== courseId) {
            const hStaffId = (hs.required_staff_id as string | null) ?? null;
            // ヘッドスパの出勤日チェック
            let staffOk = true;
            let hsSched: StaffSchedule | null = null;
            if (hStaffId) {
              const { data: st } = await adminDb
                .from("reservation_staff")
                .select("schedule_based_booking, booking_weekdays, booking_start_time, booking_end_time, booking_break_start, booking_break_end, booking_until")
                .eq("id", hStaffId)
                .eq("clinic_id", DEFAULT_CLINIC_ID)
                .maybeSingle();
              const { data: ovr } = await adminDb
                .from("staff_booking_dates")
                .select("available, start_time, end_time")
                .eq("clinic_id", DEFAULT_CLINIC_ID)
                .eq("staff_id", hStaffId)
                .eq("date", rawDate)
                .maybeSingle();
              const { weekly: hsWeekly, prep: hsPrep } = await getStaffWeeklyHours(adminDb, hStaffId);
              hsSched = buildStaffSchedule(
                st,
                ovr ? [{ date: rawDate, available: !!ovr.available, start: normStaffTime(ovr.start_time), end: normStaffTime(ovr.end_time) }] : [],
                hsWeekly,
                hsPrep,
                (await fetchStaffDateBreaks(adminDb, DEFAULT_CLINIC_ID, { date: rawDate, staffIds: [hStaffId] })).get(hStaffId) ?? [],
              );
              if (hsSched) staffOk = isStaffAvailableOnYmd(rawDate, hsSched);
            }
            if (!staffOk) {
              headspaError = "その日はヘッドスパがお休みでした";
            } else {
              const hDur = Number(hs.duration_minutes ?? 30) || 30;
              const hStartIso = endDateTimeStr; // 施術終了直後
              const hStart = new Date(hStartIso);
              const hEndIso = new Date(hStart.getTime() + hDur * 60000).toISOString();
              const hHHMM = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false }).format(hStart);
              // 曜日判定はサーバ(UTC)でも JST の暦日と一致させる（+09:00 を付けると前日にズレる）
              // 枠の目盛りではなく [開始, 開始+所要時間) が営業時間に収まるかで判定
              // （本メニューの所要時間が枠サイズの倍数でないと目盛りからズレて誤って弾かれるため）
              const inHours = isAddonSpanWithinBusinessHours(new Date(`${rawDate}T00:00:00`), hHHMM, hDur, clinicSchedule)
                && (!hsSched || isTimeWithinStaffHoursYmd(rawDate, hHHMM, hsSched));
              let laneFree = true;
              if (hStaffId) {
                const { data: hConf } = await adminDb
                  .from("appointments")
                  .select("id")
                  .eq("clinic_id", DEFAULT_CLINIC_ID)
                  .eq("staff_id", hStaffId)
                  .neq("status", "cancelled")
                  .lt("start_time", hEndIso)
                  .gt("end_time", hStartIso)
                  .limit(1);
                laneFree = !(hConf && hConf.length > 0);
              }
              // 開始時刻だけでなく、施術の終わりまで受付時間内か・休憩をまたがないかも見る
              const hStaffOk = await canStaffTakeAddonSpan(adminDb, hStaffId, rawDate, hHHMM, hDur);
              if (inHours && laneFree && hStaffOk) {
                const { error: hErr } = await adminDb.from("appointments").insert([{
                  customer_id: customerId,
                  start_time: hStartIso,
                  end_time: hEndIso,
                  memo: "【ヘッドスパ 追加・実費施術セット ¥2000】施術後に続けて",
                  is_first_visit: false,
                  status: "pending",
                  clinic_id: DEFAULT_CLINIC_ID,
                  course_id: hs.id,
                  course_name: hs.name,
                  ...(hStaffId ? { staff_id: hStaffId, staff_name: "ヘッドスパ" } : {}),
                }]);
                if (!hErr) { headspaAdded = true; headspaTime = hHHMM; }
                else { console.error("headspa insert error", hErr); headspaError = "ヘッドスパが同じ時間にすでにご予約の可能性があります。お手数ですがLINEでお問い合わせ、または当日 院にお問い合わせください。"; }
              } else {
                headspaError = "ヘッドスパが同じ時間にすでにご予約の可能性があります。お手数ですがLINEでお問い合わせ、または当日 院にお問い合わせください。";
              }
            }
          }
        } catch (e) {
          console.error("headspa add failed", e);
          headspaError = "ヘッドスパの追加でエラーが発生しました";
        }
      }

      // ── 汎用「追加メニュー」（is_bookable_addon。からだの鍼など）を施術の直後に順次予約 ──
      // 本予約の終了時刻から続けて、選ばれた追加メニューを連続で配置する（ボール水素を汎用化した考え方）。
      const addonResults: { name: string; added: boolean; time: string | null; error: string | null }[] = [];
      const addonCourseIds = String(formData.get("addonCourseIds") ?? "")
        .split(",").map((s) => s.trim()).filter(Boolean);
      if (addonCourseIds.length > 0 && !isCapacityFull) {
        let cursorIso = endDateTimeStr; // 本予約の終了直後から積み上げる
        for (const addonId of addonCourseIds) {
          if (addonId === courseId) continue; // 本メニューと同じものは追加しない
          try {
            const { data: addon } = await adminDb
              .from("reservation_courses")
              .select("id, name, duration_minutes, required_staff_id, is_active, is_bookable_addon")
              .eq("id", addonId)
              .eq("clinic_id", DEFAULT_CLINIC_ID)
              .maybeSingle();
            // 自院に実在し・有効で・追加メニュー指定のものだけ受け付ける（不正IDは無視）
            if (!addon || addon.is_active === false || !addon.is_bookable_addon) continue;
            const aDur = Number(addon.duration_minutes ?? 30) || 30;
            const aStartIso = cursorIso;
            const aStart = new Date(aStartIso);
            const aEndIso = new Date(aStart.getTime() + aDur * 60000).toISOString();
            const aStaffId = (addon.required_staff_id as string | null) ?? null;
            // 担当(レーン)の表示名は担当者名にする（コース名だと森藤先生の枠に「鍼灸 1部位」と出てしまう）
            let aStaffName: string | null = null;
            if (aStaffId) {
              const { data: aStaffRow } = await adminDb
                .from("reservation_staff").select("name")
                .eq("id", aStaffId).eq("clinic_id", DEFAULT_CLINIC_ID).maybeSingle();
              aStaffName = (aStaffRow?.name as string | null) ?? null;
            }
            const aHHMM = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false }).format(aStart);
            // 枠の目盛りではなく [開始, 開始+所要時間) が営業時間に収まるかで判定
            // （本メニューの所要時間が枠サイズの倍数でないと目盛りからズレて誤って弾かれるため）
            const inHours = isAddonSpanWithinBusinessHours(new Date(`${rawDate}T00:00:00`), aHHMM, aDur, clinicSchedule);
            // 空き判定: 専用レーン(required_staff)があればそのレーン、無ければその日の定員で
            let free = true;
            if (aStaffId) {
              const { data: conf } = await adminDb
                .from("appointments").select("id")
                .eq("clinic_id", DEFAULT_CLINIC_ID).eq("staff_id", aStaffId)
                .neq("status", "cancelled").lt("start_time", aEndIso).gt("end_time", aStartIso).limit(1);
              free = !(conf && conf.length > 0);
            } else {
              const { data: overlap } = await adminDb
                .from("appointments").select("id")
                .eq("clinic_id", DEFAULT_CLINIC_ID).neq("status", "cancelled")
                .lt("start_time", aEndIso).gt("end_time", aStartIso);
              free = (overlap?.length ?? 0) < dayCapacity;
            }
            // 専任担当（required_staff_id）のいる追加メニューは、その先生の
            // 休み・受付時間・休憩に入らないことを必ず確認してから置く
            const aStaffOk = await canStaffTakeAddonSpan(adminDb, aStaffId, rawDate, aHHMM, aDur);
            if (inHours && free && aStaffOk) {
              const { error: aErr } = await adminDb.from("appointments").insert([{
                customer_id: customerId,
                start_time: aStartIso,
                end_time: aEndIso,
                memo: `【${addon.name} 追加】施術後に続けて`,
                is_first_visit: false,
                status: "pending",
                clinic_id: DEFAULT_CLINIC_ID,
                course_id: addon.id,
                course_name: addon.name,
                ...(aStaffId ? { staff_id: aStaffId, staff_name: aStaffName ?? addon.name } : {}),
              }]);
              if (!aErr) {
                addonResults.push({ name: addon.name as string, added: true, time: aHHMM, error: null });
                cursorIso = aEndIso; // 次の追加メニューはこの終了時刻から続ける
              } else {
                console.error("addon insert error", aErr);
                addonResults.push({ name: addon.name as string, added: false, time: null, error: "同じ時間にすでにご予約の可能性があります" });
              }
            } else {
              addonResults.push({ name: addon.name as string, added: false, time: null, error: "ご希望の時間に空きがありませんでした" });
            }
          } catch (e) {
            console.error("addon add failed", e);
          }
        }
      }

        await notifyOwner(name, phone, rawDate, time, visitType, symptoms, reservationNumber, isCapacityFull, courseName, staffName);
        // 水素を追加した場合はオーナーにも知らせる
        if (hydrogenAdded && hydrogenTime) {
          await pushLineToOwners(
            PUBLIC_CLINIC_ID,
            `💧【水素 追加】${name}様 ${rawDate} ${hydrogenTime}〜（施術の直後）`,
          );
        }
        // ヘッドスパを追加した場合もオーナーに知らせる
        if (headspaAdded && headspaTime) {
          await pushLineToOwners(
            PUBLIC_CLINIC_ID,
            `💆【ヘッドスパ 追加・¥2000セット】${name}様 ${rawDate} ${headspaTime}〜（実費施術の直後）`,
          );
        }
        // 汎用「追加メニュー」を追加した分もオーナーに知らせる
        for (const ar of addonResults) {
          if (ar.added) {
            await pushLineToOwners(
              PUBLIC_CLINIC_ID,
              `➕【${ar.name} 追加】${name}様 ${rawDate} ${ar.time ?? ""}〜（施術の直後）`,
            );
          }
        }
        // 追加メニューが取れなかったときも必ず院に知らせる。
        // 患者側の画面には出るが院側は気づけず、「頼んだのに入っていない」という
        // 行き違いになるため（2026-08-22 からだ）。
        const addonFailed = [
          ...(hydrogenError ? ["水素"] : []),
          ...(headspaError ? ["ヘッドスパ"] : []),
          ...addonResults.filter((ar) => !ar.added).map((ar) => ar.name),
        ];
        if (addonFailed.length > 0) {
          await pushLineToOwners(
            PUBLIC_CLINIC_ID,
            `⚠️【追加メニューが取れませんでした】${name}様 ${rawDate} ${time}〜\n` +
              `ご希望: ${addonFailed.join("・")}\n` +
              `担当の受付時間・休憩・空き状況の都合で、施術の直後に入れられませんでした。\n` +
              `本予約は取れています。追加分は院からご連絡をお願いします。`,
          );
        }
        // 別日の既存予約がある状態で、ご本人が「院に確認済み」として追加予約した場合はオーナーに注意喚起
        if (hasOtherDayDuplicate && confirmedExisting) {
          await pushLineToOwners(
            PUBLIC_CLINIC_ID,
            `⚠️【複数予約の確認】${name}様は既存のご予約（${otherDayInfo}）がある状態で、ご本人が「院に確認済み」として追加予約を取られました。\n新規: ${rawDate} ${time}\n予約番号: ${reservationNumber}`,
          );
        }
  return { success: true, isWaiting: isCapacityFull, reservationNumber, lineLinked, phoneLast4, hydrogenAdded, hydrogenTime, hydrogenError, headspaAdded, headspaTime, headspaError, addonResults };
    } else {
      // SupabaseのURLが設定されていない場合の動作保証（デモ用）
      console.log("Supabase URL not configured. Simulating successful reservation.");
      console.log("Data:", { rawDate, time, name, phone, visitType, symptoms });
      await new Promise(resolve => setTimeout(resolve, 1000));
      const demoReservationNumber = Math.random().toString(36).substring(2, 8).toUpperCase();
      return { success: true, isWaiting: false, reservationNumber: demoReservationNumber };
    }
  } catch (err) {
    console.error(err);
    return { success: false, error: "エラーが発生しました。お手数ですが、お電話またはLINEにてご予約ください。" };
  }
}

// ── メニュー自動選択（新規の方・操作が分からない方のための補助） ──
// 患者情報（生年月日 or 年齢区分）から
//   高校生以下 → 「保険施術…」 / それより上・大人 → 「部分施術…」
// を自動選択する。患者を特定できない・年齢が分からない・該当コースが一意でない
// 場合は null を返し、フロントは通常どおり「メニュー選択必須」のままにする。
function judgeAgeBasis(birthDate: string | null, ageGroup: string | null): "minor" | "adult" | null {
  if (birthDate && /^\d{4}-\d{2}-\d{2}/.test(birthDate)) {
    const [by, bm, bd] = birthDate.slice(0, 10).split("-").map(Number);
    // 学年基準（4/1 区切り）: 今年度の 4/1 時点で 17 歳以下なら高校生以下（高3 は 4/1 時点で 17 歳）
    const nowJst = new Date(Date.now() + 9 * 3600000);
    const y = nowJst.getUTCFullYear();
    const m = nowJst.getUTCMonth() + 1;
    const fiscalYear = m >= 4 ? y : y - 1;
    let ageOnApril1 = fiscalYear - by;
    if (bm > 4 || (bm === 4 && bd > 1)) ageOnApril1 -= 1;
    return ageOnApril1 <= 17 ? "minor" : "adult";
  }
  if (ageGroup) {
    return /(19歳以下|18歳以下|高校|中学|小学|未就学|10代)/.test(ageGroup) ? "minor" : "adult";
  }
  return null;
}

// メニュー選択ゲート用：年齢別おすすめメニュー（高校生以下=保険施術 / 大人=部分施術）。
// 該当コースが一意に決まる院だけ値を返す（無い院はフロントでボタン非表示にする）。
export async function getRecommendedCourses(): Promise<{
  minor: { courseId: string; courseName: string } | null;
  adult: { courseId: string; courseName: string } | null;
}> {
  noStore();
  const empty = { minor: null, adult: null };
  try {
    const adminDb = getAdminSupabase();
    if (!adminDb) return empty;
    const find = async (prefix: string) => {
      const { data } = await adminDb
        .from("reservation_courses")
        .select("id, name")
        .eq("clinic_id", DEFAULT_CLINIC_ID)
        .eq("is_active", true)
        .ilike("name", `${prefix}%`);
      if (!data || data.length !== 1) return null;
      return { courseId: data[0].id as string, courseName: data[0].name as string };
    };
    return { minor: await find("保険施術"), adult: await find("部分施術") };
  } catch (e) {
    console.error("getRecommendedCourses failed", e);
    return empty;
  }
}

export async function getAutoCourseSelection(input: {
  customerId?: string | null;
  name?: string | null;
  phone?: string | null;
}): Promise<{ courseId: string; courseName: string; durationMinutes: number; basis: "minor" | "adult" } | null> {
  noStore();
  try {
    const adminDb = getAdminSupabase();
    if (!adminDb) return null;

    let customer: { name?: string; birth_date: string | null; age_group: string | null } | null = null;

    // ① LINE 家族選択経由: cookie の line_user_id と customer の紐付けを検証してから使う
    if (input.customerId) {
      const lineUid = await getLineUidFromCookie();
      if (lineUid) {
        const { data: link } = await adminDb
          .from("customer_line_links")
          .select("customer_id")
          .eq("line_user_id", lineUid)
          .eq("customer_id", input.customerId)
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .maybeSingle();
        if (link) {
          const { data } = await adminDb
            .from("customers")
            .select("birth_date, age_group")
            .eq("id", input.customerId)
            .eq("clinic_id", DEFAULT_CLINIC_ID)
            .maybeSingle();
          customer = data ?? null;
        }
      }
    }

    // ② 電話番号（前回入力 or アンケート登録直後）で特定。名前も来ていれば突き合わせる
    if (!customer && input.phone) {
      const phone = normalizePhone(input.phone);
      if (phone) {
        const { data } = await adminDb
          .from("customers")
          .select("name, birth_date, age_group")
          .eq("clinic_id", DEFAULT_CLINIC_ID)
          .eq("phone", phone)
          .maybeSingle();
        if (
          data &&
          (!input.name || normalizeNameForMatch(data.name as string) === normalizeNameForMatch(input.name))
        ) {
          customer = data;
        }
      }
    }

    // ③ 名前のみ: 正規化一致がちょうど1人のときだけ採用（同姓同名は自動選択しない）
    if (!customer && input.name) {
      const target = normalizeNameForMatch(input.name);
      const { data: list } = await adminDb
        .from("customers")
        .select("name, birth_date, age_group")
        .eq("clinic_id", DEFAULT_CLINIC_ID)
        .eq("name", input.name);
      const hits = (list ?? []).filter((c) => normalizeNameForMatch(c.name as string) === target);
      if (hits.length === 1) customer = hits[0];
    }

    if (!customer) return null;

    const basis = judgeAgeBasis(customer.birth_date ?? null, customer.age_group ?? null);
    if (!basis) return null;

    const prefix = basis === "minor" ? "保険施術" : "部分施術";
    const { data: courses } = await adminDb
      .from("reservation_courses")
      .select("id, name, duration_minutes")
      .eq("clinic_id", DEFAULT_CLINIC_ID)
      .eq("is_active", true)
      .ilike("name", `${prefix}%`);
    // 候補が一意のときだけ自動選択（「保険施術（初診）/（再診）」のように複数ある院では患者に選んでもらう）
    if (!courses || courses.length !== 1) return null;

    return {
      courseId: courses[0].id as string,
      courseName: courses[0].name as string,
      durationMinutes: Number(courses[0].duration_minutes ?? 30) || 30,
      basis,
    };
  } catch (e) {
    console.error("getAutoCourseSelection failed", e);
    return null;
  }
}

