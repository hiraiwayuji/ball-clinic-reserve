"use client";

/**
 * 新キャンセル待ち（waitlist v2）の患者向け申し込み画面。
 * 本人がOKした画面案の再現:
 *   日付（待ち人数表示）→ 時間の幅は患者さんが決める → 担当（どちらでもよい可）
 *   → 順番・難しさ表示 → 名前・電話 → 完了画面（順番・10分ルール・取り消し）
 * フラグOFFの院では受付しない旨を表示する。
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import {
  cancelWaitlistEntryByToken,
  getWaitlistPublicInfo,
  submitWaitlistEntry,
  type WaitlistPublicInfo,
} from "@/app/actions/waitlist-v2";
import { isHardToGet, positionForNewEntry } from "@/lib/waitlist-v2";

const TIME_OPTIONS: string[] = [];
for (let h = 8; h <= 23; h++) {
  TIME_OPTIONS.push(`${h}:00`);
  if (h < 23) TIME_OPTIONS.push(`${h}:30`);
}

export default function WaitlistPage() {
  const [info, setInfo] = useState<WaitlistPublicInfo | null>(null);
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [date, setDate] = useState("");
  const [anytime, setAnytime] = useState(false);
  const [timeFrom, setTimeFrom] = useState("18:00");
  const [timeTo, setTimeTo] = useState("21:00");
  const [staffId, setStaffId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ token: string; position: number; hard: boolean; already: boolean } | null>(null);

  useEffect(() => {
    getWaitlistPublicInfo()
      .then((data) => {
        setInfo(data);
        if (data.dates[0]) setDate(data.dates[0].date);
      })
      .catch(() => setInfo({ enabled: false, clinicName: "", hardThreshold: 2, dates: [], staff: [] }));
  }, []);

  const selectedDate = useMemo(() => info?.dates.find((d) => d.date === date), [info, date]);
  const waitingCount = selectedDate?.waitingCount ?? 0;
  const position = positionForNewEntry(waitingCount);
  const hard = info ? isHardToGet(waitingCount, info.hardThreshold) : false;
  const staffName = staffId ? info?.staff.find((s) => s.id === staffId)?.name : null;
  const timeLabel = anytime ? "いつでも大丈夫" : `${timeFrom}〜${timeTo}の間なら大丈夫`;

  const handleSubmit = async () => {
    setError("");
    if (!name.trim()) { setError("お名前を入力してください。"); return; }
    if (phone.replace(/\D/g, "").length < 10) { setError("電話番号を正しく入力してください。"); return; }
    setSubmitting(true);
    try {
      const res = await submitWaitlistEntry({
        desiredDate: date,
        timeFrom: anytime ? null : timeFrom,
        timeTo: anytime ? null : timeTo,
        staffId,
        name,
        phone,
      });
      if (res.success) {
        setResult({ token: res.token, position: res.position, hard: res.hard, already: res.alreadyRegistered });
        setStep(3);
      } else {
        setError(res.error);
      }
    } catch {
      setError("通信エラーが発生しました。もう一度お試しください。");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!result) return;
    setSubmitting(true);
    try {
      const res = await cancelWaitlistEntryByToken(result.token);
      if (res.success) setStep(4);
      else setError(res.error ?? "取り消しに失敗しました。");
    } finally {
      setSubmitting(false);
    }
  };

  if (!info) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
      </div>
    );
  }

  if (!info.enabled) {
    return (
      <div className="min-h-screen bg-slate-50 px-4 py-12">
        <div className="max-w-md mx-auto bg-white border border-slate-200 rounded-2xl p-6 text-center space-y-3">
          <h1 className="text-xl font-bold text-slate-800">キャンセル待ち</h1>
          <p className="text-sm text-slate-600 leading-relaxed">
            {info.clinicName ? `${info.clinicName}では、` : ""}ただいまキャンセル待ちの受付をしていません。
            <br />お電話でご相談ください。
          </p>
          <Link href="/reserve" className="inline-block text-blue-600 font-bold text-sm underline underline-offset-4">
            予約画面へ
          </Link>
        </div>
      </div>
    );
  }

  const optionClass = (selected: boolean) =>
    `w-full rounded-xl border-2 px-3 py-3 text-[15px] text-center transition-colors ${
      selected ? "border-blue-600 bg-blue-50 font-bold text-slate-900" : "border-slate-200 bg-white text-slate-700"
    }`;

  return (
    <div className="min-h-screen bg-slate-50 px-4 py-8">
      <div className="max-w-md mx-auto space-y-4">
        {step === 1 && (
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <div>
              <p className="text-xs font-bold text-slate-400">キャンセル待ち ・ 1/2</p>
              <h1 className="text-xl font-bold text-slate-900 mt-1">空きが出たらお知らせします</h1>
              <p className="text-[13px] text-slate-500 leading-relaxed mt-1">
                来られる時間の幅は、あなたが決めてください。幅が広いほど入りやすくなります。
                必ず入れるお約束ではありません。
              </p>
            </div>

            <div>
              <h2 className="text-[15px] font-bold text-slate-800 mb-2">① いつの希望ですか？</h2>
              <div className="grid grid-cols-2 gap-2">
                {info.dates.map((d) => (
                  <button key={d.date} type="button" className={optionClass(date === d.date)} onClick={() => setDate(d.date)}>
                    {d.label}
                    <span className="block text-xs text-slate-400 font-normal mt-0.5">今 {d.waitingCount}人 待ち</span>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <h2 className="text-[15px] font-bold text-slate-800 mb-2">② 何時から何時までなら来られますか？</h2>
              <button type="button" className={`${optionClass(anytime)} text-left mb-2`} onClick={() => setAnytime(true)}>
                いつでも大丈夫
                <span className="block text-xs text-slate-400 font-normal mt-0.5">一番入りやすい</span>
              </button>
              <div className="flex items-center gap-2">
                <select
                  value={timeFrom}
                  onChange={(e) => { setTimeFrom(e.target.value); setAnytime(false); }}
                  className="flex-1 border-[1.5px] border-slate-300 rounded-xl px-3 py-3 text-base bg-white"
                  aria-label="開始時刻"
                >
                  {TIME_OPTIONS.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
                <span className="text-slate-500">〜</span>
                <select
                  value={timeTo}
                  onChange={(e) => { setTimeTo(e.target.value); setAnytime(false); }}
                  className="flex-1 border-[1.5px] border-slate-300 rounded-xl px-3 py-3 text-base bg-white"
                  aria-label="終了時刻"
                >
                  {TIME_OPTIONS.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <p className="text-xs text-slate-400 mt-1">例：仕事の後なら「18:00〜21:00」、午前中だけなら「12:00〜15:00」</p>
            </div>

            <div>
              <h2 className="text-[15px] font-bold text-slate-800 mb-2">③ 担当の希望は？</h2>
              <div className="space-y-2">
                <button type="button" className={`${optionClass(staffId === null)} text-left`} onClick={() => setStaffId(null)}>
                  どちらでもよい
                  <span className="block text-xs text-slate-400 font-normal mt-0.5">おすすめ・一番入りやすい</span>
                </button>
                {info.staff.map((s) => (
                  <button key={s.id} type="button" className={`${optionClass(staffId === s.id)} text-left`} onClick={() => setStaffId(s.id)}>
                    {s.name}
                  </button>
                ))}
              </div>
            </div>

            <div className={`rounded-xl border px-4 py-3 text-sm leading-relaxed ${hard ? "bg-amber-50 border-amber-300 text-amber-900" : "bg-emerald-50 border-emerald-300 text-emerald-900"}`}>
              この日は今 <b>{waitingCount}人</b> 待っています。申し込むと <b>{position}番目</b> です。
              {hard ? <><br /><b>今日は難しいかもしれません。</b>別の日だと入りやすいです。</> : <><br />空きが出ればお知らせします。</>}
            </div>
            <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-900">
              <b>空きの連絡が来たら10分以内にお返事ください。</b>
              <br />10分を過ぎると、権利は次の方へ移ります。
            </div>

            <button
              type="button"
              onClick={() => setStep(2)}
              disabled={!date}
              className="w-full py-4 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-[17px] font-bold"
            >
              この希望で進む
            </button>
          </div>
        )}

        {step === 2 && (
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <div>
              <p className="text-xs font-bold text-slate-400">キャンセル待ち ・ 2/2</p>
              <h1 className="text-xl font-bold text-slate-900 mt-1">お名前と電話番号</h1>
            </div>
            <div className={`rounded-xl border px-4 py-3 text-sm leading-relaxed ${hard ? "bg-amber-50 border-amber-300 text-amber-900" : "bg-emerald-50 border-emerald-300 text-emerald-900"}`}>
              {selectedDate?.label} ／ {timeLabel} ／ {staffName ?? "どちらでもよい"}
              <br />あなたは <b>{position}番目</b> です。{hard && <b>今日は難しいかもしれません。</b>}
            </div>
            <div>
              <label className="text-[15px] font-bold text-slate-800 block mb-2" htmlFor="waitlist-name">お名前</label>
              <input
                id="waitlist-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例：平岩 ゆうじ"
                className="w-full border-[1.5px] border-slate-300 rounded-xl px-3 py-3 text-base"
                autoComplete="name"
              />
            </div>
            <div>
              <label className="text-[15px] font-bold text-slate-800 block mb-2" htmlFor="waitlist-phone">電話番号</label>
              <input
                id="waitlist-phone"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="例：090-0000-0000"
                inputMode="tel"
                className="w-full border-[1.5px] border-slate-300 rounded-xl px-3 py-3 text-base"
                autoComplete="tel"
              />
            </div>
            <p className="text-[13px] text-slate-500 leading-relaxed">
              空きが出たらLINEかお電話でお知らせします。
              <b>10分以内</b>にお返事がない場合、権利は次の方へ移ります。
            </p>
            {error && <p className="text-sm font-bold text-red-600">{error}</p>}
            <button
              type="button"
              onClick={handleSubmit}
              disabled={submitting}
              className="w-full py-4 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-[17px] font-bold flex items-center justify-center gap-2"
            >
              {submitting && <Loader2 className="w-5 h-5 animate-spin" />}
              キャンセル待ちを申し込む
            </button>
            <button type="button" onClick={() => setStep(1)} className="w-full py-2 text-sm text-slate-400">
              希望を変える
            </button>
          </div>
        )}

        {step === 3 && result && (
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4 text-center">
            <div>
              <p className="text-xs font-bold text-slate-400">申し込み完了</p>
              <h1 className="text-xl font-bold text-slate-900 mt-1">キャンセル待ちを受け付けました</h1>
              {result.already && (
                <p className="text-[13px] text-slate-500 mt-1">すでに申し込み済みでしたので、そのままお待ちください。</p>
              )}
            </div>
            <p className="text-4xl font-extrabold text-slate-900">{result.position}番目</p>
            <p className="text-sm text-slate-500">
              {selectedDate?.label} ／ {timeLabel}
              <br />担当：{staffName ?? "どちらでもよい"}
            </p>
            <div className={`rounded-xl border px-4 py-3 text-sm leading-relaxed text-left ${result.hard ? "bg-amber-50 border-amber-300 text-amber-900" : "bg-emerald-50 border-emerald-300 text-emerald-900"}`}>
              {result.hard
                ? <>前に{info.hardThreshold}人以上待っているため、<b>今日は難しいかもしれません。</b>空きが出た場合のみお知らせします。</>
                : <>空きが出たら順番にお知らせします。</>}
              <br /><b>連絡が来たら10分以内にお返事ください。</b>過ぎると権利は次の方へ移ります。
            </div>
            <p className="text-[13px] text-slate-500">
              下のリンクをブックマークしておくと、後からでも確認・取り消しができます。
              <br />
              <Link href={`/waitlist/${result.token}`} className="text-blue-600 font-bold underline underline-offset-4 break-all">
                確認・取り消しページを開く
              </Link>
            </p>
            {error && <p className="text-sm font-bold text-red-600">{error}</p>}
            <button
              type="button"
              onClick={handleCancel}
              disabled={submitting}
              className="w-full py-3.5 rounded-xl border-2 border-red-400 bg-white text-red-600 text-base font-bold disabled:opacity-50"
            >
              キャンセル待ちを取り消す
            </button>
          </div>
        )}

        {step === 4 && (
          <div className="bg-white border border-slate-200 rounded-2xl p-6 text-center space-y-3">
            <h1 className="text-xl font-bold text-slate-900">取り消しました</h1>
            <p className="text-sm text-slate-500 leading-relaxed">
              キャンセル待ちは取り消されました。
              <br />また必要なときはいつでも申し込んでください。
            </p>
            <Link href="/reserve" className="inline-block text-blue-600 font-bold text-sm underline underline-offset-4">
              予約画面へ
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
