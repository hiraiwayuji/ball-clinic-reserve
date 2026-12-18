"use client";

/**
 * Androidレジ連携チェック画面（管理者ログイン必須）。
 * ボタン1つで bootstrap取得 → テスト会計400円（テーピング）→ 取消 → bootstrap再取得
 * を実行し、要約だけを表示する。患者名・カルテ番号・トークンは表示しない。
 * テスト会計は必ず取消まで行い、売上に残らない形にする。
 */
import { useState } from "react";

type Summary = {
  step: string;
  ok: boolean;
  detail: string;
};

function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
}

export default function RegisterCheckPage() {
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<Summary[]>([]);

  async function run() {
    setRunning(true);
    const out: Summary[] = [];
    const push = (step: string, ok: boolean, detail: string) => {
      out.push({ step, ok, detail });
      setResults([...out]);
    };
    const date = todayJst();
    try {
      const bootRes = await fetch(`/api/register/bootstrap?date=${date}`, { cache: "no-store" });
      const boot = await bootRes.json().catch(() => null);
      if (!bootRes.ok || !boot?.ok) {
        push("bootstrap取得", false, boot?.error ?? `HTTP ${bootRes.status}`);
        return;
      }
      push(
        "bootstrap取得",
        true,
        `院名: ${boot.clinic?.name ?? "-"} / 今日の予約: ${boot.appointments?.length ?? 0}件 / 実費メニュー: ${boot.menus?.length ?? 0}件 / 支払区分: ${(boot.payment_categories ?? []).map((c: { key: string }) => c.key).join(", ")} / 記帳モード: ${boot.clinic?.sales_input_mode ?? "-"}`,
      );

      const txRes = await fetch("/api/register/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotency_key: crypto.randomUUID(),
          sale_date: date,
          customer_name: "テスト（レジ確認）",
          customer_id: null,
          appointment_id: null,
          medical_record_number: null,
          staff_id: null,
          is_first_visit: false,
          total_amount: 400,
          tender_type: "cash",
          received_amount: 400,
          change_amount: 0,
          device_id: "preview-check",
          lines: [
            {
              line_type: "goods",
              item_name: "テーピング",
              quantity: 1,
              unit_price: 400,
              amount: 400,
              tax_rate: 10,
            },
          ],
        }),
      });
      const tx = await txRes.json().catch(() => null);
      if (!txRes.ok || !tx?.ok) {
        push("テスト会計400円", false, tx?.error ?? `HTTP ${txRes.status}`);
        return;
      }
      push(
        "テスト会計400円",
        true,
        `領収書番号: ${tx.receipt_no ?? "-"} / transaction id: ${tx.transaction_id ?? "-"} / 記帳モード: ${tx.sales_input_mode ?? "-"} / 投影fallback: ${tx.projection_fallback ? "あり" : "なし"}`,
      );

      const txId = tx.transaction_id;
      const voidRes = await fetch(`/api/register/transactions/${txId}/void`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "レジ連携プレビュー確認テスト" }),
      });
      const voided = await voidRes.json().catch(() => null);
      if (!voidRes.ok || !voided?.ok) {
        push("取消", false, voided?.error ?? `HTTP ${voidRes.status}（テスト会計が売上に残っています）`);
        return;
      }
      push("取消", true, `status: ${voided.status ?? "voided"}`);

      const boot2Res = await fetch(`/api/register/bootstrap?date=${date}`, { cache: "no-store" });
      const boot2 = await boot2Res.json().catch(() => null);
      push(
        "bootstrap再取得",
        boot2Res.ok && !!boot2?.ok,
        boot2?.ok ? `今日の予約: ${boot2.appointments?.length ?? 0}件` : (boot2?.error ?? `HTTP ${boot2Res.status}`),
      );
    } catch (e) {
      push("エラー", false, e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <main style={{ padding: 24, maxWidth: 760, margin: "0 auto" }}>
      <h1 style={{ fontSize: 22, fontWeight: 700 }}>Androidレジ連携チェック</h1>
      <p style={{ marginTop: 8, lineHeight: 1.7 }}>
        ボタンを押すと、今日の予約の取得 → テスト会計400円（テーピング）→ 取消 →
        再取得を順に実行します。テスト会計は取消まで行うので売上には残りません。
      </p>
      <button
        onClick={run}
        disabled={running}
        style={{
          marginTop: 16,
          padding: "14px 28px",
          fontSize: 18,
          fontWeight: 700,
          borderRadius: 10,
          background: running ? "#9ca3af" : "#2563eb",
          color: "#fff",
          border: "none",
          cursor: running ? "default" : "pointer",
        }}
      >
        {running ? "確認中…" : "レジ連携チェックを実行"}
      </button>
      <ul style={{ marginTop: 20, lineHeight: 1.9 }}>
        {results.map((r, i) => (
          <li key={i}>
            {r.ok ? "✅" : "❌"} {r.step}: {r.detail}
          </li>
        ))}
      </ul>
    </main>
  );
}
