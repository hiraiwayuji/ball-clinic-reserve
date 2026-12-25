"use client";

import { useState, useEffect, useRef, Suspense } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { format, parse, isValid } from "date-fns";
import { ja } from "date-fns/locale";
import { CalendarIcon, ArrowLeft, CheckCircle2, Phone, MapPin, MessageCircle, X } from "lucide-react";

import { createClient } from "@/lib/supabase/client";
import { createReservation, getDailyAvailability, getAutoCourseSelection } from "@/app/actions/reserve";
import { getClinicHolidays, type ClinicHoliday } from "@/app/actions/holidays";
import { getActiveCourses, getActiveStaff, getActiveRooms, getCourseRequiredStaffSchedule, getPublicStaffSchedules, type ReservationCourse, type ReservationStaff, type ReservationRoom } from "@/app/actions/courses";
import { isStaffAvailableOn, filterSlotsByStaffSchedule, type StaffSchedule } from "@/lib/staff-availability";
import { useSearchParams } from "next/navigation";
import { getTimeSlots, getTimeSlotsForDate, isDateWithinAllowedRange, isTimeSlotWithinTwoHours, isTodayJST, formatScheduleHoursLines, formatScheduleClosedDays } from "@/lib/time-slots";
import { useSpecialDays, findSpecialDay } from "@/lib/use-special-days";
import { useClinicSlotDuration } from "@/lib/use-clinic-slot-duration";
import { useClinicSchedule } from "@/lib/use-clinic-schedule";
import { useClinicPatientCanPickStaff } from "@/lib/use-clinic-patient-staff";
import { courseShortPrice } from "@/lib/course-price";
import { normalizePhone } from "@/lib/phone";
import { toast } from "sonner";
import { CLINIC_CONFIG } from "@/lib/clinic-config";
import ReserveLandingPage from "./ReserveLandingPage";
import { isSameNameAs } from "@/lib/booking-customer";
import LineLinkGate from "@/components/reserve/LineLinkGate";
import { getPublicClinicSettings } from "@/app/actions/publicSettings";
import { getPublicClinicHours } from "@/app/actions/settings";
import ClinicWordmark from "@/components/ClinicWordmark";
import type { LinkedCustomer } from "@/lib/line-links";

const SELECTED_CUSTOMER_KEY = "ballClinic_selectedCustomerId";
const FAMILY_LIST_KEY = "ballClinic_familyList";
// 初めての方をアンケートへ送る際、選んだ日時・お名前・電話を退避するキー。
// アンケート完了後にこの内容で仮予約を確定し、「もう一度日程選び」をさせない。
const PENDING_BOOKING_KEY = "ballClinic_pendingBooking";

// 「友だち追加」用 URL は /R/ti/p/ 形式。/ti/p/ だけだと既に友だちでないと開けず
// 「LINEの友だちではないユーザー」エラーになる
const LINE_URL = process.env.NEXT_PUBLIC_LINE_OFFICIAL_ACCOUNT_URL ?? "https://line.me/R/ti/p/%40shc8761q";

