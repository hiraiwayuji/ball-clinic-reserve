#!/usr/bin/env node
/**
 * Androidレジ連携（src/lib/register-core.ts）のテスト。
 * 検証・税率内訳・cash_sales投影（per_patient / tally 両対応）・院設定の正規化を見る。
 * 患者名などの実データは使わない（テストデータのみ）。
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
let ts;
try {
  ts = createRequire(import.meta.url)("typescript");
} catch {
  console.warn("⚠ typescript を読み込めないため、レジ連携のテストはとばします");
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
const r = load("src/lib/register-core.ts");
const f = load("src/lib/feature-flags.ts");

let ng = 0;
let total = 0;
function eq(label, got, want) {
  total++;
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    ng++;
    console.error(`❌ ${label}: 期待=${JSON.stringify(want)} 実際=${JSON.stringify(got)}`);
  }
}

const TODAY = "2026-12-17";
const basePayload = {
  idempotency_key: "11111111-1111-4111-8111-111111111111",
  sale_date: TODAY,
  customer_name: "テスト 太郎",
  tender_type: "cash",
  received_amount: 10000,
  lines: [
    { line_type: "hoken_copay", item_name: "保険施術一部負担金", quantity: 1, unit_price: 370, amount: 370, tax_rate: 0 },
    { line_type: "jihi", item_name: "基本施術", quantity: 1, unit_price: 4000, amount: 4000, tax_rate: 10 },
    { line_type: "goods", item_name: "テーピング", quantity: 2, unit_price: 800, amount: 1600, tax_rate: 10 },
    { line_type: "goods", item_name: "プロテイン", quantity: 1, unit_price: 3240, amount: 3240, tax_rate: 8 },
  ],
};

// ── 機能フラグ: android_register は既定OFF ──
eq("レジフラグ無しはOFF", f.isFeatureEnabled({}, "android_register"), false);
eq("レジフラグtrueだけON", f.isFeatureEnabled({ android_register: true }, "android_register"), true);
eq("他院のフラグは自院に影響しない（正規化は自院分だけ）",
  f.isFeatureEnabled({ waitlist_v2: true }, "android_register"), false);

// ── 会計検証: 合計・内訳は lines から再計算 ──
const ok = r.validateRegisterTransaction(basePayload, { todayJst: TODAY, role: "staff" });
eq("正常ペイロードは通る", ok.ok, true);
eq("合計", ok.value.total_amount, 9210);
eq("保険自己負担", ok.value.insurance_copay_amount, 370);
eq("実費", ok.value.self_pay_amount, 4000);
eq("グッズ", ok.value.goods_amount, 4840);
eq("お釣り未申告でも通る", ok.value.change_amount, null);
eq("税率別内訳", ok.value.tax_breakdown, [
  { rate: 10, total: 5600, tax: 509 },
  { rate: 8, total: 3240, tax: 240 },
]);
eq("グッズの既定区分はother（自費施術に混ぜない）", ok.value.lines[2].category_key, "other");
eq("保険の既定区分はhoken", ok.value.lines[0].category_key, "hoken");

// ── 会計検証: 不正は弾く ──
eq("冪等キー無しはNG",
  r.validateRegisterTransaction({ ...basePayload, idempotency_key: "x" }, { todayJst: TODAY, role: "owner" }).ok, false);
eq("合計不一致はNG",
  r.validateRegisterTransaction({ ...basePayload, total_amount: 1 }, { todayJst: TODAY, role: "owner" }).ok, false);
eq("明細金額不一致はNG",
  r.validateRegisterTransaction(
    { ...basePayload, lines: [{ line_type: "goods", item_name: "x", quantity: 2, unit_price: 100, amount: 150, tax_rate: 10 }] },
    { todayJst: TODAY, role: "owner" }).ok, false);
eq("保険に課税はNG",
  r.validateRegisterTransaction(
    { ...basePayload, lines: [{ line_type: "hoken_copay", item_name: "x", quantity: 1, unit_price: 100, amount: 100, tax_rate: 10 }] },
    { todayJst: TODAY, role: "owner" }).ok, false);
eq("グッズ非課税はNG",
  r.validateRegisterTransaction(
    { ...basePayload, lines: [{ line_type: "goods", item_name: "x", quantity: 1, unit_price: 100, amount: 100, tax_rate: 0 }] },
    { todayJst: TODAY, role: "owner" }).ok, false);
eq("当日以外はstaff NG",
  r.validateRegisterTransaction({ ...basePayload, sale_date: "2026-12-16" }, { todayJst: TODAY, role: "staff" }).ok, false);
eq("当日以外はowner OK",
  r.validateRegisterTransaction({ ...basePayload, sale_date: "2026-12-16" }, { todayJst: TODAY, role: "owner" }).ok, true);
eq("預かり不足はNG",
  r.validateRegisterTransaction({ ...basePayload, received_amount: 100 }, { todayJst: TODAY, role: "owner" }).ok, false);
eq("clinic_id申告は無視される（値に含まれない）",
  "clinic_id" in r.validateRegisterTransaction(
    { ...basePayload, clinic_id: "99999999-9999-4999-8999-999999999999" },
    { todayJst: TODAY, role: "owner" }).value, false);

// ── 投影: per_patient（ボール想定） ──
const perPatient = r.buildProjectionRows(ok.value.lines, {
  salesInputMode: "per_patient", tallyColumnKeys: [], tallyProjection: null,
});
eq("per_patient投影", perPatient, [
  { payment_type: "hoken", category_key: "hoken", amount: 370, projection_fallback: false },
  { payment_type: "jihi", category_key: "jihi", amount: 4000, projection_fallback: false },
  { payment_type: "other", category_key: "other", amount: 4840, projection_fallback: false },
]);

// ── 投影: tally（からだ想定。列はからだの既定カラム） ──
const karadaColumns = ["hoken", "taping", "shinkyu", "keiraku", "zenshin", "seitai", "remake", "personal", "buppan"];
const tallyDefault = r.buildProjectionRows(ok.value.lines, {
  salesInputMode: "tally", tallyColumnKeys: karadaColumns, tallyProjection: null,
});
eq("tally投影: 保険→hoken列、グッズ→buppan列、実費は未対応でfallback", tallyDefault, [
  { payment_type: "tally:hoken", category_key: "hoken", amount: 370, projection_fallback: false },
  { payment_type: "jihi", category_key: "jihi", amount: 4000, projection_fallback: true },
  { payment_type: "tally:buppan", category_key: "other", amount: 4840, projection_fallback: false },
]);
const tallyConfigured = r.buildProjectionRows(ok.value.lines, {
  salesInputMode: "tally", tallyColumnKeys: karadaColumns,
  tallyProjection: { jihi: "seitai" },
});
eq("tally投影: 院設定で実費→seitai列", tallyConfigured[1],
  { payment_type: "tally:seitai", category_key: "jihi", amount: 4000, projection_fallback: false });
eq("tally投影: 存在しない列指定はfallback",
  r.buildProjectionRows(ok.value.lines, {
    salesInputMode: "tally", tallyColumnKeys: karadaColumns,
    tallyProjection: { jihi: "sonzai_shinai" },
  })[1].projection_fallback, true);

// ── 院ごとのレジ設定の正規化（壊れた値は捨てる） ──
eq("院設定の正規化", r.normalizeRegisterSettings({
  register_no: "0008",
  goods: [
    { name: "テーピング", amount: 800, taxRate: 10 },
    { name: "プロテイン", amount: null, taxRate: 8 },
    { name: "", amount: 100 },
    "壊れた値",
  ],
  tally_projection: { jihi: "seitai", evil: "x", goods: "不正なキー!" },
}), {
  register_no: "0008",
  invoice_no: null,
  goods: [
    { name: "テーピング", amount: 800, taxRate: 10 },
    { name: "プロテイン", amount: null, taxRate: 8 },
  ],
  tally_projection: { jihi: "seitai" },
});
eq("院設定が空なら既定", r.normalizeRegisterSettings(null),
  { register_no: null, invoice_no: null, goods: [], tally_projection: {} });

console.log(ng === 0 ? `✅ register integration: ${total}件すべて合格` : `❌ register integration: ${ng}/${total}件失敗`);
process.exit(ng === 0 ? 0 : 1);
