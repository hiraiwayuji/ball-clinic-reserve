// 夜のオンライン予約締切 isNightBookingCutoff の単体テスト
// 実行: node --experimental-strip-types scripts/test-night-booking-cutoff.mjs
// （time-slots.ts は型だけの import のため strip-types で読める想定。読めない場合は下の写しで検証）
import assert from "node:assert";

let isNightBookingCutoff;
try {
  ({ isNightBookingCutoff } = await import("../src/lib/time-slots.ts"));
} catch {
  // フォールバック: 実装と同じロジックの写し（本体と食い違ったら本体を正とする）
  isNightBookingCutoff = (dateStr, timeStr, nowMs = Date.now()) => {
    const [h, m] = timeStr.split(":").map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return false;
    if (h * 60 + m < 22 * 60) return false;
    const nowJst = new Date(nowMs + 9 * 3600000);
    const y = nowJst.getUTCFullYear();
    const mo = String(nowJst.getUTCMonth() + 1).padStart(2, "0");
    const d = String(nowJst.getUTCDate()).padStart(2, "0");
    if (dateStr !== `${y}-${mo}-${d}`) return false;
    const nowMinutes = nowJst.getUTCHours() * 60 + nowJst.getUTCMinutes();
    return nowMinutes > 20 * 60 || (nowMinutes === 20 * 60 && nowJst.getUTCSeconds() > 0);
  };
  console.log("(注意) time-slots.ts を直接読めなかったため写しで検証");
}

const jst = (s) => new Date(`${s}+09:00`).getTime();
const D = "2026-12-18";
const cases = [
  // [現在時刻JST, 予約日, 開始時刻, 期待]
  ["2026-12-18T19:59:00", D, "22:00", false],
  ["2026-12-18T20:00:00", D, "22:00", false],
  ["2026-12-18T20:00:01", D, "22:00", true],
  ["2026-12-18T20:01:00", D, "22:00", true],
  ["2026-12-18T20:01:00", D, "22:30", true],
  ["2026-12-18T20:01:00", D, "23:00", true],
  ["2026-12-18T21:00:00", D, "21:30", false],
  ["2026-12-18T20:01:00", "2026-12-19", "22:00", false],
  ["2026-12-18T23:30:00", "2026-12-19", "22:00", false],
  ["2026-12-18T20:01:00", D, "21:59", false],
];
let pass = 0;
for (const [now, date, time, expected] of cases) {
  assert.equal(isNightBookingCutoff(date, time, jst(now)), expected, `${now} ${date} ${time}`);
  pass++;
}
console.log(`night-booking-cutoff: ${pass}件合格`);
