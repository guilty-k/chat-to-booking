import { defineConfig } from '@playwright/test';

/**
 * 데모 화면을 실제 브라우저로 도는 E2E. 서버는 e2e/server.ts(테스트 전용 DB, 가짜 LLM·업체)로 띄운다.
 * PostgreSQL이 떠 있어야 한다(`npm run db:up`). 로컬에서 Playwright 브라우저를 받지 않으려면
 * PW_CHROME_PATH에 설치된 Chrome 실행 파일 경로를 준다.
 */
const PORT = Number(process.env.E2E_PORT ?? 4310);

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 60_000,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    launchOptions: process.env.PW_CHROME_PATH ? { executablePath: process.env.PW_CHROME_PATH } : {},
  },
  webServer: {
    command: 'node -r ts-node/register/transpile-only e2e/server.ts',
    url: `http://localhost:${PORT}/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'ignore',
  },
});
