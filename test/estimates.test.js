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

  return { db, call, close, base, tokenFor };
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

test('취소: 작성 중인 견적은 본인이 취소할 수 있고, 승인 요청 후에는 취소할 수 없다', async () => {
  const t = await setup();
  try {
    const created = await t.call('POST', '/api/estimates', { as: C1, body: sample() });
    const id = created.data.id;
    assert.equal((await t.call('POST', `/api/estimates/${id}/cancel`, { as: C2 })).status, 403);
    const cancelled = await t.call('POST', `/api/estimates/${id}/cancel`, { as: C1 });
    assert.equal(cancelled.data.status, 'CANCELLED');
    assert.equal((await t.call('POST', `/api/estimates/${id}/submit`, { as: C1 })).status, 409);

    const other = await t.call('POST', '/api/estimates', { as: C1, body: sample() });
    await t.call('POST', `/api/estimates/${other.data.id}/submit`, { as: C1 });
    assert.equal((await t.call('POST', `/api/estimates/${other.data.id}/cancel`, { as: C1 })).status, 409);
  } finally {
    await t.close();
  }
});

test('변경 이력: 상태가 바뀔 때마다 누가 어떤 상태로 바꿨는지 남는다', async () => {
  const t = await setup();
  try {
    const created = await t.call('POST', '/api/estimates', { as: C1, body: sample() });
    const id = created.data.id;
    await t.call('POST', `/api/estimates/${id}/submit`, { as: C1 });
    await t.call('POST', `/api/estimates/${id}/reject`, { as: ADJ, body: { reason: '항목 누락' } });
    await t.call('PATCH', `/api/estimates/${id}`, { as: C1, body: sample() });
    await t.call('POST', `/api/estimates/${id}/submit`, { as: C1 });
    await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ });
    await t.call('POST', `/api/estimates/${id}/complete`, { as: C1 });
    await t.call('POST', `/api/estimates/${id}/claim`, { as: C1, body: { amount: 500000 } });

    const detail = await t.call('GET', `/api/estimates/${id}`, { as: C1 });
    assert.deepEqual(
      detail.data.history.map((h) => h.action),
      ['CREATE', 'SUBMIT', 'REJECT', 'EDIT', 'SUBMIT', 'APPROVE', 'COMPLETE', 'CLAIM'],
    );
    const reject = detail.data.history.find((h) => h.action === 'REJECT');
    assert.equal(reject.actorName, '보험사 담당자');
    assert.equal(reject.note, '항목 누락');
  } finally {
    await t.close();
  }
});

test('목록 필터: 상태와 공사명으로 거를 수 있고, 잘못된 상태는 400이다', async () => {
  const t = await setup();
  try {
    const a = await t.call('POST', '/api/estimates', { as: C1, body: { title: '거실 도배', items: [{ name: '도배', amount: 100 }] } });
    await t.call('POST', '/api/estimates', { as: C1, body: { title: '주방 타일', items: [{ name: '타일', amount: 100 }] } });
    await t.call('POST', `/api/estimates/${a.data.id}/submit`, { as: C1 });

    const submitted = await t.call('GET', '/api/estimates?status=SUBMITTED', { as: C1 });
    assert.equal(submitted.data.length, 1);
    assert.equal(submitted.data[0].title, '거실 도배');

    const byTitle = await t.call('GET', `/api/estimates?q=${encodeURIComponent('타일')}`, { as: ADJ });
    assert.equal(byTitle.data.length, 1);
    assert.equal(byTitle.data[0].title, '주방 타일');

    assert.equal((await t.call('GET', '/api/estimates?status=NOPE', { as: C1 })).status, 400);
  } finally {
    await t.close();
  }
});

test('복제: 본인 견적을 복사해 작성 중 상태의 새 견적을 만든다', async () => {
  const t = await setup();
  try {
    const created = await t.call('POST', '/api/estimates', { as: C1, body: sample() });
    const copy = await t.call('POST', `/api/estimates/${created.data.id}/duplicate`, { as: C1 });
    assert.equal(copy.status, 201);
    assert.equal(copy.data.status, 'DRAFT');
    assert.equal(copy.data.totalAmount, 500000);
    assert.equal(copy.data.items.length, 2);
    assert.match(copy.data.title, /\(복사\)$/);
    assert.equal((await t.call('POST', `/api/estimates/${created.data.id}/duplicate`, { as: C2 })).status, 403);
  } finally {
    await t.close();
  }
});

test('메모: 시공사는 본인 견적에만, 담당자는 어디에나 메모를 남길 수 있다', async () => {
  const t = await setup();
  try {
    const created = await t.call('POST', '/api/estimates', { as: C1, body: sample() });
    const id = created.data.id;
    const mine = await t.call('POST', `/api/estimates/${id}/comments`, { as: C1, body: { body: '현장 사진 추가할게요' } });
    assert.equal(mine.status, 201);
    assert.equal(mine.data.comments.length, 1);
    assert.equal(mine.data.comments[0].actorName, '시공사 A');
    assert.equal((await t.call('POST', `/api/estimates/${id}/comments`, { as: C2, body: { body: '남의 견적' } })).status, 403);
    assert.equal((await t.call('POST', `/api/estimates/${id}/comments`, { as: ADJ, body: { body: '확인했습니다' } })).status, 201);
    assert.equal((await t.call('POST', `/api/estimates/${id}/comments`, { as: C1, body: { body: '   ' } })).status, 400);
  } finally {
    await t.close();
  }
});

test('청구 기한: 공사 완료 후 30일이 지나면 청구할 수 없다', async () => {
  const t = await setup();
  try {
    const id = await submittedEstimate(t);
    await t.call('POST', `/api/estimates/${id}/approve`, { as: ADJ });
    await t.call('POST', `/api/estimates/${id}/complete`, { as: C1 });
    t.db.prepare("UPDATE estimate_history SET created_at = datetime('now', '-31 days') WHERE estimate_id = ? AND action = 'COMPLETE'").run(id);
    const late = await t.call('POST', `/api/estimates/${id}/claim`, { as: C1, body: { amount: 500000 } });
    assert.equal(late.status, 409);
    assert.match(late.data.message, /30일/);
    assert.equal((await t.call('GET', `/api/estimates/${id}`, { as: C1 })).data.status, 'COMPLETED');
  } finally {
    await t.close();
  }
});

test('CSV: 내 견적만 내려받을 수 있고 헤더와 공사명이 들어 있다', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/estimates', { as: C1, body: { title: '쉼표, 포함 공사', items: [{ name: '도배', amount: 100 }] } });
    await t.call('POST', '/api/estimates', { as: C2, body: { title: '다른 시공사 공사', items: [{ name: '도배', amount: 100 }] } });
    const res = await fetch(`${t.base}/api/estimates/export.csv`, {
      headers: { Authorization: `Bearer ${await t.tokenFor(C1)}` },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    const body = await res.text();
    assert.match(body, /번호,공사명,상태/);
    assert.match(body, /"쉼표, 포함 공사"/);
    assert.doesNotMatch(body, /다른 시공사 공사/);
  } finally {
    await t.close();
  }
});
