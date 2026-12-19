// 予約画面・管理画面で表示する時刻スロットの定義。
// 院ごとの slot_duration_minutes (clinic_settings) で 10 / 15 / 20 / 30 分を切替可能。
// 営業時間も clinic_settings.business_open_*/close_*/closed_weekdays で院ごとに変更可能。
// DEFAULT_SCHEDULE は未設定時のフォールバック（既存ボール接骨院互換）。

export const DEFAULT_SCHEDULE = {
  weekday: { start: "12:00", end: "22:30" },
  saturday: { start: "10:00", end: "17:30" },
  // admin: 管理画面グリッドの表示範囲。営業時間外の準備時間も含めて広めに。
  // 実際の営業時間（白セル）は schedule の business_open/close 連動。
  admin:   { start: "09:00", end: "23:00" },
} as const;

/** 後方互換 alias（旧コード参照） */
export const SCHEDULE = DEFAULT_SCHEDULE;

export type Schedule = {
  weekday:  { start: string; end: string; breakStart?: string | null; breakEnd?: string | null };
  saturday: { start: string; end: string; breakStart?: string | null; breakEnd?: string | null };
  closedDays: number[]; // JS getDay(): 0=日, 3=水, ...
  // 患者Web予約で今日から何日先まで選べるか（運用モード設定 clinic_settings.booking_horizon_days）。
  // デフォルト 30（従来挙動）。例: マッスル整体 = 90（3ヶ月先まで）。
  bookingHorizonDays: number;
};

/** 予約可能期間（日数）のデフォルトと正規化。1〜365 にクランプ。 */
export const DEFAULT_BOOKING_HORIZON_DAYS = 30;
export function normalizeBookingHorizonDays(v: number | null | undefined): number {
  const n = typeof v === "number" ? Math.floor(v) : DEFAULT_BOOKING_HORIZON_DAYS;
  if (!Number.isFinite(n) || n < 1) return DEFAULT_BOOKING_HORIZON_DAYS;
  return Math.min(n, 365);
}

/** "HH:MM:SS" / "HH:MM" / null → "HH:MM" / null に正規化 */
function normalizeHHMM(v: string | null | undefined): string | null {
  if (!v) return null;
  return v.length >= 5 ? v.slice(0, 5) : v;
}

/** clinic_settings からの値を Schedule に正規化。NULL は DEFAULT で補う。 */
export function buildSchedule(settings: {
  business_open_weekday?: string | null;
  business_close_weekday?: string | null;
  business_open_saturday?: string | null;
  business_close_saturday?: string | null;
  business_break_start_weekday?: string | null;
  business_break_end_weekday?: string | null;
  business_break_start_saturday?: string | null;
  business_break_end_saturday?: string | null;
  closed_weekdays?: string | null;
  booking_horizon_days?: number | null;
} | null | undefined): Schedule {
  const s = settings ?? {};
  const closedRaw = s.closed_weekdays ?? "0,3";
  const closedDays = closedRaw
    .split(",")
    .map((v) => parseInt(v.trim(), 10))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  return {
    weekday: {
      start: s.business_open_weekday  || DEFAULT_SCHEDULE.weekday.start,
      end:   s.business_close_weekday || DEFAULT_SCHEDULE.weekday.end,
      breakStart: normalizeHHMM(s.business_break_start_weekday),
      breakEnd:   normalizeHHMM(s.business_break_end_weekday),
    },
    saturday: {
      start: s.business_open_saturday  || DEFAULT_SCHEDULE.saturday.start,
      end:   s.business_close_saturday || DEFAULT_SCHEDULE.saturday.end,
      breakStart: normalizeHHMM(s.business_break_start_saturday),
      breakEnd:   normalizeHHMM(s.business_break_end_saturday),
    },
    closedDays: closedDays.length > 0 ? closedDays : [0, 3],
    bookingHorizonDays: normalizeBookingHorizonDays(s.booking_horizon_days),
  };
}

