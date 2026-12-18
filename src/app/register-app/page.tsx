import { checkAdminAuth } from "@/app/actions/auth";

export const dynamic = "force-dynamic";

/**
 * Androidレジ画面（タブレット用・全画面）。
 * 管理者ログイン必須。UI本体は public/register-ui/ の静的ファイルで、
 * レジAPIは同一オリジン＋Cookieセッション認証で呼ぶ。
 * Androidアプリ（WebView）からはこのページを開き、印刷はJSブリッジ経由。
 */
export default async function RegisterPage() {
  await checkAdminAuth("/register-app");
  return (
    <iframe
      src="/register-ui/index.html"
      title="レジ"
      style={{
        position: "fixed",
        inset: 0,
        width: "100%",
        height: "100%",
        border: "none",
      }}
    />
  );
}
