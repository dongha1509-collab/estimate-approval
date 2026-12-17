import { createApp } from './app.js';
import { openDb } from './db.js';
import { seedAccounts } from './seed.js';

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  console.error('JWT_SECRET 환경변수가 필요합니다. (.env.example 참고)');
  process.exit(1);
}

const db = openDb(process.env.DB_FILE ?? 'data/estimate.sqlite');
if (process.env.DEMO_ACCOUNTS !== 'false') seedAccounts(db);

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

createApp({ db, jwtSecret }).listen(port, host, () => {
  console.log(`공사 견적 승인 서비스 실행: http://${host}:${port}`);
});
