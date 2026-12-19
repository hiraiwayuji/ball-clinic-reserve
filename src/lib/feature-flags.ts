/**
 * 院ごとの機能ON/OFF（clinic_settings.feature_flags）。
 *
 * 本人の指示（2026-12-13）:
 *   機能を実装する/しないは院ごとに違うので、院単位で判断できるようにする。
 *   新機能は既定OFF。キーが無い・true でないものは全部OFFとして扱う。
 *
 * 院をまたぐ比較・データ混在はしない前提で、フラグは必ず自院の
 * clinic_settings 行（id = clinic_id）からだけ読むこと。
 */

export const FEATURE_KEYS = ["waitlist_v2", "line_survey", "questionnaire_editor", "android_register", "night_booking_cutoff"] as const;

export type FeatureKey = (typeof FEATURE_KEYS)[number];

export type FeatureFlags = Partial<Record<FeatureKey, boolean>>;

/** DBから来た値を、知っているキーだけの真偽値に削る（画面・DBの値は信用しない）。 */
export function normalizeFeatureFlags(raw: unknown): FeatureFlags {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: FeatureFlags = {};
  for (const key of FEATURE_KEYS) {
    if (src[key] === true) out[key] = true;
    else if (src[key] === false) out[key] = false;
  }
  return out;
}

export function isFeatureEnabled(raw: unknown, key: FeatureKey): boolean {
  return normalizeFeatureFlags(raw)[key] === true;
}