const DAY_JP = ["日", "月", "火", "水", "木", "金", "土"];

/** 営業時間レンジを "10:00〜17:00"（昼休みあれば "10:00〜12:00 / 14:00〜17:00"）で整形。 */
function formatRange(r: { start: string; end: string; breakStart?: string | null; breakEnd?: string | null }): string {
  if (r.breakStart && r.breakEnd) return `${r.start}〜${r.breakStart} / ${r.breakEnd}〜${r.end}`;
  return `${r.start}〜${r.end}`;
}

/**
 * Schedule（院の実営業時間）から、予約画面フッター用の営業日行を自動生成する。
 * clinic_settings.hours_lines（自由記入）が未設定の院でも、ボール既定にフォールバックせず
 * 実際の営業時間を表示するためのもの。平日と土が同時間なら1行にまとめる。
 */
export function formatScheduleHoursLines(sched: Schedule): string[] {
  const closed = new Set(sched.closedDays);
  const weekdayOpen = [1, 2, 3, 4, 5].filter((d) => !closed.has(d)); // 月〜金の開院曜日
  const satOpen = !closed.has(6);
  const sameHours =
    satOpen &&
    sched.weekday.start === sched.saturday.start &&
    sched.weekday.end === sched.saturday.end &&
    (sched.weekday.breakStart || null) === (sched.saturday.breakStart || null) &&
    (sched.weekday.breakEnd || null) === (sched.saturday.breakEnd || null);
  const lines: string[] = [];
  if (sameHours) {
    const days = [...weekdayOpen, 6].map((d) => DAY_JP[d]).join("・");
    lines.push(`${days}　${formatRange(sched.weekday)}`);
  } else {
    if (weekdayOpen.length > 0) lines.push(`${weekdayOpen.map((d) => DAY_JP[d]).join("・")}　${formatRange(sched.weekday)}`);
    if (satOpen) lines.push(`土　${formatRange(sched.saturday)}`);
  }
  return lines;
}

/** Schedule の休診曜日を "日・水" のように整形。 */
export function formatScheduleClosedDays(sched: Schedule): string {
  return [...sched.closedDays].sort((a, b) => a - b).map((d) => DAY_JP[d]).join("・");
}

export type SlotMinutes = 10 | 15 | 20 | 30;

/**
 * "HH:MM" 形式の時刻配列を、start〜end の範囲で minutes 刻みに生成。
 *
 * end は「営業終了時刻」であり、その時刻に予約を開始すると施術が閉店時間を跨いでしまうため、
 * 最終枠は end - minutes（= start + minutes <= end）で打ち切る。
 *
 * 例:
 *   start='12:00', end='23:00', minutes=30 → 12:00, 12:30, ..., 22:30（23:00 は含まない）
 *   start='10:00', end='18:00', minutes=30 → 10:00, ..., 17:30（18:00 は含まない）
 *
 * 2026-05-23 ぼーるくん指摘で end inclusive → exclusive へ変更。
 */
function generateSlots(
  start: string,
  end: string,
  minutes: number,
  breakStart?: string | null,
  breakEnd?: string | null,
): string[] {
  const slots: string[] = [];
  const toMin = (hm: string) => {
    const [h, m] = hm.split(":").map(Number);
    return h * 60 + m;
  };
  const startMin = toMin(start);
  const endMin = toMin(end);
  // breakStart <= slot < breakEnd の slot は除外（休憩中の枠は予約不可）
  const breakStartMin = breakStart ? toMin(breakStart) : null;
  const breakEndMin = breakEnd ? toMin(breakEnd) : null;
  for (let t = startMin; t + minutes <= endMin; t += minutes) {
    if (breakStartMin !== null && breakEndMin !== null && t >= breakStartMin && t < breakEndMin) {
      continue;
    }
    const h = Math.floor(t / 60);
    const m = t % 60;
    slots.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
  }
  return slots;
}

