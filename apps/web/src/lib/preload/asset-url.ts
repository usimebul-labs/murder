/** 시나리오 리소스 키 → URL. 데모 리소스는 public/scenarios 아래에 둔다 */
export function assetUrl(key: string): string {
  return /^https?:\/\//.test(key) ? key : `/${key.replace(/^\/+/, "")}`;
}