function ReserveContent() {
  const slotMinutes = useClinicSlotDuration();
  const schedule = useClinicSchedule();
  const specialDays = useSpecialDays();
  // 患者が担当を選べる院か。false（からだ等）は指名ボタンを出さず、メニューの担当固定に任せる。
  const canPickStaff = useClinicPatientCanPickStaff();
  const searchParams = useSearchParams();
  const initialDateStr = searchParams.get("date");
  const initialTime = searchParams.get("time");
  const initialCourseId = searchParams.get("courseId");

  const initialDate = initialDateStr ? (() => {
    const parsed = parse(initialDateStr, "yyyy-MM-dd", new Date());
    return isValid(parsed) ? parsed : undefined;
  })() : undefined;

  const [date, setDate] = useState<Date | undefined>(undefined);

  useEffect(() => {
    if (initialDate) setDate(initialDate);
  }, []);

  const [time, setTime] = useState<string>(initialTime || "");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [visitType, setVisitType] = useState<string>("");
  const [lineRegistered, setLineRegistered] = useState(false);
  const [bookedTimes, setBookedTimes] = useState<string[]>([]);
  const [courses, setCourses] = useState<ReservationCourse[]>([]);
  const [staffList, setStaffList] = useState<ReservationStaff[]>([]);
  const [rooms, setRooms] = useState<ReservationRoom[]>([]);
  const [selectedCourseId, setSelectedCourseId] = useState<string>("");
  // コースが決まっている間は一覧を出さず確認カードだけ表示する（長い一覧で迷わせない）。
  // 「他のメニューを見る」を押したときだけ一覧を開く。
  const [courseListOpen, setCourseListOpen] = useState<boolean>(false);
  const [selectedStaffId, setSelectedStaffId] = useState<string>("");
  const [selectedRoomId, setSelectedRoomId] = useState<string>("");
  // 「水素を追加」：施術の直後30分に水素予約も入れる（ボールのみ・水素コースがある院で表示）
  const [addHydrogen, setAddHydrogen] = useState(false);
  // 完了画面で「水素も追加できたか」を表示するための結果
  const [hydrogenResult, setHydrogenResult] = useState<{ added: boolean; time: string | null; error: string | null } | null>(null);
  // 「ヘッドスパを追加」：実費施術の直後にヘッドスパ(¥2000セット)を入れる
  const [addHeadspa, setAddHeadspa] = useState(false);
  const [headspaResult, setHeadspaResult] = useState<{ added: boolean; time: string | null; error: string | null } | null>(null);
  // 汎用「追加メニュー」（is_bookable_addon のコース。からだの鍼など）。施術の直後に続けて予約する。
  const [selectedAddonIds, setSelectedAddonIds] = useState<string[]>([]);
  const [addonResults, setAddonResults] = useState<{ name: string; added: boolean; time: string | null; error: string | null }[] | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [isWaitingResult, setIsWaitingResult] = useState(false);
  const [requiresQuestionnaire, setRequiresQuestionnaire] = useState(false);
  // 電話番号は登録があるが名前が違う → 「本人（書き方違い）／家族の別の方」を選んでもらう
  const [identityConfirm, setIdentityConfirm] = useState(false);
  // 「ご家族の別の方です」を選んでアンケートへ進んだ（アンケート案内の文言を変える）
  const [questionnaireForFamily, setQuestionnaireForFamily] = useState(false);
  // 予約完了後の「LINE連携のお願い」ポップアップ（アンケート済み・LINE未連携の人向け）
  const [showLineLinkPopup, setShowLineLinkPopup] = useState(false);
  const [lineLinkPhone4, setLineLinkPhone4] = useState<string | null>(null);
  // LINE連携必須ゲート（require_line_link が ON の院）。連携確認後に同じ内容で自動再送信する
  const [lineGateInfo, setLineGateInfo] = useState<{ phone4: string | null } | null>(null);
  // 同じ日の重複（ブロック → LINE 誘導）
  const [duplicateSameDay, setDuplicateSameDay] = useState(false);
  // 別の日の重複（警告 → 本人が院に確認済みなら続行）。値は既存予約の日時表示
  const [duplicateOtherDay, setDuplicateOtherDay] = useState<string | null>(null);
  // 別日重複の確認後に再送信するための FormData 退避
  const pendingFormData = useRef<FormData | null>(null);
  // アンケート誘導ボックスへ自動スクロールするための ref（初めての方の戸惑い防止）
  const questionnaireBoxRef = useRef<HTMLDivElement | null>(null);
  const identityBoxRef = useRef<HTMLDivElement | null>(null);
  const [clinicHolidays, setClinicHolidays] = useState<ClinicHoliday[]>([]);
  // LINE 経由で選択された家族 customer（あれば name/phone をプリフィル + customerId を送信）
  const [selectedFamilyMember, setSelectedFamilyMember] = useState<LinkedCustomer | null>(null);
  // LINEで紐づいた家族（例: 兄）を選んだまま、お名前欄を別の名前（弟）に書き換えたら家族選択は使わない。
  // サーバー側（resolveBookingCustomer）も同じ判定で弾くが、画面の「〇〇さんでご予約します」表示も合わせる。
  const familyMemberInUse =
    selectedFamilyMember && isSameNameAs(selectedFamilyMember, name) ? selectedFamilyMember : null;
  // 予約フロー：datetime_first (既存) / menu_first (からだ等の治療院系UX)
  const [reserveFlow, setReserveFlow] = useState<"datetime_first" | "menu_first">("datetime_first");
  // メニュー自動選択（高校生以下=保険施術 / 大人=部分施術）の案内文。一度だけ試す。
  const autoCourseTriedRef = useRef(false);
  const [autoCourseNote, setAutoCourseNote] = useState<string | null>(null);
  // 担当固定コース（さみ整体など）。選ぶとそのスタッフの出勤日だけ予約可・担当を自動設定。
  const [requiredStaff, setRequiredStaff] = useState<{ staffId: string; staffName: string; schedule: StaffSchedule } | null>(null);
  // 出勤日制スタッフ（さみ・ヘッドスパ等）の出勤スケジュール。
  // 選択日に出勤していないスタッフは指名欄に出さない（休みの担当を選べてしまう事故防止）。
  const [staffSchedules, setStaffSchedules] = useState<Record<string, StaffSchedule>>({});

  // 営業時間・休診日（DB＝院ごと。ハードコード禁止）
  const [hoursLines, setHoursLines] = useState<string[]>([]);
  const [hoursClosed, setHoursClosed] = useState<string>("");

  useEffect(() => {
    getPublicClinicSettings().then(s => {
      if (s?.public_reserve_flow === "menu_first") setReserveFlow("menu_first");
    });
    getPublicClinicHours().then(h => {
      // DB の自由記入（hours_lines / hours_closed）を優先。未設定の場合の表示は
      // 描画時に院の実営業時間（schedule）から自動生成する（ボール既定にはしない）。
      setHoursLines(h?.hours_lines ?? []);
      setHoursClosed(h?.hours_closed ?? "");
    }).catch(() => {});
  }, []);

  useEffect(() => {
    getClinicHolidays().then(setClinicHolidays);
    getActiveCourses().then(list => {
      setCourses(list);
      // ?courseId=xxx で来た場合、該当コースを初期選択
      // ただし実費アドオン（is_bookable_addon）は単体では主メニューにできないので除外
      if (initialCourseId) {
        const target = list.find(c => c.id === initialCourseId);
        if (target && !target.is_bookable_addon) {
          setSelectedCourseId(initialCourseId);
        }
      }
    });
    getActiveStaff().then(setStaffList);
    getActiveRooms().then(setRooms);
    getPublicStaffSchedules().then(setStaffSchedules).catch(() => setStaffSchedules({}));

    // 家族選択がある場合は customer 情報を優先プリフィル
    let appliedFamily = false;
    try {
      const familyJson = localStorage.getItem(FAMILY_LIST_KEY);
      const selectedId = localStorage.getItem(SELECTED_CUSTOMER_KEY);
      if (familyJson && selectedId) {
        const list: LinkedCustomer[] = JSON.parse(familyJson);
        const member = list.find((c) => c.customer_id === selectedId);
        if (member) {
          setSelectedFamilyMember(member);
          setName(member.display_name ?? member.name);
          if (member.phone) setPhone(member.phone);
          setVisitType("return");
          appliedFamily = true;
        }
      }
    } catch {}

    if (!appliedFamily) {
      const savedName = localStorage.getItem("ballClinic_savedName");
      const savedPhone = localStorage.getItem("ballClinic_savedPhone");
      if (savedName) setName(savedName);
      if (savedPhone) setPhone(savedPhone);
      if (savedName && savedPhone) setVisitType("return");
    }
  }, [initialCourseId]);

  useEffect(() => {
    // メニュー未選択では空き状況を取得しない（サーバ側も fail-closed で全枠ふさがりを返す）
    if (date && selectedCourseId) {
      const fetchAvailability = async () => {
        const dateStr = format(date, "yyyy-MM-dd");
        const times = await getDailyAvailability(dateStr, selectedCourseId);
        setBookedTimes(times);
      };
      fetchAvailability();
    } else {
      setBookedTimes([]);
    }
  }, [date, selectedCourseId]);

  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel("reserve-form-realtime")
      .on("postgres_changes", { event: "*", schema: "public", table: "appointments" }, () => {
        if (date && selectedCourseId) {
          const dateStr = format(date, "yyyy-MM-dd");
          getDailyAvailability(dateStr, selectedCourseId).then(setBookedTimes);
        }
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [date, selectedCourseId]);

  // 患者情報があればメニューを自動選択（高校生以下=保険施術 / 大人=部分施術）。
  // 患者情報が無い・特定できない場合は自動選択せず、メニュー選択必須のまま。
  useEffect(() => {
    if (autoCourseTriedRef.current) return;
    if (initialCourseId || selectedCourseId || courses.length === 0) return;
    let input: { customerId?: string; name?: string | null; phone?: string | null } | null = null;
    if (selectedFamilyMember) {
      input = { customerId: selectedFamilyMember.customer_id };
    } else {
      try {
        const savedName = localStorage.getItem("ballClinic_savedName");
        const savedPhone = localStorage.getItem("ballClinic_savedPhone");
        if (savedName || savedPhone) input = { name: savedName, phone: savedPhone };
      } catch {}
    }
    if (!input) return;
    autoCourseTriedRef.current = true;
    let cancelled = false;
    getAutoCourseSelection(input)
      .then((auto) => {
        if (cancelled || !auto) return;
        setSelectedCourseId((prev) => prev || auto.courseId);
        setAutoCourseNote(
          `ご登録情報にあわせて「${auto.courseName}」を自動選択しました。違う場合は他のメニューをお選びください。`,
        );
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [courses, selectedFamilyMember, initialCourseId, selectedCourseId]);

  // 担当固定コース（さみ整体など）を選んだら、そのスタッフの出勤日スケジュールを取得し
  // 担当を自動でそのスタッフに設定する。固定でないコースなら解除。
  useEffect(() => {
    if (!selectedCourseId) { setRequiredStaff(null); return; }
    let cancelled = false;
    getCourseRequiredStaffSchedule(selectedCourseId)
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setRequiredStaff({ staffId: res.staffId, staffName: res.staffName, schedule: { weekdays: res.weekdays, dates: res.dates, defaultStart: res.defaultStart, defaultEnd: res.defaultEnd, breakStart: res.breakStart, breakEnd: res.breakEnd, restrictDays: res.restrictDays, weekly: res.weekly, bookingUntil: res.bookingUntil, dateBreaks: res.dateBreaks } });
          setSelectedStaffId(res.staffId);
        } else {
          setRequiredStaff(null);
          // 担当固定でないメニューは初期選択をボールに戻す（2026-12-21 ぼーるくん指示）。
          // 前に選んださみ等の担当が残らないようにする。選び直しは自由。
          setSelectedStaffId((prev) => {
            const ball = staffList.find((s) => s.name === "ボール");
            return ball ? ball.id : prev;
          });
        }
      })
      .catch(() => { if (!cancelled) setRequiredStaff(null); });
    return () => { cancelled = true; };
  }, [selectedCourseId, staffList]);

  // 担当固定コースで、選択済みの日付がそのスタッフの出勤日でなくなったら日時をクリア（選び直し）
  useEffect(() => {
    if (requiredStaff && date && !isStaffAvailableOn(date, requiredStaff.schedule)) {
      setDate(undefined);
      setTime("");
    }
  }, [requiredStaff, date]);

  // メニューを変えたら「追加メニュー」の選択はリセット（前のメニューの追加が残らないように）
  useEffect(() => { setSelectedAddonIds([]); }, [selectedCourseId]);

  // 指名済みスタッフが選択日に出勤していなければ指名を解除（休みの担当を指名したままにしない）
  useEffect(() => {
    if (!selectedStaffId || requiredStaff) return;
    const sch = staffSchedules[selectedStaffId];
    if (sch && date && !isStaffAvailableOn(date, sch)) {
      setSelectedStaffId("");
    }
  }, [date, staffSchedules, selectedStaffId, requiredStaff]);

  // アンケートが必要になったら、その案内まで自動でスクロールして気づいてもらう
  useEffect(() => {
    if (requiresQuestionnaire && questionnaireBoxRef.current) {
      questionnaireBoxRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [requiresQuestionnaire]);

  // 「本人／ご家族」の確認が出たら、そこまでスクロールして気づいてもらう
  useEffect(() => {
    if (identityConfirm && identityBoxRef.current) {
      identityBoxRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [identityConfirm]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!date || !time) return;

    // メニュー必須（サーバ側でも二重チェックしているが、フロントでも先に止める）
    if (courses.length > 0 && !selectedCourseId) {
      toast.error("施術メニューを選択してください");
      return;
    }

    if (!name.trim()) {
      toast.error("お名前を入力してください");
      return;
    }

    if (visitType === "new" && !phone) {
      toast.error("初診の場合は電話番号の入力が必要です");
      return;
    }

    // 担当固定（さみ・ヘッドスパ等）または指名スタッフの「出勤時間」内だけに絞る
    const activeStaffSchedule = requiredStaff?.schedule ?? (selectedStaffId ? staffSchedules[selectedStaffId] : undefined);
    const submitDateStr = format(date, "yyyy-MM-dd");
    const submitSpecial = findSpecialDay(specialDays, submitDateStr);
    const availableSlots = filterSlotsByStaffSchedule(getTimeSlotsForDate(date, submitDateStr, { slotMinutes, schedule, special: submitSpecial }), date, activeStaffSchedule);
    if (!availableSlots.includes(time)) {
      toast.error("選択された時間は予約できません。別の時間を選択してください");
      return;
    }

    // 再送信に備えて前回の警告表示はリセット
    setRequiresQuestionnaire(false);
    setIdentityConfirm(false);
    setQuestionnaireForFamily(false);
    setDuplicateSameDay(false);
    setDuplicateOtherDay(null);

    setIsSubmitting(true);
    try {
      const formData = new FormData(e.currentTarget);
      formData.append("date", format(date, "yyyy-MM-dd"));
      formData.append("time", time);
      formData.append("visitType", visitType);
      formData.append("isWaitlistIntent", bookedTimes.includes(time).toString());
      formData.append("phone", phone || localStorage.getItem("ballClinic_savedPhone") || "");
      if (selectedCourseId) {
        const course = courses.find(c => c.id === selectedCourseId);
        if (course) {
          formData.append("courseId", course.id);
          formData.append("courseName", course.name);
          formData.append("courseDurationMinutes", course.duration_minutes.toString());
        }
      }
      // 「水素を追加」ON のときだけ送信（水素コースが存在し、施術が水素自体でない場合）
      {
        const waterCourse = courses.find(c => c.name === "水素");
        if (addHydrogen && waterCourse && selectedCourseId && selectedCourseId !== waterCourse.id) {
          formData.append("addHydrogen", "true");
        }
      }
      // 「ヘッドスパを追加」ON のときだけ送信（実費施術を選んでいる場合）
      {
        const selCourse = courses.find(c => c.id === selectedCourseId);
        if (addHeadspa && selCourse?.name === "実費施術（小中高）") {
          formData.append("addHeadspa", "true");
        }
      }
      // 汎用「追加メニュー」（is_bookable_addon。からだの鍼など）
      if (selectedAddonIds.length > 0) {
        formData.append("addonCourseIds", selectedAddonIds.join(","));
      }
      if (selectedStaffId) {
        const staff = staffList.find(s => s.id === selectedStaffId);
        if (staff) {
          formData.append("staffId", staff.id);
          formData.append("staffName", staff.name);
        }
      }
      if (selectedRoomId) {
        const room = rooms.find(r => r.id === selectedRoomId);
        if (room) {
          formData.append("roomId", room.id);
          formData.append("roomName", room.name);
        }
      }
      if (familyMemberInUse) {
        formData.append("customerId", familyMemberInUse.customer_id);
      }

      await runReservation(formData);
    } catch (error) {
      toast.error("送信エラーが発生しました。しばらく経ってから再度お試しください");
    } finally {
      setIsSubmitting(false);
    }
  };

  // 初めての方 → アンケートへ。選んだ日時・お名前・電話・コース等を退避して
  // アンケート完了後にそのまま仮予約を確定できるようにする（再度の日程選びを無くす）。
  const startQuestionnaireFlow = () => {
    try {
      const course = courses.find((c) => c.id === selectedCourseId);
      const staff = staffList.find((s) => s.id === selectedStaffId);
      const room = rooms.find((rm) => rm.id === selectedRoomId);
      const booking = {
        date: date ? format(date, "yyyy-MM-dd") : "",
        time,
        visitType,
        name,
        phone,
        isWaitlistIntent: bookedTimes.includes(time),
        courseId: course?.id ?? "",
        courseName: course?.name ?? "",
        courseDurationMinutes: course?.duration_minutes ?? null,
        staffId: staff?.id ?? "",
        staffName: staff?.name ?? "",
        roomId: room?.id ?? "",
        roomName: room?.name ?? "",
        addonCourseIds: selectedAddonIds,
      };
      sessionStorage.setItem(PENDING_BOOKING_KEY, JSON.stringify(booking));
    } catch {}

    setRequiresQuestionnaire(true);
  };

  // createReservation を実行し、結果に応じて成功 / アンケート / 重複警告を振り分ける
  const runReservation = async (formData: FormData) => {
    const result = await createReservation(formData);

    if (result.success) {
      localStorage.setItem("ballClinic_savedName", name);
      if (phone) localStorage.setItem("ballClinic_savedPhone", phone);
      setIsWaitingResult(result.isWaiting || false);
      {
        const rh = result as any;
        if (rh.hydrogenAdded || rh.hydrogenError) {
          setHydrogenResult({ added: !!rh.hydrogenAdded, time: rh.hydrogenTime ?? null, error: rh.hydrogenError ?? null });
        } else {
          setHydrogenResult(null);
        }
        if (rh.headspaAdded || rh.headspaError) {
          setHeadspaResult({ added: !!rh.headspaAdded, time: rh.headspaTime ?? null, error: rh.headspaError ?? null });
        } else {
          setHeadspaResult(null);
        }
        setAddonResults(Array.isArray(rh.addonResults) && rh.addonResults.length > 0 ? rh.addonResults : null);
      }
      setIsSuccess(true);
      // LINE未連携の人には、完了後に「下4桁を送って連携してください」ポップアップを出す
      const r2 = result as any;
      if (r2.lineLinked === false) {
        // 登録電話の下4桁（無ければ今回入力の下4桁でフォールバック）
        const digits = normalizePhone(phone);
        setLineLinkPhone4(r2.phoneLast4 || (digits.length >= 4 ? digits.slice(-4) : null));
        setShowLineLinkPopup(true);
      }
      return;
    }

    const r = result as any;
    if (r.needsIdentityConfirm) {
      // 兄弟・親子で同じ電話番号を使っている場合など。本人か家族かを選んでもらってから進める
      pendingFormData.current = formData;
      setIdentityConfirm(true);
    } else if (r.requiresQuestionnaire) {
      startQuestionnaireFlow();
    } else if (r.requiresLineLink) {
      // LINE連携必須の院で未連携 → 連携ゲートを表示。連携確認後に同じ内容で再送信する
      pendingFormData.current = formData;
      const digits = normalizePhone(phone);
      setLineGateInfo({ phone4: r.phoneLast4 || (digits.length >= 4 ? digits.slice(-4) : null) });
    } else if (r.duplicate === "sameday") {
      // 同じ日の重複 → ブロックして LINE へ誘導
      setDuplicateSameDay(true);
    } else if (r.duplicate === "otherday") {
      // 別の日の重複 → 確認後に再送信できるよう FormData を退避
      pendingFormData.current = formData;
      setDuplicateOtherDay(r.existingInfo || "別の日");
    } else {
      toast.error(result.error || "エラーが発生しました");
    }
  };

  // 「電話は同じ・名前が違う」への回答
  const handleIdentityAnswer = async (answer: "self" | "family") => {
    setIdentityConfirm(false);
    if (answer === "family") {
      // ごきょうだい等 → 初めての方としてアンケートへ（新しいカルテを作る）
      setQuestionnaireForFamily(true);
      startQuestionnaireFlow();
      return;
    }
    const fd = pendingFormData.current;
    if (!fd) return;
    fd.set("confirmedSamePerson", "true");
    setIsSubmitting(true);
    try {
      await runReservation(fd);
    } catch {
      toast.error("送信エラーが発生しました。しばらく経ってから再度お試しください");
    } finally {
      setIsSubmitting(false);
    }
  };

  // 「院に確認済み」として別日重複の予約を続行する
  const handleConfirmOtherDay = async () => {
    const fd = pendingFormData.current;
    if (!fd) return;
    fd.set("confirmedExisting", "true");
    setDuplicateOtherDay(null);
    setIsSubmitting(true);
    try {
      await runReservation(fd);
    } catch {
      toast.error("送信エラーが発生しました。しばらく経ってから再度お試しください");
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isSuccess) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-indigo-900 via-blue-900 to-slate-900 flex flex-col items-center justify-center p-4">
        <div className="max-w-lg w-full bg-white/10 backdrop-blur-xl p-8 md:p-10 rounded-[2.5rem] shadow-2xl border border-white/20 text-center">
          <div className="mb-6 flex flex-col items-center gap-4">
            <ClinicWordmark sizeClassName="w-40 h-16" />
            <div className="w-20 h-20 bg-emerald-500 rounded-full flex items-center justify-center shadow-lg shadow-emerald-500/40">
              <CheckCircle2 className="w-12 h-12 text-white" />
            </div>
          </div>
          <h1 className="text-3xl font-extrabold text-white mb-2">
            {isWaitingResult ? "キャンセル待ち受付完了" : "仮予約を受け付けました"}
          </h1>
          {isWaitingResult ? (
            <p className="text-blue-200 text-sm mb-6">院長がLINEにて内容を確認後、予約確定のご連絡をいたします。</p>
          ) : (
            /* 仮予約→確定の流れ：いまどこまで進んだかをひと目で */
            <div className="mb-6 mx-auto max-w-sm rounded-2xl bg-white/5 border border-white/10 p-4 text-left space-y-2.5">
              <p className="flex items-start gap-2 text-sm text-emerald-300 font-bold">
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
                ご希望の日時をお預かりしました（仮予約）
              </p>
              <p className="flex items-start gap-2 text-sm text-blue-100/80">
                <span className="w-4 text-center shrink-0">⏳</span>
                院長が内容を確認します
              </p>
              <p className="flex items-start gap-2 text-sm text-blue-100/80">
                <span className="w-4 text-center shrink-0">📱</span>
                LINEで「予約確定」のご連絡が届いたら完了です
              </p>
            </div>
          )}
          {hydrogenResult && (
            hydrogenResult.added ? (
              <div className="mb-6 mx-auto max-w-sm rounded-2xl bg-cyan-500/15 border border-cyan-400/30 px-4 py-3 text-cyan-100 text-sm font-bold">
                💧 水素も追加しました{hydrogenResult.time ? `（${hydrogenResult.time}〜・施術の直後）` : ""}
              </div>
            ) : (
              <div className="mb-6 mx-auto max-w-sm rounded-2xl bg-amber-500/15 border border-amber-400/30 px-4 py-3 text-amber-100 text-sm font-bold">
                ⚠️ {hydrogenResult.error ?? "水素は追加できませんでした。"}<br />施術のご予約は受け付けています。
              </div>
            )
          )}
          {headspaResult && (
            headspaResult.added ? (
              <div className="mb-6 mx-auto max-w-sm rounded-2xl bg-violet-500/15 border border-violet-400/30 px-4 py-3 text-violet-100 text-sm font-bold">
                💆 ヘッドスパも追加しました{headspaResult.time ? `（${headspaResult.time}〜・¥2,000セット）` : ""}
              </div>
            ) : (
              <div className="mb-6 mx-auto max-w-sm rounded-2xl bg-amber-500/15 border border-amber-400/30 px-4 py-3 text-amber-100 text-sm font-bold">
                ⚠️ {headspaResult.error ?? "ヘッドスパは追加できませんでした。"}<br />施術のご予約は受け付けています。
              </div>
            )
          )}
          {addonResults && addonResults.map((ar, i) => (
            ar.added ? (
              <div key={i} className="mb-6 mx-auto max-w-sm rounded-2xl bg-emerald-500/15 border border-emerald-400/30 px-4 py-3 text-emerald-100 text-sm font-bold">
                ✅ {ar.name}も追加しました{ar.time ? `（${ar.time}〜・施術の直後）` : ""}
              </div>
            ) : (
              <div key={i} className="mb-6 mx-auto max-w-sm rounded-2xl bg-amber-500/15 border border-amber-400/30 px-4 py-3 text-amber-100 text-sm font-bold">
                ⚠️ {ar.name}は{ar.error ?? "追加できませんでした"}。<br />施術のご予約は受け付けています。
              </div>
            )
          ))}
          <div className="h-1 w-20 bg-emerald-500 mx-auto mb-6 rounded-full" />
          <div className="bg-white/5 border border-white/10 p-6 rounded-3xl mb-6 text-left space-y-3">
            <p className="text-white font-bold text-center mb-4 flex items-center justify-center gap-2">
              <MessageCircle className="w-5 h-5 text-green-400" />
              LINEで予約を完了する
            </p>
            <p className="text-blue-100/70 text-sm text-center">以下のボタンから{CLINIC_CONFIG.nameShort}のLINEを友だち追加して、予約内容をお伝えください。</p>
            <a
              href={LINE_URL}
              target="_blank"
              rel="noreferrer"
              className="mt-4 inline-flex w-full items-center justify-center bg-[#06C755] hover:bg-[#05b34c] text-white font-bold py-5 px-4 rounded-2xl transition-all shadow-xl shadow-[#06C755]/20 gap-2"
            >
              <MessageCircle className="w-5 h-5" />
              LINEで予約を確定する
            </a>
          </div>
          <Link href="/" className="text-blue-300 hover:text-white transition-colors text-sm font-medium inline-flex items-center gap-1">
            <ArrowLeft className="w-4 h-4" />
            トップページへ戻る
          </Link>
        </div>

        {/* LINE未連携の方へ：下4桁送信で紐付けをお願いするポップアップ */}
        {showLineLinkPopup && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onClick={() => setShowLineLinkPopup(false)}
          >
            <div
              className="relative w-full max-w-sm bg-white rounded-3xl shadow-2xl p-6 text-center"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                onClick={() => setShowLineLinkPopup(false)}
                className="absolute top-3 right-3 w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-500"
                aria-label="閉じる"
              >
                <X className="w-4 h-4" />
              </button>
              <div className="w-14 h-14 bg-[#06C755] rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg shadow-[#06C755]/30">
                <MessageCircle className="w-8 h-8 text-white" />
              </div>
              <h2 className="text-lg font-extrabold text-slate-800 mb-2">
                LINE連携のお願い
              </h2>
              <p className="text-sm text-slate-600 leading-relaxed mb-4">
                LINEと連携すると、次回からアンケート不要で<br />
                かんたんに予約できます。<br />
                {CLINIC_CONFIG.nameShort}のLINEを友だち追加し、<br />
                トークで<strong>電話番号の下4桁</strong>を送ってください。
              </p>

              {lineLinkPhone4 ? (
                <div className="bg-slate-50 border border-slate-200 rounded-2xl px-4 py-3 mb-4">
                  <p className="text-[11px] text-slate-500 mb-1">LINEに送る番号</p>
                  <p className="text-3xl font-mono font-black tracking-[0.3em] text-slate-800">{lineLinkPhone4}</p>
                </div>
              ) : (
                <div className="bg-slate-50 border border-slate-200 rounded-2xl px-4 py-3 mb-4">
                  <p className="text-xs text-slate-600">ご登録のお電話番号の<strong>下4桁</strong>をトークで送ってください。</p>
                </div>
              )}

              <a
                href={LINE_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex w-full items-center justify-center bg-[#06C755] hover:bg-[#05b34c] text-white font-bold py-4 px-4 rounded-2xl transition-all shadow-lg shadow-[#06C755]/20 gap-2"
              >
                <MessageCircle className="w-5 h-5" />
                LINEを開いて下4桁を送る
              </a>
              <button
                onClick={() => setShowLineLinkPopup(false)}
                className="mt-3 text-xs text-slate-400 hover:text-slate-600"
              >
                あとで連携する
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // LINE連携必須ゲート：連携が確認できたら同じ内容で自動再送信 → 完了画面へ
  if (lineGateInfo) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-indigo-900 via-blue-900 to-slate-900 flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-sm mb-4 flex justify-center">
          <ClinicWordmark sizeClassName="w-36 h-14" />
        </div>
        <LineLinkGate
          phone4={lineGateInfo.phone4}
          name={name}
          phone={phone}
          confirmedSamePerson={pendingFormData.current?.get("confirmedSamePerson") === "true"}
          actionLabel="仮予約"
          onLinked={async () => {
            const fd = pendingFormData.current;
            setLineGateInfo(null);
            if (!fd) return;
            setIsSubmitting(true);
            try {
              await runReservation(fd);
            } catch {
              toast.error("送信エラーが発生しました。しばらく経ってから再度お試しください");
            } finally {
              setIsSubmitting(false);
            }
          }}
        />
      </div>
    );
  }

  if (!date || !time) {
    return <ReserveLandingPage />;
  }

  // ── 進捗ステップの計算（「今どこ／終わってる・終わってない」を見せる） ──
  const dateDone = !!date && !!time;
  const menuDone = !!selectedCourseId;
  const customerDone = !!visitType && !!name.trim() && (visitType !== "new" || !!phone);
  const steps = reserveFlow === "menu_first"
    ? [
        { label: "メニュー", done: menuDone },
        { label: "日時", done: dateDone },
        { label: "お客様情報", done: customerDone },
        { label: "申し込み", done: false },
      ]
    : [
        { label: "日時", done: dateDone },
        { label: "お客様情報", done: customerDone },
        { label: "申し込み", done: false },
      ];
  // 「今いるステップ」= 最初の未完了。すべて完了なら最後（申し込み）を指す。
  const currentStepIndex = (() => {
    const i = steps.findIndex((s) => !s.done);
    return i === -1 ? steps.length - 1 : i;
  })();

  // 指名欄に出すスタッフ：出勤日制（さみ・ヘッドスパ等）は選択日に出勤している人だけ。
  // 休みの担当を選べてしまうと「指名したのに受けられない」事故になるため表示自体しない。
  const visibleStaff = staffList.filter((s) => {
    const sch = staffSchedules[s.id];
    if (!sch || !date) return true;
    return isStaffAvailableOn(date, sch);
  });
  const restingStaffNames = staffList
    .filter((s) => !visibleStaff.some((v) => v.id === s.id))
    .map((s) => s.name);

  // 申し込みボタンの「あと何が足りないか」（日時はこの画面では必ず選択済み）
  const missingFields: string[] = [];
  if (courses.length > 0 && !selectedCourseId) missingFields.push("施術コースの選択");
  if (!visitType) missingFields.push("初診・再診の選択");
  if (!name.trim()) missingFields.push("お名前");
  if (visitType === "new" && !phone) missingFields.push("電話番号");
  const canSubmit = missingFields.length === 0;

  // 時間選択肢の空き状況（時間 Select の中身と「満席のご案内」の両方で使う）
  const timeSlotInfos = (() => {
    if (!date || (courses.length > 0 && !selectedCourseId)) return [];
    // 担当固定/指名スタッフの「出勤時間」内だけに絞る（さみ・ヘッドスパ等）
    const activeStaffSchedule = requiredStaff?.schedule ?? (selectedStaffId ? staffSchedules[selectedStaffId] : undefined);
    const listDateStr = format(date, "yyyy-MM-dd");
    const listSpecial = findSpecialDay(specialDays, listDateStr);
    const allSlots = filterSlotsByStaffSchedule(getTimeSlotsForDate(date, listDateStr, { slotMinutes, schedule, special: listSpecial }), date, activeStaffSchedule);
    const selCourse = courses.find(c => c.id === selectedCourseId);
    const requiredSteps = Math.max(1, Math.ceil((selCourse?.duration_minutes ?? slotMinutes) / slotMinutes));
    // コースの施術時間ぶんの連続枠が確保できるか（カレンダー画面と同じ判定）。
    // 昼休みで枠が飛ぶので、配列の隣ではなく時刻が slotMinutes ずつ続いているかで見る。
    //
    // 🚨 後ろの枠が「埋まっているか」はここで数えない（2026-09-24 検品指摘）。
    // サーバーの空き判定（getDailyAvailability）が所要時間ぶんを丸ごと見て
    // 「そこから始められない時刻」を返しているので、ここで重ねて数えると二重に塞がる。
    const toMinutes = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
    const canFit = (slot: string): boolean => {
      const idx = allSlots.indexOf(slot);
      if (idx < 0) return false;
      if (bookedTimes.includes(slot)) return false;
      const base = toMinutes(slot);
      for (let i = 1; i < requiredSteps; i++) {
        const next = allSlots[idx + i];
        if (!next) return false;
        if (toMinutes(next) !== base + i * slotMinutes) return false;
      }
      return true;
    };
    return allSlots.map((t) => {
      const isBooked = bookedTimes.includes(t);
      const tooClose = isTimeSlotWithinTwoHours(date, t);
      const noFit = !isBooked && !tooClose && !canFit(t);
      return { time: t, isBooked, tooClose, noFit, selectable: !isBooked && !tooClose && !noFit };
    });
  })();
  const noSelectableSlot = timeSlotInfos.length > 0 && timeSlotInfos.every((s) => !s.selectable);

  return (
    <div className="min-h-screen bg-slate-900 text-slate-200" data-dark-page>
      <div className="relative max-w-4xl mx-auto py-12 px-4 md:px-8">
        <div className="flex flex-col items-center mb-12">
          <ClinicWordmark sizeClassName="w-56 h-24 mb-4" textClassName="text-2xl font-extrabold text-white text-center leading-tight" />
          {/* ボールのタグライン。他院に出さない（混入防止） */}
          {CLINIC_CONFIG.isDefaultClinic && (
            <p className="text-blue-200/50 text-xs tracking-widest uppercase">Body ALL care.</p>
          )}
        </div>

        <div className="grid lg:grid-cols-12 gap-8 items-start">
          <div className="lg:col-span-8 space-y-6">
            {/* 進捗ステップ：いま何ステップ目か・どこまで終わっているかを見せる */}
            <div className="bg-white/5 backdrop-blur-xl rounded-3xl border border-white/10 px-4 py-5 shadow-xl">
              <p className="text-blue-100/60 text-[11px] font-bold uppercase tracking-widest mb-4 text-center">
                ご予約の進みぐあい
              </p>
              <ol className="flex items-start justify-between">
                {steps.map((s, i) => {
                  // 各ステップは「自分が完了していれば緑✓」。今やる所（最初の未完了）だけ青。
                  const isDone = s.done;
                  const isCurrent = !s.done && i === currentStepIndex;
                  return (
                    <li key={s.label} className="flex items-center flex-1 last:flex-none">
                      <div className="flex flex-col items-center gap-1.5 shrink-0 w-16">
                        <div
                          className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-black border-2 transition-all ${
                            isDone
                              ? "bg-emerald-500 border-emerald-400 text-white"
                              : isCurrent
                                ? "bg-blue-600 border-blue-400 text-white ring-4 ring-blue-500/30"
                                : "bg-white/5 border-white/15 text-blue-100/40"
                          }`}
                        >
                          {isDone ? <CheckCircle2 className="w-5 h-5" /> : i + 1}
                        </div>
                        <span
                          className={`text-[11px] font-bold text-center leading-tight ${
                            isCurrent ? "text-white" : isDone ? "text-emerald-300" : "text-blue-100/40"
                          }`}
                        >
                          {s.label}
                        </span>
                      </div>
                      {i < steps.length - 1 && (
                        <div
                          className={`h-0.5 flex-1 -mt-5 rounded-full ${
                            s.done ? "bg-emerald-500" : "bg-white/10"
                          }`}
                        />
                      )}
                    </li>
                  );
                })}
              </ol>
            </div>

            <div className="bg-white/5 backdrop-blur-xl rounded-[2.5rem] border border-white/10 p-8 md:p-10 shadow-2xl">
              <form onSubmit={handleSubmit} className="flex flex-col gap-10">

                {/* menu_first モード時の案内 */}
                {reserveFlow === "menu_first" && (
                  <div className="order-0 bg-emerald-500/10 border border-emerald-500/30 rounded-2xl p-4 text-sm text-emerald-100">
                    <p className="font-bold mb-1">📋 ご予約の流れ</p>
                    <p className="text-emerald-200/80 text-xs leading-relaxed">
                      {canPickStaff
                        ? "① まず「施術コース」をお選びください ② 続いて「スタッフ指名」（任意） ③ そのコース時間で空いている日時をご選択ください"
                        : "① まず「施術コース」をお選びください ② そのコース時間で空いている日時をご選択ください"}
                    </p>
                  </div>
                )}

                {/* 予約日時 */}
                <section className={`space-y-6 ${reserveFlow === "menu_first" ? "order-3" : "order-1"}`}>
                  <h2 className="text-xl font-bold text-white tracking-tight">
                    {reserveFlow === "menu_first" ? "③ ご希望の日時" : "ご希望の日時"}
                  </h2>
                  {/* 担当を院側が自動で割り振る運用の院では、スタッフ名や
                      「出勤日限定」であること自体を患者に見せない（からだ鍼灸整骨院のルール）。
                      予約できない日は単に選べないだけで、患者は理由を知る必要がない。 */}
                  {canPickStaff && requiredStaff && (
                    <div className="bg-orange-500/15 border-2 border-orange-400/60 rounded-2xl p-4 flex items-start gap-3">
                      <span className="text-2xl shrink-0">📅</span>
                      <div>
                        <p className="text-sm font-black text-orange-200">
                          {requiredStaff.staffName} 先生の出勤日のみ予約できます
                        </p>
                        <p className="text-xs text-orange-300/80 mt-1 leading-relaxed">
                          グレーアウトされた日は{requiredStaff.staffName}先生がお休みです。<br />
                          オレンジ色のカレンダーで選べる日が出勤日です。
                        </p>
                      </div>
                    </div>
                  )}
                  <div className="grid md:grid-cols-2 gap-6">
                    <div className="space-y-2">
                      <Label className="text-blue-100/85 font-bold text-xs uppercase">予約日</Label>
                      <Popover>
                        <PopoverTrigger className="w-full h-14 bg-white/5 border border-white/10 rounded-2xl px-4 text-left text-white flex items-center gap-3">
                          <CalendarIcon className="w-5 h-5 text-blue-400" />
                          {date ? format(date, "yyyy年MM月d日 (E)", { locale: ja }) : "日付を選択"}
                        </PopoverTrigger>
                        <PopoverContent className="w-auto p-0 bg-slate-900 border-white/10 rounded-2xl overflow-hidden" align="start">
                          <Calendar
                            mode="single"
                            selected={date}
                            onSelect={setDate}
                            locale={ja}
                            className="bg-slate-900 text-white"
                            disabled={(date) => {
                              const dateStr = format(date, "yyyy-MM-dd");
                              const isHoliday = clinicHolidays.some(h => h.date === dateStr);
                              const day = date.getDay();
                              const today = new Date();
                              today.setHours(0, 0, 0, 0);
                              const samiBlocked = requiredStaff ? !isStaffAvailableOn(date, requiredStaff.schedule) : false;
                              // 臨時営業日（clinic_special_days）：休診・当日予約停止は選べなくする。
                              // 臨時営業時間があれば、通常の定休曜日でも予約可にする。
                              const special = findSpecialDay(specialDays, dateStr);
                              if (special?.closed) return true;
                              if (special?.blockSameDay && isTodayJST(dateStr)) return true;
                              const hasSpecialHours = !!special && (!!special.openTime || !!special.closeTime);
                              // 休診曜日は院ごと（clinic_settings.closed_weekdays 由来）。ハードコード禁止。
                              const isClosedDay = !hasSpecialHours && schedule.closedDays.includes(day);
                              return isHoliday || date < today || isClosedDay || !isDateWithinAllowedRange(date, false, schedule.bookingHorizonDays) || samiBlocked;
                            }}
                          />
                        </PopoverContent>
                      </Popover>
                    </div>
                    <div className="space-y-2">
                      <Label className="text-blue-100/85 font-bold text-xs uppercase">来院時間</Label>
                      {/* メニュー未選択では時間を選べない（所要時間が決まらず空き判定ができないため） */}
                      <Select
                        value={time}
                        onValueChange={(val) => setTime(val || "")}
                        disabled={courses.length > 0 && !selectedCourseId}
                      >
                        <SelectTrigger className="w-full h-14 bg-slate-900 border-white/10 rounded-2xl px-4 text-white disabled:opacity-60">
                          <SelectValue
                            placeholder={courses.length > 0 && !selectedCourseId ? "先にメニューを選択してください" : "時間を選択"}
                          />
                        </SelectTrigger>
                        <SelectContent className="bg-slate-900 border-white/10 text-white">
                          {timeSlotInfos.map(({ time: t, isBooked, tooClose, noFit }) => {
                            const label = isBooked ? `${t}（予約済）` : tooClose ? `${t}（要電話）` : noFit ? `${t}（枠不足）` : t;
                            return (
                              <SelectItem
                                key={t}
                                value={t}
                                disabled={isBooked || tooClose || noFit}
                                className="bg-slate-900 text-white focus:bg-slate-800 data-[disabled]:opacity-40"
                              >
                                {label}
                              </SelectItem>
                            );
                          })}
                        </SelectContent>
                      </Select>
                      {courses.length > 0 && !selectedCourseId && (
                        <p className="text-xs text-amber-300 font-bold">
                          メニューを選択すると時間を選べるようになります
                        </p>
                      )}
                      {/* 選べない時間の意味（患者さん向けの凡例） */}
                      {timeSlotInfos.some((s) => !s.selectable) && !noSelectableSlot && (
                        <p className="text-[11px] text-blue-100/60 leading-relaxed">
                          （予約済）…すでに埋まっている時間です／（要電話）…直前のご予約はお電話でお願いします／
                          （枠不足）…この時間からだと施術時間が足りません
                        </p>
                      )}
                      {/* 満席のご案内：別の日への誘導＋LINE相談 */}
                      {noSelectableSlot && (
                        <div className="rounded-xl border border-amber-400/40 bg-amber-500/10 p-3 text-sm text-amber-100 space-y-1.5">
                          <p className="font-bold text-white">この日はご予約がいっぱいです</p>
                          <p className="text-amber-100/90 leading-relaxed">
                            お手数ですが、別の日をお選びください。<br />
                            お急ぎの場合は、LINEでキャンセル待ちのご相談もできます。
                          </p>
                          <a
                            href={LINE_URL}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-block text-xs font-bold text-emerald-300 underline underline-offset-2"
                          >
                            LINEで相談する
                          </a>
                        </div>
                      )}
                    </div>
                  </div>
                </section>

                {/* コース・指名選択 */}
                {courses.length > 0 && (
                  <section className={`space-y-4 ${reserveFlow === "menu_first" ? "order-1" : "order-2"}`}>
                    <h2 className="text-xl font-bold text-white tracking-tight">
                      {reserveFlow === "menu_first" ? "① 施術コース" : "施術コース"}
                      <span className="ml-2 text-sm font-normal text-amber-300">（必須）</span>
                    </h2>
                    {/* ロック対象（追加メニュー）がある院は「まず土台メニューを選ぶ」案内を出す。
                        からだ：保険施術・経絡・トータルリメイク・じっくり 等を選ぶと鍼灸などが選べる。 */}
                    {courses.some(c => c.is_bookable_addon) && (
                      <div className="rounded-xl border border-amber-400/40 bg-amber-500/10 p-3 text-sm text-amber-100">
                        <p className="font-bold text-white">まず、こちらの施術メニューから1つお選びください。</p>
                        <p className="mt-1 text-amber-100/90 leading-relaxed">
                          鍼灸などの実費メニューは「追加メニュー」です。先に上の施術メニューを選ぶと、続けてお選びいただけます。
                        </p>
                      </div>
                    )}
                    {autoCourseNote && selectedCourseId && (
                      <p className="text-xs text-emerald-300 font-bold">✨ {autoCourseNote}</p>
                    )}
                    {(() => {
                      const sel = courses.find(c => c.id === selectedCourseId);
                      // コースが決まっている（メニューから選択・自動選択どちらも）→ 確認カードだけ表示。
                      // 長い一覧は出さず、「他のメニューを見る」を押したときだけ開く。
                      if (sel && !courseListOpen) {
                        return (
                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-3 p-4 rounded-2xl border border-blue-500 bg-blue-600/20">
                              <div className="min-w-0">
                                <p className="text-[11px] text-blue-200/70 font-bold">選択中のコース</p>
                                <p className="font-bold text-white text-sm mt-0.5">{sel.name}</p>
                                <p className="text-xs text-blue-100/80 mt-0.5">
                                  {sel.duration_minutes}分{courseShortPrice(sel) ? ` / ${courseShortPrice(sel)}` : ""}
                                </p>
                              </div>
                              <span className="shrink-0 text-emerald-300 text-xs font-bold">✓ 選択済み</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => setCourseListOpen(true)}
                              className="w-full text-center text-xs font-bold text-blue-200/80 hover:text-white bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl py-2.5 transition"
                            >
                              他のメニューを見る ▾
                            </button>
                          </div>
                        );
                      }
                      return (
                    <div className="grid gap-3">
                      {/* 土台メニューのみ（is_bookable_addon=実費アドオンは下の「追加メニュー」へ） */}
                      {courses.filter(c => !c.is_bookable_addon).map(course => {
                        const isSelected = selectedCourseId === course.id;
                        return (
                          <button
                            key={course.id}
                            type="button"
                            onClick={() => {
                              if (isSelected) {
                                setSelectedCourseId("");
                              } else {
                                setSelectedCourseId(course.id);
                                // 選んだら一覧を閉じて確認カードに戻す（下まで長くしない）
                                setCourseListOpen(false);
                              }
                            }}
                            className={`w-full text-left p-4 rounded-2xl border transition-all ${
                              isSelected
                                ? "bg-blue-600 border-blue-500 text-white"
                                : "bg-white/5 border-white/10 text-blue-100/80 hover:bg-white/10"
                            }`}
                          >
                            <div className="flex items-center justify-between">
                              <div>
                                <p className="font-bold text-sm">{course.name}</p>
                                {course.description && (
                                  <p className={`text-xs mt-0.5 ${isSelected ? "text-blue-100" : "text-blue-100/80"}`}>
                                    {course.description}
                                  </p>
                                )}
                              </div>
                              <div className="text-right shrink-0 ml-4">
                                <span className={`text-sm font-bold ${isSelected ? "text-white" : "text-blue-300"}`}>
                                  {course.duration_minutes}分
                                </span>
                                {courseShortPrice(course) && (
                                  <p className={`text-xs ${isSelected ? "text-blue-100" : "text-blue-100/80"}`}>
                                    {courseShortPrice(course)}
                                  </p>
                                )}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                      {/* メニューに迷ったら LINE へ */}
                      <a
                        href={LINE_URL}
                        target="_blank"
                        rel="noreferrer"
                        className="text-center text-xs text-blue-200/70 hover:text-white underline underline-offset-2 py-1"
                      >
                        メニューに迷ったらLINEでお問い合わせください
                      </a>
                    </div>
                      );
                    })()}
                  </section>
                )}

                {/* 実費メニュー選択時の案内（2026-12-25 ぼーるくん指示）。
                    小中高生は保険適用になる場合があるため保険施術を案内し、
                    サッカーサポート・トレーニング希望はそのまま進める。 */}
                {(() => {
                  const selCourse = courses.find(c => c.id === selectedCourseId);
                  if (!selCourse) return null;
                  const isJippi = selCourse.name.includes("実費") || selCourse.name.includes("サッカー") || selCourse.name.includes("トレーニング");
                  if (!isJippi) return null;
                  const insuranceCourse = courses.find(c => c.name.includes("保険施術") && !c.is_bookable_addon);
                  return (
                    <section className={`${reserveFlow === "menu_first" ? "order-1" : "order-2"}`}>
                      <div className="rounded-2xl border border-amber-400/40 bg-amber-400/10 p-4 text-sm text-amber-100 leading-relaxed">
                        <p className="font-bold">小学生・中学生・高校生の方へ</p>
                        <p className="mt-1 text-amber-100/90">
                          痛みやケガの施術は、保険が適用になる場合があります。その場合は「保険施術」でご予約ください。
                          サッカーサポートやトレーニングをご希望の場合は、このまま予約に進んでください。
                          どちらか分からないときは、LINEでお気軽にお聞きください。こちらでご案内します。
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          {insuranceCourse && (
                            <button
                              type="button"
                              onClick={() => setSelectedCourseId(insuranceCourse.id)}
                              className="px-3.5 py-2 rounded-xl bg-amber-400 text-zinc-900 text-sm font-black"
                            >
                              保険施術に変える
                            </button>
                          )}
                          <a
                            href={LINE_URL}
                            target="_blank"
                            rel="noreferrer"
                            className="px-3.5 py-2 rounded-xl bg-white/10 border border-white/20 text-white text-sm font-black"
                          >
                            LINEで聞く
                          </a>
                        </div>
                      </div>
                    </section>
                  );
                })()}

                {/* 水素を追加（施術の直後30分に水素予約も入れる）。ボール＝水素コースがある院のみ表示。 */}
                {(() => {
                  const waterCourse = courses.find(c => c.name === "水素");
                  if (!waterCourse) return null;
                  if (!selectedCourseId || selectedCourseId === waterCourse.id) return null;
                  return (
                    <section className={`${reserveFlow === "menu_first" ? "order-1" : "order-2"}`}>
                      <button
                        type="button"
                        onClick={() => setAddHydrogen(v => !v)}
                        aria-pressed={addHydrogen}
                        className={`w-full flex items-center justify-between gap-3 p-4 rounded-2xl border transition-all ${
                          addHydrogen ? "bg-cyan-600/25 border-cyan-400" : "bg-white/5 border-white/10 hover:bg-white/10"
                        }`}
                      >
                        <div className="text-left min-w-0">
                          <p className="font-bold text-white text-sm">💧 水素を追加する</p>
                          <p className="text-xs text-blue-100/80 mt-0.5">
                            施術のあと、続けて30分の水素もご一緒に
                            （{waterCourse.duration_minutes}分{waterCourse.price != null ? ` / ¥${waterCourse.price.toLocaleString()}` : ""}）
                          </p>
                        </div>
                        <span className={`shrink-0 w-12 h-7 rounded-full relative transition-colors ${addHydrogen ? "bg-cyan-400" : "bg-white/20"}`}>
                          <span className={`absolute top-0.5 w-6 h-6 bg-white rounded-full transition-all ${addHydrogen ? "left-[1.6rem]" : "left-0.5"}`} />
                        </span>
                      </button>
                    </section>
                  );
                })()}

                {/* ヘッドスパを追加（実費施術の直後に¥2000セットで）。実費施術を選んだときだけ表示。 */}
                {(() => {
                  const selCourse = courses.find(c => c.id === selectedCourseId);
                  if (!selCourse || selCourse.name !== "実費施術（小中高）") return null;
                  return (
                    <section className={`${reserveFlow === "menu_first" ? "order-1" : "order-2"}`}>
                      <button
                        type="button"
                        onClick={() => setAddHeadspa(v => !v)}
                        aria-pressed={addHeadspa}
                        className={`w-full flex items-center justify-between gap-3 p-4 rounded-2xl border transition-all ${
                          addHeadspa ? "bg-violet-600/25 border-violet-400" : "bg-white/5 border-white/10 hover:bg-white/10"
                        }`}
                      >
                        <div className="text-left min-w-0">
                          <p className="font-bold text-white text-sm">💆 ヘッドスパを追加する（¥2,000）</p>
                          <p className="text-xs text-blue-100/80 mt-0.5">
                            実費施術と同じ日のヘッドスパは特別価格 ¥2,000（通常¥4,000）。施術のあと続けて30分。
                          </p>
                        </div>
                        <span className={`shrink-0 w-12 h-7 rounded-full relative transition-colors ${addHeadspa ? "bg-violet-400" : "bg-white/20"}`}>
                          <span className={`absolute top-0.5 w-6 h-6 bg-white rounded-full transition-all ${addHeadspa ? "left-[1.6rem]" : "left-0.5"}`} />
                        </span>
                      </button>
                    </section>
                  );
                })()}

                {/* 追加メニュー（is_bookable_addon。からだの鍼など。ボール水素と同じ「施術直後に続けて」方式）。
                    土台メニューを選ぶまでは押せない（グレー＋鍵）。全メニューは見えたままにする。 */}
                {(() => {
                  const allAddons = courses.filter(c => c.is_bookable_addon);
                  if (allAddons.length === 0) return null;
                  const baseSelected = !!selectedCourseId;
                  const addonCandidates = allAddons.filter(c => c.id !== selectedCourseId);
                  return (
                    <section className={`space-y-3 ${reserveFlow === "menu_first" ? "order-1" : "order-2"}`}>
                      <h2 className="text-xl font-bold text-white tracking-tight">
                        ＋ 追加メニュー（鍼灸など） <span className="text-sm font-normal text-blue-100/80">（任意）</span>
                      </h2>
                      {baseSelected ? (
                        <p className="text-xs text-blue-100/70 -mt-1">施術のあと、続けて受けられます。ご希望の方はお選びください。</p>
                      ) : (
                        <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs text-blue-100/80 -mt-1">
                          🔒 まず上の施術メニューを1つお選びください。選ぶと、こちらの実費メニューが追加できるようになります。
                        </div>
                      )}
                      <div className="grid gap-2">
                        {addonCandidates.map(a => {
                          const on = selectedAddonIds.includes(a.id);
                          return (
                            <button
                              key={a.id}
                              type="button"
                              disabled={!baseSelected}
                              onClick={() => setSelectedAddonIds(prev => on ? prev.filter(x => x !== a.id) : [...prev, a.id])}
                              aria-pressed={on}
                              className={`w-full flex items-center justify-between gap-3 p-4 rounded-2xl border transition-all ${
                                !baseSelected
                                  ? "bg-white/5 border-white/10 opacity-50 cursor-not-allowed"
                                  : on ? "bg-emerald-600/25 border-emerald-400" : "bg-white/5 border-white/10 hover:bg-white/10"
                              }`}
                            >
                              <div className="text-left min-w-0">
                                <p className="font-bold text-white text-sm">
                                  {!baseSelected && <span className="mr-1">🔒</span>}{a.name}
                                </p>
                                <p className="text-xs text-blue-100/80 mt-0.5">
                                  {a.duration_minutes}分{courseShortPrice(a) ? ` / ${courseShortPrice(a)}` : ""}
                                </p>
                              </div>
                              <span className={`shrink-0 w-12 h-7 rounded-full relative transition-colors ${on ? "bg-emerald-400" : "bg-white/20"}`}>
                                <span className={`absolute top-0.5 w-6 h-6 bg-white rounded-full transition-all ${on ? "left-[1.6rem]" : "left-0.5"}`} />
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  );
                })()}

                {/* 指名選択。担当を選べない院（からだ等）では、担当固定メニューでも
                    「担当は◯◯さんです」とスタッフ名を見せない＝セクションごと出さない。
                    患者は「予約できるかどうか」だけ分かればよく、誰が担当かは院側が決める。 */}
                {staffList.length > 0 && canPickStaff && (
                  <section className={`space-y-4 ${reserveFlow === "menu_first" ? "order-2" : "order-3"}`}>
                    <h2 className="text-xl font-bold text-white tracking-tight">
                      {reserveFlow === "menu_first" ? "② スタッフ指名" : "スタッフ指名"}
                      <span className="text-sm font-normal text-blue-100/80">（任意）</span>
                    </h2>
                    {requiredStaff ? (
                      // 担当固定メニュー（さみ整体・ヘッドスパ等）は指名ボタンを出さず自動設定を案内
                      <div className="p-4 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 text-sm text-emerald-100">
                        このメニューの担当は <span className="font-bold text-white">{requiredStaff.staffName}</span> さんです。
                        自動で設定されるので、選ぶ操作はいりません。
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => setSelectedStaffId("")}
                            className={`px-4 py-2.5 rounded-xl font-semibold text-sm border transition-all ${
                              selectedStaffId === ""
                                ? "bg-blue-600 border-blue-500 text-white"
                                : "bg-white/5 border-white/10 text-blue-100/85 hover:bg-white/10"
                            }`}
                          >
                            指名なし
                          </button>
                          {visibleStaff.map(staff => (
                            <button
                              key={staff.id}
                              type="button"
                              onClick={() => setSelectedStaffId(staff.id)}
                              className={`px-4 py-2.5 rounded-xl font-semibold text-sm border transition-all ${
                                selectedStaffId === staff.id
                                  ? "bg-blue-600 border-blue-500 text-white"
                                  : "bg-white/5 border-white/10 text-blue-100/85 hover:bg-white/10"
                              }`}
                            >
                              {staff.name}
                            </button>
                          ))}
                        </div>
                        {restingStaffNames.length > 0 && (
                          <p className="text-xs text-blue-100/60">
                            ※ {restingStaffNames.join("・")} はこの日はお休みのため、出勤日のみ指名できます
                          </p>
                        )}
                      </>
                    )}
                  </section>
                )}

                {/* 個室選択 */}
                {rooms.length > 0 && (
                  <section className="order-4 space-y-4">
                    <h2 className="text-xl font-bold text-white tracking-tight">ご希望のお部屋 <span className="text-sm font-normal text-blue-100/80">（任意）</span></h2>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedRoomId("")}
                        className={`px-4 py-2.5 rounded-xl font-semibold text-sm border transition-all ${
                          selectedRoomId === ""
                            ? "bg-blue-600 border-blue-500 text-white"
                            : "bg-white/5 border-white/10 text-blue-100/85 hover:bg-white/10"
                        }`}
                      >
                        希望なし
                      </button>
                      {rooms.map(room => (
                        <button
                          key={room.id}
                          type="button"
                          onClick={() => setSelectedRoomId(room.id)}
                          className={`px-4 py-2.5 rounded-xl font-semibold text-sm border transition-all ${
                            selectedRoomId === room.id
                              ? "bg-blue-600 border-blue-500 text-white"
                              : "bg-white/5 border-white/10 text-blue-100/85 hover:bg-white/10"
                          }`}
                        >
                          {room.name}
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                {/* お客様情報 */}
                <section className="order-5 space-y-6">
                  <h2 className="text-xl font-bold text-white tracking-tight">お客様情報</h2>

                  {familyMemberInUse && (
                    <div className="p-4 bg-emerald-500/10 border border-emerald-500/30 rounded-2xl text-sm text-emerald-200">
                      🏥 <span className="font-bold">{familyMemberInUse.display_name ?? familyMemberInUse.name}</span> さんでご予約します
                      <Link href="/reserve" className="ml-2 text-emerald-300 underline text-xs">
                        切替え
                      </Link>
                    </div>
                  )}

                  {/* 初診・再診 */}
                  <div className="space-y-2">
                    <Label className="text-blue-100/85 font-bold text-xs uppercase">来院区分</Label>
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setVisitType("new")}
                        className={`h-14 rounded-2xl font-bold text-sm transition-all border ${visitType === "new" ? "bg-blue-600 border-blue-500 text-white" : "bg-white/5 border-white/10 text-blue-100/85 hover:bg-white/10"}`}
                      >
                        🆕 初診（初めて）
                      </button>
                      <button
                        type="button"
                        onClick={() => setVisitType("return")}
                        className={`h-14 rounded-2xl font-bold text-sm transition-all border ${visitType === "return" ? "bg-blue-600 border-blue-500 text-white" : "bg-white/5 border-white/10 text-blue-100/85 hover:bg-white/10"}`}
                      >
                        🔄 再診（2回目以降）
                      </button>
                    </div>
                  </div>

                    <div className="space-y-2">
                      <Label className="text-blue-100/85 font-bold text-xs uppercase" htmlFor="name">お名前</Label>
                      <Input id="name" name="name" value={name} onChange={(e) => setName(e.target.value)} required placeholder="山田 太郎" className="h-14 bg-slate-900 border-white/10 rounded-2xl text-white placeholder:text-white/50" />
                    </div>

                    {/* 再診：電話番号（任意）。同姓同名が複数いる場合のご本人特定に使用 */}
                    {visitType === "return" && (
                      <div className="space-y-2">
                        <Label className="text-blue-100/85 font-bold text-xs uppercase" htmlFor="phone-return">
                          電話番号 <span className="text-blue-100/60 font-normal normal-case">（任意）</span>
                        </Label>
                        <Input
                          id="phone-return"
                          name="phone"
                          type="tel"
                          value={phone}
                          onChange={(e) => setPhone(e.target.value)}
                          placeholder="090-0000-0000"
                          className="h-14 bg-slate-900 border-white/10 rounded-2xl text-white placeholder:text-white/50"
                        />
                        <p className="text-xs text-blue-100/60 leading-relaxed">
                          同じお名前の方が複数いらっしゃる場合、
                          <br className="sm:hidden" />
                          ご本人確認のため電話番号のご入力をお願いします。
                        </p>
                      </div>
                    )}

                    {/* 初診のみ：電話番号・LINE */}
                    {visitType === "new" && (
                      <div className="space-y-4 p-6 bg-blue-500/10 border border-blue-500/20 rounded-2xl">
                        <p className="text-blue-300 text-sm font-bold">📋 初診の方は以下もご入力ください</p>
                        <div className="space-y-2">
                          <Label className="text-blue-100/85 font-bold text-xs uppercase" htmlFor="phone">電話番号</Label>
                          <Input
                            id="phone"
                            name="phone"
                            type="tel"
                            value={phone}
                            onChange={(e) => setPhone(e.target.value)}
                            required
                            placeholder="090-0000-0000"
                            className="h-14 bg-slate-900 border-white/10 rounded-2xl text-white placeholder:text-white/50"
                          />
                        </div>
                      <div className="flex items-center gap-3 p-4 bg-green-500/10 border border-green-500/20 rounded-xl">
                        <input
                          type="checkbox"
                          id="lineRegistered"
                          checked={lineRegistered}
                          onChange={(e) => setLineRegistered(e.target.checked)}
                          className="w-5 h-5 accent-green-500"
                        />
                        <label htmlFor="lineRegistered" className="text-sm text-green-200 cursor-pointer">
                          {CLINIC_CONFIG.nameShort}のLINE公式アカウントを友だち追加済み
                        </label>
                      </div>
                      {!lineRegistered && (
                        <a
                          href={LINE_URL}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex w-full items-center justify-center bg-[#06C755] hover:bg-[#05b34c] text-white font-bold py-3 px-4 rounded-xl transition-all gap-2 text-sm"
                        >
                          <MessageCircle className="w-4 h-4" />
                          LINEを友だち追加する
                        </a>
                      )}
                    </div>
                  )}
                </section>

                <div className="order-6 bg-white/5 border border-white/10 p-5 rounded-2xl text-sm text-blue-100/85 space-y-1">
                  <p className="font-bold text-white text-sm">⚠️ これは「仮予約」です</p>
                  <p>下のボタンで仮予約を申し込めます。院長がLINEで内容を確認したあと、
                  「予約確定」のご連絡をして完了になります。</p>
                </div>

                {/* あと何が足りないか／そろったかを、ボタンの直前で必ず知らせる */}
                <div className="order-7 space-y-3">
                  {canSubmit ? (
                    <p className="text-center text-emerald-300 text-sm font-bold">
                      ✅ 入力がそろいました。下のボタンで仮予約を申し込めます
                    </p>
                  ) : (
                    <p className="text-center text-amber-300 text-sm font-bold">
                      あと <span className="text-white">{missingFields.join("、")}</span> を入力すると申し込めます
                    </p>
                  )}
                  <Button
                    type="submit"
                    disabled={!canSubmit || isSubmitting}
                    className="w-full h-20 text-xl font-black rounded-3xl bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-40"
                  >
                    {isSubmitting ? "送信中..." : "この内容で仮予約を申し込む"}
                  </Button>
                </div>

                {identityConfirm && (
                  <div ref={identityBoxRef} className="order-8 p-6 bg-amber-500/15 border-2 border-amber-400/50 rounded-3xl space-y-4">
                    <p className="text-amber-200 font-black text-base">⏳ まだ仮予約は完了していません</p>
                    <p className="text-amber-100/90 text-sm leading-relaxed">
                      このお電話番号は、<span className="font-bold text-white">別のお名前</span>でご登録があります。<br />
                      ご予約するのはどちらの方ですか？
                    </p>
                    <button
                      type="button"
                      onClick={() => handleIdentityAnswer("family")}
                      disabled={isSubmitting}
                      className="w-full text-left bg-white/10 hover:bg-white/15 border border-white/20 rounded-2xl p-4 space-y-1 disabled:opacity-40"
                    >
                      <span className="block text-white font-black text-sm">👨‍👩‍👧 ご家族の別の方です</span>
                      <span className="block text-xs text-amber-100/85 leading-relaxed">
                        ごきょうだい・親子で同じ電話番号をお使いの場合。初めての方は1回だけアンケートにお答えください（選んだ日時は引き継ぎます）。
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleIdentityAnswer("self")}
                      disabled={isSubmitting}
                      className="w-full text-left bg-white/10 hover:bg-white/15 border border-white/20 rounded-2xl p-4 space-y-1 disabled:opacity-40"
                    >
                      <span className="block text-white font-black text-sm">🙋 登録した本人です</span>
                      <span className="block text-xs text-amber-100/85 leading-relaxed">
                        登録のときと名前の書き方（カタカナ・漢字など）がちがうだけの場合。このまま申し込みます。
                      </span>
                    </button>
                  </div>
                )}

                {requiresQuestionnaire && (
                  <div
                    ref={questionnaireBoxRef}
                    className="order-8 p-6 bg-amber-500/15 border-2 border-amber-400/50 rounded-3xl space-y-4 scroll-mt-24"
                  >
                    <p className="text-amber-200 font-black text-base flex items-center gap-2">
                      ⏳ まだ仮予約は完了していません
                    </p>
                    {questionnaireForFamily ? (
                      <p className="text-amber-100/90 text-sm leading-relaxed">
                        <span className="font-bold text-white">{name}</span> さんは、まだご登録がありません。<br />
                        ご家族の方も、最初の1回だけアンケートへのご回答をお願いします。
                      </p>
                    ) : (
                      <p className="text-amber-100/90 text-sm leading-relaxed">
                        ご入力のお電話番号では、ご登録が見つかりませんでした。<br />
                        次のどちらかでお進みください。
                      </p>
                    )}

                    {/* A: 初めての方 → アンケート（1回だけ） */}
                    <div className="bg-white/10 border border-white/15 rounded-2xl p-4 space-y-3">
                      <p className="text-white font-black text-sm">🆕 初めての方</p>
                      <p className="text-sm text-amber-100/90 leading-relaxed">
                        <span className="font-bold text-white">最初の1回だけ</span>
                        かんたんなアンケート登録が必要です（次回からは不要です）。<br />
                        いま選んでいただいた
                        <span className="font-bold text-white">日時・お名前・お電話はそのまま引き継ぎ、</span>
                        選び直しなしで仮予約まで完了します。
                      </p>
                      <Link
                        href="/questionnaire"
                        className="inline-flex w-full items-center justify-center bg-amber-500 hover:bg-amber-400 text-amber-950 font-black py-4 px-4 rounded-2xl transition-all gap-2 text-base shadow-lg shadow-amber-500/30"
                      >
                        📋 アンケートに答えて仮予約を完了する →
                      </Link>
                    </div>

                    {/* B: アンケート回答済み・来院歴のある方 → アンケートは不要（ご家族を選んだ場合は出さない） */}
                    {!questionnaireForFamily && (
                      <div className="bg-white/10 border border-white/15 rounded-2xl p-4 space-y-3">
                        <p className="text-white font-black text-sm">✅ アンケート回答済み・来院したことのある方</p>
                        <p className="text-sm text-amber-100/90 leading-relaxed">
                          アンケートにもう一度答える必要はありません。<br />
                          <span className="font-bold text-white">ご登録のお電話番号</span>
                          （当院にお伝えいただいている番号）を入力し直して、
                          もう一度お申し込みください。
                        </p>
                        <p className="text-xs text-amber-100/80 leading-relaxed">
                          番号が分からない場合は、LINEで
                          <span className="font-bold text-white">電話番号の下4桁</span>
                          を送るだけで紐づけできます。<br />
                          紐づけ後、LINEのトークで「予約」と送ると、
                          本人確認なしでそのまま予約できます。
                        </p>
                        <a
                          href={LINE_URL}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex w-full items-center justify-center bg-[#06C755] hover:bg-[#05b34c] text-white font-bold py-3.5 px-4 rounded-2xl transition-all gap-2 text-sm"
                        >
                          <MessageCircle className="w-4 h-4" />
                          LINEで下4桁を送って紐づける
                        </a>
                      </div>
                    )}
                  </div>
                )}

                {/* 同じ日の重複予約 → ブロックして LINE へ誘導 */}
                {duplicateSameDay && (
                  <div className="order-8 p-5 bg-amber-500/10 border border-amber-500/40 rounded-2xl space-y-3">
                    <p className="text-amber-200 font-bold text-sm">
                      ⚠️ 選択された日には、すでにご予約をいただいております
                    </p>
                    <p className="text-amber-100/85 text-xs leading-relaxed">
                      お時間の変更や追加のご相談は、
                      <br />
                      LINEのメッセージよりお問い合わせください。
                    </p>
                    <a
                      href={LINE_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex w-full items-center justify-center bg-[#06C755] hover:bg-[#05b34c] text-white font-bold py-4 px-4 rounded-2xl transition-all gap-2 text-sm"
                    >
                      <MessageCircle className="w-4 h-4" />
                      LINEでお問い合わせする
                    </a>
                  </div>
                )}

                {/* 別の日の重複予約 → 院に確認済みなら続行 */}
                {duplicateOtherDay && (
                  <div className="order-8 p-5 bg-amber-500/10 border border-amber-500/40 rounded-2xl space-y-3">
                    <p className="text-amber-200 font-bold text-sm">
                      ⚠️ すでに別の日にご予約があります
                    </p>
                    <p className="text-amber-100/85 text-xs leading-relaxed">
                      既存のご予約：<span className="font-bold text-white">{duplicateOtherDay}</span>
                      <br />
                      お間違いでなければ、院に確認の上でこのままお進みください。
                      <br />
                      変更・キャンセルのご相談はLINEからもお問い合わせいただけます。
                    </p>
                    <button
                      type="button"
                      onClick={handleConfirmOtherDay}
                      disabled={isSubmitting}
                      className="inline-flex w-full items-center justify-center bg-blue-600 hover:bg-blue-500 text-white font-bold py-4 px-4 rounded-2xl transition-all gap-2 text-sm disabled:opacity-40"
                    >
                      {isSubmitting ? "送信中..." : "院に確認済み・このまま予約する"}
                    </button>
                    <a
                      href={LINE_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex w-full items-center justify-center bg-[#06C755] hover:bg-[#05b34c] text-white font-bold py-3 px-4 rounded-2xl transition-all gap-2 text-sm"
                    >
                      <MessageCircle className="w-4 h-4" />
                      LINEで相談する
                    </a>
                  </div>
                )}
              </form>
            </div>
          </div>

          {/* サイドバー */}
          <div className="lg:col-span-4 space-y-6">
            <div className="bg-white/5 backdrop-blur-xl rounded-[2.5rem] border border-white/10 p-8 shadow-2xl space-y-8">
              <ClinicWordmark sizeClassName="w-full h-16" />
              <div>
                <h3 className="text-white font-bold mb-4 flex items-center gap-2">
                  <MapPin className="w-4 h-4 text-emerald-400" />
                  アクセス / 営業日
                </h3>
                <div className="space-y-3 text-sm text-blue-100/85">
                  {/* 営業時間・休診日は院ごと。DBの自由記入が無ければ実営業時間(schedule)から自動生成。ハードコード禁止 */}
                  {(hoursLines.length > 0 ? hoursLines : formatScheduleHoursLines(schedule)).map((line, i) => (
                    <p key={i} className="border-b border-white/5 pb-2">{line}</p>
                  ))}
                  {(() => {
                    const closed = hoursClosed || formatScheduleClosedDays(schedule);
                    return closed ? (
                      <p className="flex justify-between border-b border-white/5 pb-2"><span>休診</span><span className="text-rose-400 font-bold">{closed}</span></p>
                    ) : null;
                  })()}
                  <p className="flex justify-between"><span>{CLINIC_CONFIG.nameShort}</span><span className="text-white">{CLINIC_CONFIG.address}</span></p>
                </div>
              </div>
              <div className="pt-6 border-t border-white/5">
                <h3 className="text-white font-bold mb-4 flex items-center gap-2">
                  <Phone className="w-4 h-4 text-blue-400" />
                  お電話でのご予約
                </h3>
                <p className="text-2xl font-black text-white tracking-widest mb-1">{CLINIC_CONFIG.phone}</p>
                <p className="text-[10px] text-blue-100/75 uppercase tracking-widest">お気軽にお電話ください</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function ReservePage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-slate-900 flex items-center justify-center text-white">読み込み中...</div>}>
      <ReserveContent />
    </Suspense>
  );
}