/** 管理画面の「予約枠の制限を外す」モードで使う全時間スロット（30分固定・後方互換用） */
export const ADMIN_TIME_SLOTS = generateSlots(
  SCHEDULE.admin.start,
  SCHEDULE.admin.end,
  30,
);

/** 管理画面用の全時間スロット（slot_duration_minutes 連動）。
 * 表示範囲は admin range と schedule の合算（min(starts), max(ends)）。
 * 営業時間外の準備時間も視野に入るよう admin range 09:00-23:00 を最低保証。
 * 白/灰色判定はこの一覧の各時刻に対して isBusinessHour で別途実施する。 */
export function getAdminTimeSlots(slotMinutes: SlotMinutes = 30, schedule?: Schedule): string[] {
  const toMin = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
  const fromMin = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
  const adminStartMin = toMin(DEFAULT_SCHEDULE.admin.start);
  const adminEndMin   = toMin(DEFAULT_SCHEDULE.admin.end);
  if (!schedule) {
    return generateSlots(fromMin(adminStartMin), fromMin(adminEndMin), slotMinutes);
  }
  const startMin = Math.min(adminStartMin, toMin(schedule.weekday.start), toMin(schedule.saturday.start));
  const endMin   = Math.max(adminEndMin,   toMin(schedule.weekday.end),   toMin(schedule.saturday.end));
  return generateSlots(fromMin(startMin), fromMin(endMin), slotMinutes);
}

/** ある時刻文字列 (HH:MM) が指定日の営業時間内かを判定。
 * グリッドの白/灰色判定に使う。closedDays/clinic_holidays 判定は呼び出し側で。 */
export function isWithinBusinessHours(date: Date, timeSlot: string, schedule: Schedule): boolean {
  const day = date.getDay();
  if (schedule.closedDays.includes(day)) return false;
  const range = day === 6 ? schedule.saturday : schedule.weekday;
  const toMin = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
  const slotMin = toMin(timeSlot);
  if (slotMin < toMin(range.start) || slotMin > toMin(range.end)) return false;
  // 院全体の休憩時間中は営業時間外として扱う（patient LP / 管理画面の灰色セル判定）
  if (range.breakStart && range.breakEnd) {
    const bs = toMin(range.breakStart);
    const be = toMin(range.breakEnd);
    if (slotMin >= bs && slotMin < be) return false;
  }
  return true;
}

/**
 * 「施術の直後」に続けて置く追加メニュー（水素・ヘッドスパ・汎用addon）向けの営業時間判定。
 *
 * 🚨 これまでは `getTimeSlots(...).includes(開始時刻)` で判定していたため、
 * 本メニューの所要時間が院の枠サイズ(slot_duration_minutes)の倍数でないと
 * （例: 30分刻みの院で20分の保険施術）、施術終了時刻が枠の目盛りからズレて
 * 「営業時間外」と誤判定され、実際には何も埋まっていないのに追加メニューが弾かれていた。
 * （2026-08-29 実例: ボール接骨院・保険施術20分の直後の水素が11:20開始で弾かれた）
 *
 * 枠の目盛りに乗っているかではなく、[開始, 開始+所要時間) が
 * 営業時間内に収まり、休憩時間と重ならないかで判定する。
 */
export function isAddonSpanWithinBusinessHours(
  date: Date,
  startHHMM: string,
  durationMinutes: number,
  schedule: Schedule,
): boolean {
  const day = date.getDay();
  if (schedule.closedDays.includes(day)) return false;
  const range = day === 6 ? schedule.saturday : schedule.weekday;
  const toMin = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
  const startMin = toMin(startHHMM);
  const endMin = startMin + durationMinutes;
  if (startMin < toMin(range.start) || endMin > toMin(range.end)) return false;
  if (range.breakStart && range.breakEnd) {
    const bs = toMin(range.breakStart);
    const be = toMin(range.breakEnd);
    if (startMin < be && endMin > bs) return false; // 休憩時間帯と重なる
  }
  return true;
}

