import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  env: {
    // 리소스 캐시 이름에 붙는 빌드 id (개발용 sample 시나리오는 배포마다 파일이 바뀔 수 있다)
    NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) || "local",
  },
  async headers() {
    return [
      {
        // Service Worker는 늘 새로 확인한다 (캐시된 옛 워커가 남지 않게)
        source: "/sw.js",
        headers: [{ key: "Cache-Control", value: "no-cache" }],
      },
    ];
  },
};

export default nextConfig;
