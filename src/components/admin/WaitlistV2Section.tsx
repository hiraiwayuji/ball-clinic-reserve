"use client";

/**
 * 管理画面 /admin/waitlist に足す「新しいキャンセル待ち」一覧。
 * 既存のキャンセル待ち（appointments.status='waiting'）とは別に併存する。
 * スタッフが「空きを知らせる」を押すと notified になり、返信期限は10分後。
 * LINE連携済みの患者さんにはLINE送信し、そうでなければ電話番号で連絡してもらう。
 */

import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { BellRing, Loader2, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  cancelWaitlistEntryAdmin,
  listWaitlistV2Admin,
  notifyWaitlistEntryAdmin,
  type WaitlistAdminEntry,
} from "@/app/actions/waitlist-v2";

const STATUS_BADGE: Record<string, { label: string; className: string }> = {
  waiting: { label: "待ち中", className: "bg-orange-50 text-orange-700 border-orange-200" },
  notified: { label: "空き連絡済み（返信待ち）", className: "bg-amber-50 text-amber-700 border-amber-200" },
  confirmed: { label: "予約希望あり・要確認連絡", className: "bg-emerald-50 text-emerald-700 border-emerald-200" },
};

function timeLabel(entry: WaitlistAdminEntry): string {
  return entry.timeFrom && entry.timeTo ? `${entry.timeFrom}〜${entry.timeTo}` : "いつでも";
}

function deadlineLabel(entry: WaitlistAdminEntry): string | null {
  if (!entry.replyDeadline) return null;
  return new Date(entry.replyDeadline).toLocaleTimeString("ja-JP", {
    hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo",
  });
}

export default function WaitlistV2Section() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [entries, setEntries] = useState<WaitlistAdminEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const fetchEntries = useCallback(async () => {
    setLoading(true);
    try {
      const data = await listWaitlistV2Admin();
      setEnabled(data.enabled);
      setEntries(data.entries);
    } catch {
      toast.error("新しいキャンセル待ちの取得に失敗しました");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchEntries(); }, [fetchEntries]);

  const handleNotify = async (entry: WaitlistAdminEntry) => {
    if (!confirm(`${entry.name} 様に空きを知らせますか？\n返信期限は10分後になります。`)) return;
    setBusyId(entry.id);
    try {
      const res = await notifyWaitlistEntryAdmin(entry.id);
      if (res.success) {
        toast.success(
          res.lineSent
            ? "LINEで空きを知らせました（返信期限は10分後）"
            : "空き連絡を記録しました。LINE未連携のため、お電話でご連絡ください",
        );
        fetchEntries();
      } else {
        toast.error(res.error ?? "通知に失敗しました");
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (entry: WaitlistAdminEntry) => {
    if (!confirm(`${entry.name} 様のキャンセル待ちを取り消しますか？`)) return;
    setBusyId(entry.id);
    try {
      const res = await cancelWaitlistEntryAdmin(entry.id);
      if (res.success) {
        toast.success("取り消しました");
        fetchEntries();
      } else {
        toast.error(res.error ?? "取り消しに失敗しました");
      }
    } finally {
      setBusyId(null);
    }
  };

  // フラグOFFの院では出さない（既存のキャンセル待ちだけが見える）
  if (enabled === false) return null;

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-blue-500" />
          新しいキャンセル待ち
          <Badge variant="outline" className="bg-blue-50 text-blue-700 border-blue-200">
            {entries.length}件
          </Badge>
          <Button variant="outline" size="sm" className="ml-auto" onClick={fetchEntries} disabled={loading}>
            <RefreshCw className={`w-4 h-4 mr-2 ${loading ? "animate-spin" : ""}`} />
            更新
          </Button>
        </CardTitle>
        <p className="text-xs text-slate-500">
          患者さんが /waitlist から申し込んだ分です。空きが出たら「空きを知らせる」を押してください。
          返信期限は10分後で、過ぎると権利は次の方へ移ります。
        </p>
      </CardHeader>
      <CardContent className="pt-0">
        {loading && entries.length === 0 ? (
          <div className="flex justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-blue-500" />
          </div>
        ) : entries.length === 0 ? (
          <p className="text-center text-slate-400 py-8 text-sm">現在、新しいキャンセル待ちはありません</p>
        ) : (
          <div className="space-y-2">
            {entries.map((entry) => {
              const badge = STATUS_BADGE[entry.status];
              const deadline = deadlineLabel(entry);
              return (
                <div key={entry.id} className="flex items-center gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="w-8 h-8 rounded-full bg-blue-100 text-blue-700 font-bold text-sm flex items-center justify-center shrink-0">
                    {entry.position ?? "-"}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-slate-800 truncate">
                      {entry.name} 様
                      {badge && (
                        <Badge variant="outline" className={`ml-2 ${badge.className}`}>{badge.label}</Badge>
                      )}
                    </p>
                    <p className="text-xs text-slate-500">
                      {entry.dateLabel} ・ {timeLabel(entry)} ・ 担当: {entry.staffName ?? "どちらでもよい"}
                      {` ・ ${entry.phone}`}
                      {entry.hasLine ? " ・ LINE連携あり" : " ・ LINE未連携（電話連絡）"}
                      {entry.status === "notified" && deadline && ` ・ 返信期限 ${deadline}まで`}
                    </p>
                  </div>
                  {entry.status === "waiting" && (
                    <Button
                      size="sm"
                      className="bg-blue-600 hover:bg-blue-700 shrink-0"
                      onClick={() => handleNotify(entry)}
                      disabled={busyId === entry.id}
                    >
                      {busyId === entry.id
                        ? <Loader2 className="w-4 h-4 animate-spin" />
                        : <><BellRing className="w-4 h-4 mr-1" />空きを知らせる</>}
                    </Button>
                  )}
                  {(entry.status === "waiting" || entry.status === "notified") && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-red-500 hover:text-red-700 hover:bg-red-50 shrink-0"
                      onClick={() => handleCancel(entry)}
                      disabled={busyId === entry.id}
                      aria-label="取り消す"
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
