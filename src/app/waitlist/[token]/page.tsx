"use client";

/**
 * キャンセル待ちの確認・取り消しページ（トークンリンク）。
 * 通知中（空きが出た）なら「予約する／見送る」も選べる。
 * 返信期限は通知から10分。過ぎたら権利は次の方へ移る。
 */

import { use, useEffect, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import {
  cancelWaitlistEntryByToken,
  getWaitlistEntryByToken,
  respondWaitlistEntryByToken,
  type WaitlistEntryView,
} from "@/app/actions/waitlist-v2";

const STATUS_LABEL: Record<string, string> = {
  waiting: "キャンセル待ち中です",
  notified: "空きが出ました！",
  confirmed: "予約希望を受け付けました",
  cancelled: "取り消し済みです",
  expired: "返信期限が過ぎました",
};

export default function WaitlistTokenPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [entry, setEntry] = useState<WaitlistEntryView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [doneMessage, setDoneMessage] = useState("");

  const reload = () => {
    getWaitlistEntryByToken(token)
      .then(setEntry)
      .catch(() => setEntry(null));
  };

  useEffect(reload, [token]);

  const act = async (fn: () => Promise<{ success: boolean; error?: string }>, message: string) => {
    setError("");
    setBusy(true);
    try {
      const res = await fn();
      if (res.success) {
        setDoneMessage(message);
        reload();
      } else {
        setError(res.error ?? "送信に失敗しました。");
        reload();
      }
    } catch {
      setError("通信エラーが発生しました。もう一度お試しください。");
    } finally {
      setBusy(false);
    }
  };

  if (entry === undefined) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
      </div>
    );
  }

  if (!entry) {
    return (
      <div className="min-h-screen bg-slate-50 px-4 py-12">
        <div className="max-w-md mx-auto bg-white border border-slate-200 rounded-2xl p-6 text-center space-y-3">
          <h1 className="text-xl font-bold text-slate-800">キャンセル待ち</h1>
          <p className="text-sm text-slate-600 leading-relaxed">
            このリンクのキャンセル待ちは見つかりませんでした。
            <br />お心当たりがない場合は、お電話でご相談ください。
          </p>
          <Link href="/waitlist" className="inline-block text-blue-600 font-bold text-sm underline underline-offset-4">
            キャンセル待ちを申し込む
          </Link>
        </div>
      </div>
    );
  }

  const timeLabel =
    entry.timeFrom && entry.timeTo ? `${entry.timeFrom}〜${entry.timeTo}の間なら大丈夫` : "いつでも大丈夫";
  const deadlineLabel = entry.replyDeadline
    ? new Date(entry.replyDeadline).toLocaleTimeString("ja-JP", {
        hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo",
      })
    : null;

  return (
    <div className="min-h-screen bg-slate-50 px-4 py-8">
      <div className="max-w-md mx-auto bg-white border border-slate-200 rounded-2xl p-5 space-y-4 text-center">
        <div>
          <p className="text-xs font-bold text-slate-400">キャンセル待ちの確認</p>
          <h1 className="text-xl font-bold text-slate-900 mt-1">{STATUS_LABEL[entry.status] ?? entry.status}</h1>
        </div>

        {entry.position != null && (
          <p className="text-4xl font-extrabold text-slate-900">{entry.position}番目</p>
        )}

        <p className="text-sm text-slate-500 leading-relaxed">
          {entry.dateLabel} ／ {timeLabel}
          <br />担当：{entry.staffName ?? "どちらでもよい"}
        </p>

        {entry.status === "waiting" && (
          <div className={`rounded-xl border px-4 py-3 text-sm leading-relaxed text-left ${entry.hard ? "bg-amber-50 border-amber-300 text-amber-900" : "bg-emerald-50 border-emerald-300 text-emerald-900"}`}>
            {entry.hard
              ? <><b>今日は難しいかもしれません。</b>空きが出た場合のみお知らせします。</>
              : <>空きが出たら順番にお知らせします。</>}
            <br /><b>連絡が来たら10分以内にお返事ください。</b>過ぎると権利は次の方へ移ります。
          </div>
        )}

        {entry.status === "notified" && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-900 text-left">
            ご希望の時間帯で空きが出ました。
            <br />
            <b>{deadlineLabel ? `${deadlineLabel}まで` : "10分以内"}にお返事ください。</b>
            過ぎると権利は次の方へ移ります。
          </div>
        )}

        {entry.status === "confirmed" && (
          <p className="text-sm text-slate-600 leading-relaxed">
            ありがとうございます。院から確認のご連絡をいたしますので、そのままお待ちください。
          </p>
        )}
        {entry.status === "expired" && (
          <p className="text-sm text-slate-600 leading-relaxed">
            返信期限（10分）を過ぎたため、権利は次の方へ移りました。
            <br />また必要なときは、あらためて申し込んでください。
          </p>
        )}

        {doneMessage && <p className="text-sm font-bold text-emerald-700">{doneMessage}</p>}
        {error && <p className="text-sm font-bold text-red-600">{error}</p>}

        {entry.status === "notified" && (
          <div className="space-y-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => act(() => respondWaitlistEntryByToken(token, true), "予約希望を受け付けました。")}
              className="w-full py-4 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-[17px] font-bold"
            >
              予約する
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => act(() => respondWaitlistEntryByToken(token, false), "見送りを受け付けました。")}
              className="w-full py-3.5 rounded-xl border-2 border-slate-300 bg-white text-slate-700 text-base font-bold disabled:opacity-50"
            >
              今回は見送る
            </button>
          </div>
        )}

        {(entry.status === "waiting" || entry.status === "notified") && (
          <button
            type="button"
            disabled={busy}
            onClick={() => act(() => cancelWaitlistEntryByToken(token), "取り消しました。")}
            className="w-full py-3.5 rounded-xl border-2 border-red-400 bg-white text-red-600 text-base font-bold disabled:opacity-50"
          >
            キャンセル待ちを取り消す
          </button>
        )}

        {(entry.status === "cancelled" || entry.status === "expired") && (
          <Link href="/waitlist" className="inline-block text-blue-600 font-bold text-sm underline underline-offset-4">
            あらためて申し込む
          </Link>
        )}
      </div>
    </div>
  );
}
