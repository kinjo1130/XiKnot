// Cloudflare Turnstile のサイトキー（公開してよい値）。対になる secret は Workers 側に登録する。
// 本番の鍵は登録済みのホストでしか動かないため、手元で試すときだけ環境変数で公式のテスト用キーに替える（README 参照）。
export const TURNSTILE_SITE_KEY: string =
  import.meta.env.PUBLIC_TURNSTILE_SITE_KEY || '0x4AAAAAAFTmvOe76_rc99G5';
