/**
 * Androidレジ連携 API のサーバー側共通処理（認証・院スコープ・設定取得）。
 *
 * 認証: Supabase Auth のアクセストークン（Bearer）。
 * 院の確定: デプロイ固定の NEXT_PUBLIC_CLINIC_ID ＋ clinic_users 所属確認。
 *   クライアントが clinic_id を送ってきても信用しない（他院データ混入防止）。
 *   ボールとからだは別グループで、各デプロイはその院専用として動く既存方針に合わせる。
 * 機能ON/OFF: clinic_settings.feature_flags.android_register が true の院だけ有効（既定OFF）。
 * service_role キーはサーバー側だけ。Android/レジ側には絶対に入れない。
 */
import { NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseUrl, supabaseAnonKey } from "@/lib/supabase/env";
import { isFeatureEnabled } from "@/lib/feature-flags";
import { createClient as createServerSupabaseClient } from "@/lib/supabase/server";
import { normalizeRegisterSettings, type RegisterClinicSettings } from "@/lib/register-core";
import { DEFAULT_TALLY_COLUMNS, type TallyColumn } from "@/lib/tally-columns";

export type RegisterAuth = {
  clinicId: string;
  userId: string;
  role: "owner" | "admin" | "staff";
  service: SupabaseClient;
  clinic: {
    id: string;
    name: string;
    address: string | null;
    phone: string | null;
    salesInputMode: "per_patient" | "tally";
    tallyColumns: TallyColumn[];
    registerSettings: RegisterClinicSettings;
  };
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

export function registerJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: CORS_HEADERS });
}

export function registerOptions(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

function serviceClient(): SupabaseClient | null {
  const url = supabaseUrl();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

export type RegisterAuthResult =
  | { ok: true; auth: RegisterAuth }
  | { ok: false; response: NextResponse };

export async function authenticateRegister(request: Request): Promise<RegisterAuthResult> {
  const fail = (error: string, status: number): RegisterAuthResult => ({
    ok: false,
    response: registerJson({ ok: false, error }, status),
  });

  const expectedClinicId = (process.env.NEXT_PUBLIC_CLINIC_ID ?? "").trim();
  if (!expectedClinicId) return fail("サーバー設定が未完了です（clinic未設定）", 500);

  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

  const url = supabaseUrl();
  const anonKey = supabaseAnonKey();
  const service = serviceClient();
  if (!url || !anonKey || !service) return fail("サーバー設定が未完了です", 500);

  let userId = "";
  if (token) {
    // Bearer トークンの持ち主を確認（anonキー＋トークン。service_roleは使わない）
    const userClient = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser(token);
    if (userError || !userData.user) return fail("ログインの有効期限が切れています", 401);
    userId = userData.user.id;
  } else {
    // 同一オリジンの管理画面（レジ連携チェック画面など）からは Cookie セッションでも可。
    // CSRF対策: POST は Origin が自ホストと一致する場合だけ許可する。
    if (request.method === "POST") {
      const origin = request.headers.get("origin") ?? "";
      const host = request.headers.get("host") ?? "";
      let originHost = "";
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = "";
      }
      if (!originHost || originHost !== host) return fail("ログインが必要です", 401);
    }
    const cookieClient = await createServerSupabaseClient();
    const { data: userData, error: userError } = await cookieClient.auth.getUser();
    if (userError || !userData.user) return fail("ログインが必要です", 401);
    userId = userData.user.id;
  }

  // このデプロイの院に所属しているか（user_id + clinic_id で絞る。他院所属では通らない）
  const { data: membership } = await service
    .from("clinic_users")
    .select("clinic_id, role")
    .eq("user_id", userId)
    .eq("clinic_id", expectedClinicId)
    .maybeSingle();
  if (!membership) return fail("この院のレジを使う権限がありません", 403);
  const role = (membership.role as RegisterAuth["role"] | null) ?? "staff"; // NULLはstaffに倒す（fail-closed）

  const { data: settings } = await service
    .from("clinic_settings")
    .select("id, clinic_name, address, phone_number, sales_input_mode, tally_columns, feature_flags, register_settings")
    .eq("id", expectedClinicId)
    .maybeSingle();
  if (!settings) return fail("院設定が見つかりません", 500);

  if (!isFeatureEnabled(settings.feature_flags, "android_register")) {
    return fail("この院ではAndroidレジ連携がOFFです", 403);
  }

  const tallyColumns = Array.isArray(settings.tally_columns) && settings.tally_columns.length > 0
    ? (settings.tally_columns as TallyColumn[])
    : DEFAULT_TALLY_COLUMNS;

  return {
    ok: true,
    auth: {
      clinicId: expectedClinicId,
      userId,
      role,
      service,
      clinic: {
        id: expectedClinicId,
        name: settings.clinic_name ?? "",
        address: settings.address ?? null,
        phone: settings.phone_number ?? null,
        salesInputMode: settings.sales_input_mode === "tally" ? "tally" : "per_patient",
        tallyColumns,
        registerSettings: normalizeRegisterSettings(settings.register_settings),
      },
    },
  };
}
