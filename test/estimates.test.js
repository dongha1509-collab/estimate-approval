import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { seedAccounts } from '../src/seed.js';

const C1 = 'contractor@test.local';
const C2 = 'contractor2@test.local';
const ADJ = 'adjuster@test.local';
const PASSWORDS = {
  [C1]: 'Contractor!2026',
  [C2]: 'Contractor!2026',
  [ADJ]: 'Adjuster!2026',
};

const sample = () => ({
  title: '거실 도배 공사',
  items: [
    { name: '도배', amount: 300000 },
    { name: '장판', amount: 200000 },
  ],
}); // 합계 500,000원

// 테스트마다 새 메모리 DB와 서버를 띄운다
async function setup() {
  const db = openDb(':memory:');
  seedAccounts(db);
  const server = await new Promise((resolve) => {
    const s = createApp({ db, jwtSecret: 'test-secret' }).listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokens = {};

  async function tokenFor(email) {
    if (!tokens[email]) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: PASSWORDS[email] }),
      });
      tokens[email] = (await res.json()).accessToken;
    }
    return tokens[email];
  }

  async function call(method, path, { as, body } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (as) headers.Authorization = `Bearer ${await tokenFor(as)}`;
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    return { status: res.status, data };
  }

  async function close() {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }

  return { db, call, close };
}

// 작성 후 승인 요청까지 마친 견적 ID를 돌려준다
async function submittedEstimate(t) {
  const created = await t.call('POST', '/api/estimates', { as: C1, body: sample() });
  await t.call('POST', `/api/estimates/${created.data.id}/submit`, { as: C1 });
  return created.data.id;
}

test('정상 흐름: 작성 → 승인 요청 → 승인 → 완료 → 청구', async () => {
  const t = await setup();
  try {
    const created = await t.call('POST', '/api/estimates', { as: C1, body: sample() });
    assert.equal(created.status, 201);
    assert.equal(created.data.status, 'DRAFT');
    assert.equal(created.data.totalAmount, 500000);
    const id = created.data.id;

    assert.equal((await t.call('POST', `/api/estimates/${id}/submit`, { as: C1 })).status, 200);

    const approved = await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ });
    assert.equal(approved.data.status, 'APPROVED');
    assert.equal(approved.data.approvedAmount, 500000);

    const completed = await t.call('POST', `/api/estimates/${id}/complete`, { as: C1 });
    assert.equal(completed.data.status, 'COMPLETED');

    const claimed = await t.call('POST', `/api/estimates/${id}/claim`, { as: C1, body: { amount: 500000 } });
    assert.equal(claimed.data.status, 'CLAIMED');
    assert.equal(claimed.data.claim.amount, 500000);
  } finally {
    await t.close();
  }
});

test('권한: 시공사는 승인·반려할 수 없다 (403)', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    assert.equal((await t.call('POST', `/api/estimates/${id}/approve`, { as: C1 })).status, 403);
    assert.equal((await t.call('POST', `/api/estimates/${id}/reject`, { as: C1, body: { reason: '사유' } })).status, 403);
    const current = await t.call('GET', `/api/estimates/${id}`, { as: C1 });
    assert.equal(current.data.status, 'SUBMITTED');
  } finally {
    await t.close();
  }
});

test('상태: 승인된 견적은 수정할 수 없다 (409)', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ });
    const res = await t.call('PATCH', `/api/estimates/${id}`, { as: C1, body: sample() });
    assert.equal(res.status, 409);
  } finally {
    await t.close();
  }
});

test('중복 요청: 같은 승인 요청·승인은 한 번만 성공한다 (409)', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    // 이미 SUBMITTED 상태이므로 두 번째 승인 요청은 거절
    assert.equal((await t.call('POST', `/api/estimates/${id}/submit`, { as: C1 })).status, 409);
    assert.equal((await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ })).status, 200);
    assert.equal((await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ })).status, 409);
  } finally {
    await t.close();
  }
});

test('입력: 반려 사유가 없으면 400이고 상태는 유지된다', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    assert.equal((await t.call('POST', `/api/estimates/${id}/reject`, { as: ADJ, body: { reason: '  ' } })).status, 400);
    assert.equal((await t.call('GET', `/api/estimates/${id}`, { as: ADJ })).data.status, 'SUBMITTED');

    // 사유를 넣으면 반려되고, 시공사는 수정 후 다시 요청할 수 있다
    const rejected = await t.call('POST', `/api/estimates/${id}/reject`, { as: ADJ, body: { reason: '항목 누락' } });
    assert.equal(rejected.data.status, 'REJECTED');
    assert.equal(rejected.data.rejectReason, '항목 누락');
    const edited = await t.call('PATCH', `/api/estimates/${id}`, { as: C1, body: sample() });
    assert.equal(edited.data.status, 'DRAFT');
    assert.equal(edited.data.rejectReason, null);
  } finally {
    await t.close();
  }
});

test('금액: 승인액을 넘는 청구는 400이고 상태는 바뀌지 않는다', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ });
    await t.call('POST', `/api/estimates/${id}/complete`, { as: C1 });
    assert.equal((await t.call('POST', `/api/estimates/${id}/claim`, { as: C1, body: { amount: 500001 } })).status, 400);
    assert.equal((await t.call('GET', `/api/estimates/${id}`, { as: C1 })).data.status, 'COMPLETED');
  } finally {
    await t.close();
  }
});

test('중복 청구: 두 번째 청구는 409이고 청구 기록은 한 건이다', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ });
    await t.call('POST', `/api/estimates/${id}/complete`, { as: C1 });
    assert.equal((await t.call('POST', `/api/estimates/${id}/claim`, { as: C1, body: { amount: 300000 } })).status, 200);
    assert.equal((await t.call('POST', `/api/estimates/${id}/claim`, { as: C1, body: { amount: 300000 } })).status, 409);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM claims').get().n, 1);
  } finally {
    await t.close();
  }
});

test('소유권: 다른 시공사의 견적은 조회·수정할 수 없다 (403)', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    assert.equal((await t.call('GET', `/api/estimates/${id}`, { as: C2 })).status, 403);
    assert.equal((await t.call('PATCH', `/api/estimates/${id}`, { as: C2, body: sample() })).status, 403);
  } finally {
    await t.close();
  }
});

test('인증: 토큰 없이 보호 API를 호출하면 401이다', async () => {
  const t = await setup();
  try {
    const res = await t.call('GET', '/api/estimates');
    assert.equal(res.status, 401);
    assert.equal(res.data.code, 'TOKEN_REQUIRED');
  } finally {
    await t.close();
  }
});

test('입력: 금액이 음수이거나 항목이 없으면 400이다', async () => {
  const t = await setup();
  try {
    const noItems = await t.call('POST', '/api/estimates', { as: C1, body: { title: '빈 견적', items: [] } });
    assert.equal(noItems.status, 400);
    const negative = await t.call('POST', '/api/estimates', {
      as: C1,
      body: { title: '음수', items: [{ name: '도배', amount: -1 }] },
    });
    assert.equal(negative.status, 400);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM estimates').get().n, 0);
  } finally {
    await t.close();
  }
});
