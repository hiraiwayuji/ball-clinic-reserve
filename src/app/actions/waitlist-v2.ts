"use server";

/**
 * 新キャンセル待ち（waitlist v2）のサーバー処理。
 *
 * - 患者向け（/waitlist, /waitlist/<token>）はログイン不要。
 *   waitlist_entries は RLS が authenticated 限定なので service_role で扱い、
 *   必ず clinic_id（このデプロイの院）で絞る。院をまたぐ取得・比較はしない。
 * - 機能フラグ waitlist_v2 がOFFの院では受付しない（既定OFF）。
 * - 管理向けは checkAdminAuth を通し、自院の行だけを扱う。
 * - 既存のキャンセル待ち（appointments.status='waiting'）には触らない。
 */

import { randomBytes } from "node:crypto";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { PUBLIC_CLINIC_ID } from "@/lib/default-clinic-id";
import { isFeatureEnabled } from "@/lib/feature-flags";
import { normalizePhone } from "@/lib/phone";
import { publicBaseUrl } from "@/lib/public-url";
import {
  isHardToGet,
  isReplyExpired,
  isValidTimeWindow,
  normalizeHardThreshold,
  positionForNewEntry,
  queuePosition,
  replyDeadline,
  WAITLIST_ACTIVE_STATUSES,
} from "@/lib/waitlist-v2";
import { checkAdminAuth } from "./auth";

export type WaitlistDateOption = {
  date: string; // YYYY-MM-DD（JST）
  label: string; // 例: 12月14日（月）
  waitingCount: number;
};

export type WaitlistStaffOption = { id: string; name: string };

export type WaitlistPublicInfo = {
  enabled: boolean;
  clinicName: string;
  hardThreshold: number;
  dates: WaitlistDateOption[];
  staff: WaitlistStaffOption[];
};

export type WaitlistEntryView = {
  desiredDate: string;
  dateLabel: string;
  timeFrom: string | null;
  timeTo: string | null;
  staffName: string | null; // null = どちらでもよい
  status: string;
  position: number | null;
  hard: boolean;
  replyDeadline: string | null;
};

export type WaitlistAdminEntry = {
  id: string;
  desiredDate: string;
  dateLabel: string;
  timeFrom: string | null;
  timeTo: string | null;
  staffName: string | null;
  name: string;
  phone: string;
  status: string;
  position: number | null;
  notifiedAt: string | null;
  replyDeadline: string | null;
  hasLine: boolean;
  createdAt: string;
};

function serviceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createServiceClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

type ClinicWaitlistSettings = {
  clinicName: string;
  enabled: boolean;
  hardThreshold: number;
  closedWeekdays: number[];
  horizonDays: number;
};

async function loadClinicSettings(
  sb: NonNullable<ReturnType<typeof serviceClient>>,
  clinicId: string,
): Promise<ClinicWaitlistSettings | null> {
  const { data, error } = await sb
    .from("clinic_settings")
    .select("clinic_name, feature_flags, waitlist_hard_threshold, closed_weekdays, booking_horizon_days")
    .eq("id", clinicId)
    .maybeSingle();
  if (error || !data) {
    // マイグレーション未適用（列が無い）場合もここに来る。受付しない側に倒す。
    if (error) console.error("[waitlist-v2] clinic_settings fetch failed:", error.message);
    return null;
  }
  const closed = String(data.closed_weekdays ?? "")
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  const horizon = Number(data.booking_horizon_days);
  return {
    clinicName: data.clinic_name ?? "",
    enabled: isFeatureEnabled(data.feature_flags, "waitlist_v2"),
    hardThreshold: normalizeHardThreshold(data.waitlist_hard_threshold),
    closedWeekdays: closed,
    horizonDays: Number.isFinite(horizon) && horizon > 0 ? Math.min(90, Math.trunc(horizon)) : 30,
  };
}

/** JSTの今日（YYYY-MM-DD）。 */
function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
}

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function weekdayOf(ymd: string): number {
  return new Date(`${ymd}T00:00:00Z`).getUTCDay();
}

