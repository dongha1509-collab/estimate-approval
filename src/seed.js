import bcrypt from 'bcryptjs';

// 시연·채점용 테스트 계정 (가상 데이터)
export const DEMO_ACCOUNTS = [
  { name: '시공사 A', email: 'contractor@test.local', password: 'Contractor!2026', role: 'CONTRACTOR' },
  { name: '시공사 B', email: 'contractor2@test.local', password: 'Contractor!2026', role: 'CONTRACTOR' },
  { name: '보험사 담당자', email: 'adjuster@test.local', password: 'Adjuster!2026', role: 'ADJUSTER' },
];

export function seedAccounts(db) {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO users (name, email, role, password_hash) VALUES (?, ?, ?, ?)',
  );
  for (const account of DEMO_ACCOUNTS) {
    insert.run(account.name, account.email, account.role, bcrypt.hashSync(account.password, 10));
  }
}