export type GetTimeSlotsOptions = {
  /** 予約枠サイズ（分）。default 30。clinic_settings.slot_duration_minutes から渡す */
  slotMinutes?: SlotMinutes;
  /** 管理画面で営業時間外も含めるか */
  bypassRestrictions?: boolean;
  /** 院ごとの営業時間。未指定なら DEFAULT_SCHEDULE */
  schedule?: Schedule;
};

/**
 * 指定日に表示する時刻スロット一覧を返す。
 * 後方互換: 第2引数が boolean の場合は bypassRestrictions として扱う（既存呼び出し維持）。
 *
 * 例:
 *   getTimeSlots(date)                              → 30分刻み（既存挙動）
 *   getTimeSlots(date, true)                        → 30分刻み + admin range（既存挙動）
 *   getTimeSlots(date, { slotMinutes: 20 })         → 20分刻み
 *   getTimeSlots(date, { slotMinutes: 20, schedule }) → 院ごとの営業時間で 20分刻み
 */
export function getTimeSlots(
  date: Date | undefined,
  optionsOrBypass: GetTimeSlotsOptions | boolean = {},
): string[] {
  const opts: GetTimeSlotsOptions =
    typeof optionsOrBypass === "boolean"
      ? { bypassRestrictions: optionsOrBypass }
      : optionsOrBypass;
  const slotMinutes: SlotMinutes = opts.slotMinutes ?? 30;
  const bypassRestrictions = opts.bypassRestrictions ?? false;

  if (!date) return [];
  if (bypassRestrictions) {
    return generateSlots(DEFAULT_SCHEDULE.admin.start, DEFAULT_SCHEDULE.admin.end, slotMinutes);
  }
  const sched = opts.schedule ?? buildSchedule(null);
  const day = date.getDay();
  if (sched.closedDays.includes(day)) return [];
  const range = day === 6 ? sched.saturday : sched.weekday;
  return generateSlots(range.start, range.end, slotMinutes, range.breakStart, range.breakEnd);
}

/**
 * 指定日の最大スロット数（営業時間 / slot_duration から動的計算）。
 * end は exclusive（end 時刻自体は予約候補に含めない）なので +1 不要。
 * 2026-05-23 generateSlots と整合させるため修正。
 */
export function getMaxSlots(date: Date, slotMinutes: SlotMinutes = 30, schedule?: Schedule): number {
  const sched = schedule ?? buildSchedule(null);
  const day = date.getDay();
  if (sched.closedDays.includes(day)) return 0;
  const range = day === 6 ? sched.saturday : sched.weekday;
  const [sh, sm] = range.start.split(":").map(Number);
  const [eh, em] = range.end.split(":").map(Number);
  const totalMin = (eh * 60 + em) - (sh * 60 + sm);
  return Math.floor(totalMin / slotMinutes);
}

export function isDateWithinAllowedRange(
  date: Date,
  isAdmin: boolean = false,
  horizonDays: number = DEFAULT_BOOKING_HORIZON_DAYS,
): boolean {
  if (isAdmin) return true;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const limit = new Date(today);
  limit.setDate(limit.getDate() + normalizeBookingHorizonDays(horizonDays));
  return date >= today && date <= limit;
}

/**
 * 臨時営業日（clinic_special_days）1件分。日付ごとの特別スケジュール。
 * - closed: その日を休診にする
 * - openTime/closeTime: その日だけの臨時営業時間（"HH:MM"）。null=通常営業時間
 * - blockSameDay: 当日予約を不可にする（事前予約はOK）
 * - note: 患者向けメモ
 */
export type SpecialDay = {
  date: string; // YYYY-MM-DD
  closed: boolean;
  openTime: string | null;   // "HH:MM"
  closeTime: string | null;  // "HH:MM"
  blockSameDay: boolean;
  note: string | null;
};