function dateLabel(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  const wd = ["日", "月", "火", "水", "木", "金", "土"][d.getUTCDay()];
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${wd}）`;
}

/** 期限切れの通知中エントリを expired に倒す（権利を次の方へ移す下準備）。 */
async function expireStaleNotified(
  sb: NonNullable<ReturnType<typeof serviceClient>>,
  clinicId: string,
): Promise<void> {
  const now = new Date();
  const { data } = await sb
    .from("waitlist_entries")
    .select("id, status, reply_deadline")
    .eq("clinic_id", clinicId)
    .eq("status", "notified")
    .lt("reply_deadline", now.toISOString());
  for (const row of data ?? []) {
    if (!isReplyExpired({ status: row.status, replyDeadline: row.reply_deadline }, now)) continue;
    await sb
      .from("waitlist_entries")
      .update({ status: "expired" })
      .eq("id", row.id)
      .eq("clinic_id", clinicId)
      .eq("status", "notified");
  }
}

async function activeEntriesForDates(
  sb: NonNullable<ReturnType<typeof serviceClient>>,
  clinicId: string,
  fromDate: string,
  toDate: string,
) {
  const { data, error } = await sb
    .from("waitlist_entries")
    .select("id, desired_date, time_from, time_to, staff_id, status, created_at")
    .eq("clinic_id", clinicId)
    .gte("desired_date", fromDate)
    .lte("desired_date", toDate)
    .in("status", WAITLIST_ACTIVE_STATUSES)
    .order("created_at", { ascending: true });
  if (error) {
    console.error("[waitlist-v2] entries fetch failed:", error.message);
    return [];
  }
  return data ?? [];
}

/** 患者向け申し込み画面の初期情報（受付可否・日付ごとの待ち人数・担当候補）。 */
export async function getWaitlistPublicInfo(): Promise<WaitlistPublicInfo> {
  const empty: WaitlistPublicInfo = {
    enabled: false,
    clinicName: "",
    hardThreshold: normalizeHardThreshold(undefined),
    dates: [],
    staff: [],
  };
  const sb = serviceClient();
  if (!sb) return empty;
  const settings = await loadClinicSettings(sb, PUBLIC_CLINIC_ID);
  if (!settings) return empty;
  if (!settings.enabled) return { ...empty, clinicName: settings.clinicName, hardThreshold: settings.hardThreshold };

  await expireStaleNotified(sb, PUBLIC_CLINIC_ID);

  const today = todayJst();
  const lastDate = addDays(today, Math.min(settings.horizonDays, 14));
  const entries = await activeEntriesForDates(sb, PUBLIC_CLINIC_ID, today, lastDate);
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.desired_date, (counts.get(e.desired_date) ?? 0) + 1);

  const dates: WaitlistDateOption[] = [];
  for (let i = 0; i <= 14 && dates.length < 8; i++) {
    const date = addDays(today, i);
    if (date > lastDate) break;
    if (settings.closedWeekdays.includes(weekdayOf(date))) continue;
    dates.push({ date, label: dateLabel(date), waitingCount: counts.get(date) ?? 0 });
  }

  const { data: staffRows } = await sb
    .from("reservation_staff")
    .select("id, name")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("is_active", true)
    .or("available_for_online_booking.is.null,available_for_online_booking.eq.true")
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });

  return {
    enabled: true,
    clinicName: settings.clinicName,
    hardThreshold: settings.hardThreshold,
    dates,
    staff: (staffRows ?? []).map((s) => ({ id: s.id, name: s.name })),
  };
}

export async function submitWaitlistEntry(input: {
  desiredDate: string;
  timeFrom: string | null;
  timeTo: string | null;
  staffId: string | null;
  name: string;
  phone: string;
}): Promise<
  | { success: true; token: string; position: number; hard: boolean; alreadyRegistered: boolean }
  | { success: false; error: string }
> {
  const sb = serviceClient();
  if (!sb) return { success: false, error: "ただいま受付できません。お電話でご相談ください。" };
  const settings = await loadClinicSettings(sb, PUBLIC_CLINIC_ID);
  if (!settings?.enabled) {
    return { success: false, error: "この院ではキャンセル待ちの受付をしていません。" };
  }

  const name = input.name.trim().slice(0, 100);
  const phoneDigits = normalizePhone(input.phone);
  if (!name) return { success: false, error: "お名前を入力してください。" };
  if (phoneDigits.length < 10 || phoneDigits.length > 11) {
    return { success: false, error: "電話番号を正しく入力してください。" };
  }
  const today = todayJst();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.desiredDate) || input.desiredDate < today || input.desiredDate > addDays(today, settings.horizonDays)) {
    return { success: false, error: "希望日を選び直してください。" };
  }
  if (settings.closedWeekdays.includes(weekdayOf(input.desiredDate))) {
    return { success: false, error: "その日は休診日です。別の日を選んでください。" };
  }
  const timeFrom = input.timeFrom || null;
  const timeTo = input.timeTo || null;
  if (!isValidTimeWindow({ timeFrom, timeTo })) {
    return { success: false, error: "時間の幅を選び直してください（開始より後の終了時刻にしてください）。" };
  }

  let staffId: string | null = null;
  if (input.staffId) {
    const { data: staff } = await sb
      .from("reservation_staff")
      .select("id")
      .eq("id", input.staffId)
      .eq("clinic_id", PUBLIC_CLINIC_ID)
      .eq("is_active", true)
      .maybeSingle();
    if (!staff) return { success: false, error: "担当を選び直してください。" };
    staffId = staff.id;
  }

  await expireStaleNotified(sb, PUBLIC_CLINIC_ID);

  // 同じ電話番号・同じ日の申し込みが生きていたら、二重登録せず既存を返す
  const { data: existingRows } = await sb
    .from("waitlist_entries")
    .select("id, token, phone")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("desired_date", input.desiredDate)
    .in("status", WAITLIST_ACTIVE_STATUSES);
  const existing = (existingRows ?? []).find((r) => normalizePhone(r.phone) === phoneDigits);
  const entries = await activeEntriesForDates(sb, PUBLIC_CLINIC_ID, input.desiredDate, input.desiredDate);
  if (existing) {
    const position = queuePosition(
      entries.map((e) => ({
        id: e.id, desiredDate: e.desired_date, timeFrom: e.time_from, timeTo: e.time_to,
        staffId: e.staff_id, status: e.status, createdAt: e.created_at,
      })),
      existing.id,
    ) ?? positionForNewEntry(entries.length);
    return {
      success: true,
      token: existing.token,
      position,
      hard: isHardToGet(entries.length - 1, settings.hardThreshold),
      alreadyRegistered: true,
    };
  }

  // 既存患者と電話番号が一致したら紐付ける（LINE通知の宛先解決用。新規の方は作らない）
  let customerId: string | null = null;
  const { data: customerRows } = await sb
    .from("customers")
    .select("id, phone")
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .in("phone", [input.phone.trim(), phoneDigits])
    .limit(5);
  const matched = (customerRows ?? []).find((c) => normalizePhone(c.phone) === phoneDigits);
  if (matched) customerId = matched.id;

  const token = randomBytes(24).toString("base64url");
  const { data: inserted, error } = await sb
    .from("waitlist_entries")
    .insert({
      clinic_id: PUBLIC_CLINIC_ID,
      desired_date: input.desiredDate,
      time_from: timeFrom,
      time_to: timeTo,
      staff_id: staffId,
      customer_id: customerId,
      name,
      phone: input.phone.trim(),
      status: "waiting",
      token,
    })
    .select("id")
    .single();
  if (error || !inserted) {
    console.error("[waitlist-v2] insert failed:", error?.message);
    return { success: false, error: "申し込みに失敗しました。もう一度お試しください。" };
  }

  return {
    success: true,
    token,
    position: positionForNewEntry(entries.length),
    hard: isHardToGet(entries.length, settings.hardThreshold),
    alreadyRegistered: false,
  };
}

function badToken(token: string): boolean {
  return !token || token.length < 32 || token.length > 128 || !/^[A-Za-z0-9_-]+$/.test(token);
}

async function loadEntryByToken(token: string) {
  const sb = serviceClient();
  if (!sb || badToken(token)) return null;
  const settings = await loadClinicSettings(sb, PUBLIC_CLINIC_ID);
  await expireStaleNotified(sb, PUBLIC_CLINIC_ID);
  const { data } = await sb
    .from("waitlist_entries")
    .select("id, desired_date, time_from, time_to, staff_id, status, reply_deadline, created_at")
    .eq("token", token)
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .maybeSingle();
  if (!data) return null;

  let staffName: string | null = null;
  if (data.staff_id) {
    const { data: staff } = await sb
      .from("reservation_staff")
      .select("name")
      .eq("id", data.staff_id)
      .eq("clinic_id", PUBLIC_CLINIC_ID)
      .maybeSingle();
    staffName = staff?.name ?? null;
  }

  const entries = await activeEntriesForDates(sb, PUBLIC_CLINIC_ID, data.desired_date, data.desired_date);
  const position = queuePosition(
    entries.map((e) => ({
      id: e.id, desiredDate: e.desired_date, timeFrom: e.time_from, timeTo: e.time_to,
      staffId: e.staff_id, status: e.status, createdAt: e.created_at,
    })),
    data.id,
  );

  const view: WaitlistEntryView = {
    desiredDate: data.desired_date,
    dateLabel: dateLabel(data.desired_date),
    timeFrom: data.time_from ? String(data.time_from).slice(0, 5) : null,
    timeTo: data.time_to ? String(data.time_to).slice(0, 5) : null,
    staffName,
    status: data.status,
    position,
    hard: position != null && isHardToGet(position - 1, settings?.hardThreshold),
    replyDeadline: data.reply_deadline,
  };
  return view;
}

/** トークンリンクの確認画面用。見つからなければ null。 */
export async function getWaitlistEntryByToken(token: string): Promise<WaitlistEntryView | null> {
  return loadEntryByToken(token);
}

/** キャンセル待ちの取り消し（トークンリンクから簡単に）。 */
export async function cancelWaitlistEntryByToken(
  token: string,
): Promise<{ success: boolean; error?: string }> {
  const sb = serviceClient();
  if (!sb || badToken(token)) return { success: false, error: "リンクが正しくありません。" };
  const { data, error } = await sb
    .from("waitlist_entries")
    .update({ status: "cancelled" })
    .eq("token", token)
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .in("status", WAITLIST_ACTIVE_STATUSES)
    .select("id");
  if (error) return { success: false, error: "取り消しに失敗しました。" };
  if (!data || data.length === 0) return { success: false, error: "すでに取り消し済みか、期限が切れています。" };
  return { success: true };
}

/** 空き連絡への返信（予約する／見送る）。10分を過ぎていたら期限切れにする。 */
export async function respondWaitlistEntryByToken(
  token: string,
  accept: boolean,
): Promise<{ success: boolean; status?: string; error?: string }> {
  const sb = serviceClient();
  if (!sb || badToken(token)) return { success: false, error: "リンクが正しくありません。" };
  await expireStaleNotified(sb, PUBLIC_CLINIC_ID);
  const nextStatus = accept ? "confirmed" : "cancelled";
  const { data, error } = await sb
    .from("waitlist_entries")
    .update({ status: nextStatus })
    .eq("token", token)
    .eq("clinic_id", PUBLIC_CLINIC_ID)
    .eq("status", "notified")
    .select("id");
  if (error) return { success: false, error: "送信に失敗しました。" };
  if (!data || data.length === 0) {
    return { success: false, error: "返信期限（10分）を過ぎているか、すでに回答済みです。" };
  }
  return { success: true, status: nextStatus };
}

// ── 管理画面 ────────────────────────────────────────────────

export async function listWaitlistV2Admin(): Promise<{
  enabled: boolean;
  entries: WaitlistAdminEntry[];
}> {
  const { clinicId } = await checkAdminAuth();
  const sb = serviceClient();
  if (!sb) return { enabled: false, entries: [] };
  const settings = await loadClinicSettings(sb, clinicId);
  await expireStaleNotified(sb, clinicId);

  const today = todayJst();
  const { data, error } = await sb
    .from("waitlist_entries")
    .select("id, desired_date, time_from, time_to, staff_id, customer_id, name, phone, status, notified_at, reply_deadline, created_at")
    .eq("clinic_id", clinicId)
    .gte("desired_date", today)
    .in("status", ["waiting", "notified", "confirmed"])
    .order("desired_date", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) {
    console.error("[waitlist-v2] admin list failed:", error.message);
    return { enabled: settings?.enabled ?? false, entries: [] };
  }
  const rows = data ?? [];

  const staffIds = Array.from(new Set(rows.map((r) => r.staff_id).filter(Boolean))) as string[];
  const staffNames = new Map<string, string>();
  if (staffIds.length > 0) {
    const { data: staffRows } = await sb
      .from("reservation_staff")
      .select("id, name")
      .eq("clinic_id", clinicId)
      .in("id", staffIds);
    for (const s of staffRows ?? []) staffNames.set(s.id, s.name);
  }

  const customerIds = Array.from(new Set(rows.map((r) => r.customer_id).filter(Boolean))) as string[];
  let lineTargets = new Map<string, string[]>();
  if (customerIds.length > 0) {
    const { getPushTargetsForCustomers } = await import("@/lib/line-links");
    lineTargets = await getPushTargetsForCustomers(customerIds, clinicId, sb);
  }

  const like = rows.map((r) => ({
    id: r.id, desiredDate: r.desired_date, timeFrom: r.time_from, timeTo: r.time_to,
    staffId: r.staff_id, status: r.status, createdAt: r.created_at,
  }));

  return {
    enabled: settings?.enabled ?? false,
    entries: rows.map((r) => ({
      id: r.id,
      desiredDate: r.desired_date,
      dateLabel: dateLabel(r.desired_date),
      timeFrom: r.time_from ? String(r.time_from).slice(0, 5) : null,
      timeTo: r.time_to ? String(r.time_to).slice(0, 5) : null,
      staffName: r.staff_id ? staffNames.get(r.staff_id) ?? null : null,
      name: r.name,
      phone: r.phone,
      status: r.status,
      position: queuePosition(like, r.id),
      notifiedAt: r.notified_at,
      replyDeadline: r.reply_deadline,
      hasLine: r.customer_id ? (lineTargets.get(r.customer_id)?.length ?? 0) > 0 : false,
      createdAt: r.created_at,
    })),
  };
}

/**
 * スタッフが「空きを知らせる」を押したとき。
 * 状態を notified にして返信期限を10分後に設定し、LINE連携済みなら送信する。
 * LINEが使えない場合は電話番号表示に留める（新しい送信経路は作らない）。
 */
export async function notifyWaitlistEntryAdmin(
  entryId: string,
): Promise<{ success: boolean; lineSent: boolean; error?: string }> {
  const { clinicId } = await checkAdminAuth();
  const sb = serviceClient();
  if (!sb) return { success: false, lineSent: false, error: "サーバー設定エラー" };
  await expireStaleNotified(sb, clinicId);

  const { data: entry } = await sb
    .from("waitlist_entries")
    .select("id, desired_date, time_from, time_to, customer_id, name, token, status")
    .eq("id", entryId)
    .eq("clinic_id", clinicId)
    .maybeSingle();
  if (!entry) return { success: false, lineSent: false, error: "キャンセル待ちが見つかりません。" };
  if (entry.status !== "waiting") {
    return { success: false, lineSent: false, error: "この方はすでに通知済みか、終了しています。" };
  }

  const now = new Date();
  const deadline = replyDeadline(now);
  const { data: updated, error } = await sb
    .from("waitlist_entries")
    .update({ status: "notified", notified_at: now.toISOString(), reply_deadline: deadline.toISOString() })
    .eq("id", entryId)
    .eq("clinic_id", clinicId)
    .eq("status", "waiting")
    .select("id");
  if (error || !updated || updated.length === 0) {
    return { success: false, lineSent: false, error: "通知の記録に失敗しました。" };
  }

  let lineSent = false;
  if (entry.customer_id) {
    try {
      const { getPushTargetsForCustomer } = await import("@/lib/line-links");
      const { pushLineText } = await import("@/lib/admin-notify");
      const targets = await getPushTargetsForCustomer(entry.customer_id, clinicId, sb);
      const url = `${publicBaseUrl()}/waitlist/${entry.token}`;
      const text =
        `キャンセル待ちの空きが出ました。\n` +
        `${dateLabel(entry.desired_date)}、ご希望の時間帯でご案内できます。\n` +
        `10分以内に下のリンクから「予約する」か「見送る」を選んでください。\n` +
        `10分を過ぎると、権利は次の方へ移ります。\n${url}`;
      for (const target of targets) {
        const res = await pushLineText(target, text, clinicId);
        if (res.ok) lineSent = true;
      }
    } catch (e) {
      console.error("[waitlist-v2] LINE送信に失敗（電話連絡に切り替え）:", e);
    }
  }

  return { success: true, lineSent };
}

/** 管理画面からの取り消し。 */
export async function cancelWaitlistEntryAdmin(
  entryId: string,
): Promise<{ success: boolean; error?: string }> {
  const { clinicId } = await checkAdminAuth();
  const sb = serviceClient();
  if (!sb) return { success: false, error: "サーバー設定エラー" };
  const { data, error } = await sb
    .from("waitlist_entries")
    .update({ status: "cancelled" })
    .eq("id", entryId)
    .eq("clinic_id", clinicId)
    .in("status", WAITLIST_ACTIVE_STATUSES)
    .select("id");
  if (error) return { success: false, error: "取り消しに失敗しました。" };
  if (!data || data.length === 0) return { success: false, error: "すでに終了しています。" };
  return { success: true };
}
