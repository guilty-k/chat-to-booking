/**
 * E2E용 서버. 테스트 전용 데이터베이스를 새로 만들고(있으면 지움) 가짜 LLM·가짜 업체로 앱을 띄운다.
 * playwright.config.ts의 webServer가 실행한다.
 */
import { Pool } from 'pg';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? 'postgres://app:app@localhost:55432/postgres';
const DB = 'chat_to_booking_e2e';

async function main() {
  const admin = new Pool({ connectionString: ADMIN_URL });
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  Object.assign(process.env, {
    DATABASE_URL: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`),
    PORT: process.env.E2E_PORT ?? '4310',
    LLM_PROVIDER: 'fake',
    FAKE_LLM_TOKEN_DELAY_MS: '10',
    OUTBOX_POLL_MS: '200',
    RATE_TURNS_PER_CONVERSATION: '0',
    RATE_TURNS_PER_IP: '0',
    RATE_CONVERSATIONS_PER_IP: '0',
  });
  require('../src/main');
}

void main();