/** 指定の "YYYY-MM-DD" が日本時間の今日かどうか。 */
export function isTodayJST(dateStr: string): boolean {
  const nowJst = new Date(Date.now() + 9 * 3600000);
  const y = nowJst.getUTCFullYear();
  const m = String(nowJst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(nowJst.getUTCDate()).padStart(2, "0");
  return dateStr === `${y}-${m}-${d}`;
}

/**
 * 指定日に患者が予約できる時刻スロットを、臨時営業日（SpecialDay）を加味して返す。
 * - special.closed → []（休診）
 * - special.blockSameDay かつ その日が今日 → []（当日予約不可）
 * - special.openTime/closeTime あり → 通常営業時間の“外”も含め、その臨時時間で生成
 *   （通常休みの曜日でも臨時営業時間があれば開ける）
 * - special が無ければ通常の getTimeSlots と同じ
 */
export function getTimeSlotsForDate(
  dateObj: Date | undefined,
  dateStr: string,
  opts: { slotMinutes?: SlotMinutes; schedule?: Schedule; special?: SpecialDay | null } = {},
): string[] {
  if (!dateObj) return [];
  const special = opts.special ?? null;
  if (special?.closed) return [];
  if (special?.blockSameDay && isTodayJST(dateStr)) return [];

  const slotMinutes: SlotMinutes = opts.slotMinutes ?? 30;
  const schedule = opts.schedule;

  if (special && (special.openTime || special.closeTime)) {
    const sched = schedule ?? buildSchedule(null);
    const base = dateObj.getDay() === 6 ? sched.saturday : sched.weekday;
    const start = normalizeHHMM(special.openTime) || base.start;
    const end = normalizeHHMM(special.closeTime) || base.end;
    // 臨時営業時間中は院の昼休み設定は考慮しない（臨時時間そのものを尊重）
    return generateSlots(start, end, slotMinutes);
  }

  return getTimeSlots(dateObj, { slotMinutes, schedule });
}

/**
 * 夜のオンライン予約締切（本人の指示 2026-12-18、ボール接骨院のみ feature_flags でON）:
 * 夜8時を過ぎたら、その日の夜10時以降開始の枠はオンライン予約できない。
 * 20:00ちょうどはまだ可（2時間前制限でも22:00枠はちょうど2時間前で可のため揃える）。
 * 翌日以降・22:00より前の枠には影響しない。管理画面の手動登録には使わない。
 */
export function isNightBookingCutoff(dateStr: string, timeStr: string, nowMs: number = Date.now()): boolean {
  const [h, m] = timeStr.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return false;
  if (h * 60 + m < 22 * 60) return false;
  const nowJst = new Date(nowMs + 9 * 3600000);
  const y = nowJst.getUTCFullYear();
  const mo = String(nowJst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(nowJst.getUTCDate()).padStart(2, "0");
  if (dateStr !== `${y}-${mo}-${d}`) return false;
  const nowMinutes = nowJst.getUTCHours() * 60 + nowJst.getUTCMinutes();
  const nowSeconds = nowJst.getUTCSeconds();
  return nowMinutes > 20 * 60 || (nowMinutes === 20 * 60 && nowSeconds > 0);
}

export function isTimeSlotWithinTwoHours(dateStrOrDate: Date | string, timeStr: string, isAdmin: boolean = false): boolean {
  if (isAdmin) return false;
  let dateStr = "";
  if (typeof dateStrOrDate === "string") {
    dateStr = dateStrOrDate;
  } else {
    const year = dateStrOrDate.getFullYear();
    const month = String(dateStrOrDate.getMonth() + 1).padStart(2, "0");
    const day = String(dateStrOrDate.getDate()).padStart(2, "0");
    dateStr = `${year}-${month}-${day}`;
  }
  const slotTimestamp = new Date(`${dateStr}T${timeStr}:00+09:00`).getTime();
  const cutoffTimestamp = Date.now() + 2 * 60 * 60 * 1000;
  return slotTimestamp < cutoffTimestamp;
}
