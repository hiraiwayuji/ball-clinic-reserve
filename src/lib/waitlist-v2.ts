/**
 * 新キャンセル待ち（waitlist v2）の純粋ロジック。
 *
 * 本人の確定仕様（2026-12-13）:
 *   - 時間の幅は患者さんが決める（いつでも／何時から何時まで）。
 *   - 担当は「どちらでもよい」も選べる（staff_id = null）。
 *   - 申し込み前に「今○人待ち・あなたは○番目」を出し、
 *     待ち人数が境目（既定2人）以上なら「今日は難しいかもしれません」と知らせる。
 *   - 空きの連絡から10分以内に返信がなければ、権利は次の患者さんへ移る。
 *
 * DB・画面に依存しない関数だけを置く（scripts/test-waitlist-v2.mjs でテストする）。
 */

/** 空き連絡への返信期限（分）。過ぎたら次の方へ権利が移る。 */
export const WAITLIST_REPLY_WINDOW_MINUTES = 10;

/** 「今日は難しいかもしれません」を出す境目の既定値（その日の待ち人数）。 */
export const WAITLIST_DEFAULT_HARD_THRESHOLD = 2;

export type WaitlistStatus = "waiting" | "notified" | "confirmed" | "cancelled" | "expired";

/** 順番に数える状態（まだ権利が生きているもの）。 */
export const WAITLIST_ACTIVE_STATUSES: WaitlistStatus[] = ["waiting", "notified"];

export function isActiveWaitlistStatus(status: string): boolean {
  return status === "waiting" || status === "notified";
}

/** 境目の値を安全な範囲に丸める（院設定が壊れていても表示が暴れないように）。 */
export function normalizeHardThreshold(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return WAITLIST_DEFAULT_HARD_THRESHOLD;
  return Math.min(20, Math.max(1, Math.trunc(n)));
}

/** 今その日に待っている人数から、新しく申し込む人の順番を出す。 */
export function positionForNewEntry(waitingCount: number): number {
  return Math.max(0, Math.trunc(waitingCount)) + 1;
}

/** 待ち人数が境目以上なら「今日は難しいかもしれません」。 */
export function isHardToGet(waitingCount: number, threshold: unknown): boolean {
  return Math.max(0, Math.trunc(waitingCount)) >= normalizeHardThreshold(threshold);
}

/** "HH:MM" / "HH:MM:SS" を分に直す。読めなければ null。 */
export function timeToMinutes(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(raw).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) return null;
  return h * 60 + min;
}

export type TimeWindow = { timeFrom: string | null; timeTo: string | null };

/** 時間の幅の入力チェック。両方 null = いつでも。片方だけ・逆転は不可。 */
export function isValidTimeWindow(window: TimeWindow): boolean {
  const from = timeToMinutes(window.timeFrom);
  const to = timeToMinutes(window.timeTo);
  if (window.timeFrom == null && window.timeTo == null) return true;
  if (from == null || to == null) return false;
  return from < to;
}

/**
 * 空き枠の開始時刻が、患者さんの希望の幅に入るか。
 * いつでも（両方null）は常に合う。幅は [from, to) で見る
 * （例: 18:00〜21:00 希望なら 20:30 開始は合う、21:00 開始は合わない）。
 */
export function matchesTimeWindow(window: TimeWindow, slotStart: string): boolean {
  if (window.timeFrom == null && window.timeTo == null) return true;
  const from = timeToMinutes(window.timeFrom);
  const to = timeToMinutes(window.timeTo);
  const slot = timeToMinutes(slotStart);
  if (from == null || to == null || slot == null) return false;
  return slot >= from && slot < to;
}

/** 担当希望が空き枠の担当に合うか。希望なし（どちらでもよい）は常に合う。 */
export function matchesStaff(preferredStaffId: string | null, openingStaffId: string | null): boolean {
  if (!preferredStaffId) return true;
  return preferredStaffId === openingStaffId;
}

export type WaitlistOpening = { date: string; startTime: string; staffId: string | null };

export type WaitlistEntryLike = {
  desiredDate: string;
  timeFrom: string | null;
  timeTo: string | null;
  staffId: string | null;
  status: string;
  createdAt: string;
};

/** その空き枠に、このキャンセル待ちが合うか（日付・時間幅・担当・状態）。 */
export function matchesOpening(entry: WaitlistEntryLike, opening: WaitlistOpening): boolean {
  if (!isActiveWaitlistStatus(entry.status)) return false;
  if (entry.desiredDate !== opening.date) return false;
  if (!matchesTimeWindow({ timeFrom: entry.timeFrom, timeTo: entry.timeTo }, opening.startTime)) return false;
  return matchesStaff(entry.staffId, opening.staffId);
}

/**
 * 空き枠に合う人を申し込み順に並べる（先頭が次に連絡する人）。
 * 同じ申し込み時刻なら元の並びを保つ（安定ソート）。
 */
export function orderForOpening<T extends WaitlistEntryLike>(entries: T[], opening: WaitlistOpening): T[] {
  return entries
    .filter((e) => matchesOpening(e, opening))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

/**
 * その日の待ち行列の中で何番目か（1始まり）。
 * 数えるのは同じ希望日で、まだ生きている（waiting / notified）人だけ。
 * 対象が生きていない・見つからない場合は null。
 */
export function queuePosition<T extends WaitlistEntryLike & { id: string }>(
  entries: T[],
  targetId: string,
): number | null {
  const target = entries.find((e) => e.id === targetId);
  if (!target || !isActiveWaitlistStatus(target.status)) return null;
  const queue = entries
    .filter((e) => e.desiredDate === target.desiredDate && isActiveWaitlistStatus(e.status))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  const idx = queue.findIndex((e) => e.id === targetId);
  return idx >= 0 ? idx + 1 : null;
}

/** 通知時刻から返信期限（+10分）を出す。 */
export function replyDeadline(notifiedAt: Date): Date {
  return new Date(notifiedAt.getTime() + WAITLIST_REPLY_WINDOW_MINUTES * 60_000);
}

/** 通知中で返信期限を過ぎていたら true（権利は次の方へ移す）。 */
export function isReplyExpired(
  entry: { status: string; replyDeadline: string | null },
  now: Date,
): boolean {
  if (entry.status !== "notified" || !entry.replyDeadline) return false;
  const deadline = new Date(entry.replyDeadline).getTime();
  return Number.isFinite(deadline) && now.getTime() > deadline;
}
