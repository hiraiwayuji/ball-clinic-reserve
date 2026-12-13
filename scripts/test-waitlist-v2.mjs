#!/usr/bin/env node
/**
 * 新キャンセル待ち（src/lib/waitlist-v2.ts）と機能フラグ（src/lib/feature-flags.ts）のテスト。
 * 順番・難しさ判定・時間幅マッチング・10分期限・既定OFFを、合う/合わない両方向で見る。
 * 患者名・電話番号は使わない（テストデータのみ）。
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
let ts;
try {
  ts = createRequire(import.meta.url)("typescript");
} catch {
  console.warn("⚠ typescript を読み込めないため、キャンセル待ちのテストはとばします");
  process.exit(0);
}
function load(path) {
  const js = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function("module", "exports", js)(mod, mod.exports);
  return mod.exports;
}
const w = load("src/lib/waitlist-v2.ts");
const f = load("src/lib/feature-flags.ts");

let ng = 0;
let total = 0;
function eq(label, got, want) {
  total++;
  if (got !== want) {
    ng++;
    console.error(`❌ ${label}: 期待=${JSON.stringify(want)} 実際=${JSON.stringify(got)}`);
  }
}

// ── 機能フラグ: 既定OFF ──
eq("フラグ無しはOFF", f.isFeatureEnabled(null, "waitlist_v2"), false);
eq("空オブジェクトはOFF", f.isFeatureEnabled({}, "waitlist_v2"), false);
eq("trueだけON", f.isFeatureEnabled({ waitlist_v2: true }, "waitlist_v2"), true);
eq("falseはOFF", f.isFeatureEnabled({ waitlist_v2: false }, "waitlist_v2"), false);
eq("文字列trueはONにしない", f.isFeatureEnabled({ waitlist_v2: "true" }, "waitlist_v2"), false);
eq("知らないキーは捨てる", JSON.stringify(f.normalizeFeatureFlags({ waitlist_v2: true, evil: true })), '{"waitlist_v2":true}');
eq("配列は空扱い", JSON.stringify(f.normalizeFeatureFlags([true])), "{}");

// ── 順番と難しさ ──
eq("0人待ちなら1番目", w.positionForNewEntry(0), 1);
eq("2人待ちなら3番目", w.positionForNewEntry(2), 3);
eq("1人待ちは難しくない（境目2）", w.isHardToGet(1, 2), false);
eq("2人待ちは難しい（境目2）", w.isHardToGet(2, 2), true);
eq("3人待ちは難しい（境目2）", w.isHardToGet(3, 2), true);
eq("境目を3に変えると2人では難しくない", w.isHardToGet(2, 3), false);
eq("境目が壊れていたら既定2", w.isHardToGet(2, "abc"), true);
eq("境目0は1に丸める", w.normalizeHardThreshold(0), 1);

// ── 時間の幅 ──
eq("いつでもは有効", w.isValidTimeWindow({ timeFrom: null, timeTo: null }), true);
eq("18-21は有効", w.isValidTimeWindow({ timeFrom: "18:00", timeTo: "21:00" }), true);
eq("片方だけは無効", w.isValidTimeWindow({ timeFrom: "18:00", timeTo: null }), false);
eq("逆転は無効", w.isValidTimeWindow({ timeFrom: "21:00", timeTo: "18:00" }), false);
eq("同じ時刻は無効", w.isValidTimeWindow({ timeFrom: "18:00", timeTo: "18:00" }), false);
eq("いつでもはどの枠にも合う", w.matchesTimeWindow({ timeFrom: null, timeTo: null }, "09:30"), true);
eq("幅の中は合う", w.matchesTimeWindow({ timeFrom: "18:00", timeTo: "21:00" }, "20:30"), true);
eq("開始ちょうどは合う", w.matchesTimeWindow({ timeFrom: "18:00", timeTo: "21:00" }, "18:00"), true);
eq("終了ちょうどは合わない", w.matchesTimeWindow({ timeFrom: "18:00", timeTo: "21:00" }, "21:00"), false);
eq("幅の前は合わない", w.matchesTimeWindow({ timeFrom: "18:00", timeTo: "21:00" }, "17:30"), false);
eq("秒付き時刻も読める", w.matchesTimeWindow({ timeFrom: "18:00:00", timeTo: "21:00:00" }, "19:00"), true);

// ── 担当 ──
eq("どちらでもよいは常に合う", w.matchesStaff(null, "staff-a"), true);
eq("希望スタッフ一致", w.matchesStaff("staff-a", "staff-a"), true);
eq("希望スタッフ不一致", w.matchesStaff("staff-a", "staff-b"), false);
eq("担当未定の枠に希望ありは合わない", w.matchesStaff("staff-a", null), false);

// ── 空き枠マッチングと順番 ──
const entry = (id, over = {}) => ({
  id,
  desiredDate: "2026-12-14",
  timeFrom: null,
  timeTo: null,
  staffId: null,
  status: "waiting",
  createdAt: "2026-12-13T01:00:00.000Z",
  ...over,
});
const opening = { date: "2026-12-14", startTime: "18:30", staffId: "staff-a" };
eq("日付違いは合わない", w.matchesOpening(entry("e1", { desiredDate: "2026-12-15" }), opening), false);
eq("取り消し済みは合わない", w.matchesOpening(entry("e1", { status: "cancelled" }), opening), false);
eq("通知中も合う", w.matchesOpening(entry("e1", { status: "notified" }), opening), true);

const queue = [
  entry("late", { createdAt: "2026-12-13T03:00:00.000Z" }),
  entry("early", { createdAt: "2026-12-13T01:00:00.000Z" }),
  entry("other-day", { desiredDate: "2026-12-15", createdAt: "2026-12-13T00:00:00.000Z" }),
  entry("gone", { status: "expired", createdAt: "2026-12-13T00:30:00.000Z" }),
];
eq("先に申し込んだ人が先頭", w.orderForOpening(queue, opening).map((e) => e.id).join(","), "early,late");
eq("行列の順番（先頭）", w.queuePosition(queue, "early"), 1);
eq("行列の順番（2番目）", w.queuePosition(queue, "late"), 2);
eq("別日はその日の行列で数える", w.queuePosition(queue, "other-day"), 1);
eq("期限切れは順番なし", w.queuePosition(queue, "gone"), null);
eq("いない人は順番なし", w.queuePosition(queue, "nobody"), null);

// ── 10分期限 ──
const notified = new Date("2026-12-13T10:00:00.000Z");
eq("期限は通知+10分", w.replyDeadline(notified).toISOString(), "2026-12-13T10:10:00.000Z");
eq("9分後はまだ有効", w.isReplyExpired({ status: "notified", replyDeadline: "2026-12-13T10:10:00.000Z" }, new Date("2026-12-13T10:09:00.000Z")), false);
eq("11分後は期限切れ", w.isReplyExpired({ status: "notified", replyDeadline: "2026-12-13T10:10:00.000Z" }, new Date("2026-12-13T10:11:00.000Z")), true);
eq("待ち状態は期限切れにしない", w.isReplyExpired({ status: "waiting", replyDeadline: "2026-12-13T10:10:00.000Z" }, new Date("2026-12-13T11:00:00.000Z")), false);

if (ng > 0) {
  console.error(`\nキャンセル待ちロジックが ${ng}/${total} 件ずれています`);
  process.exit(1);
}
console.log(`✅ キャンセル待ちロジック OK（${total}件: フラグ既定OFF・順番・難しさ・時間幅・担当・10分期限）`);
