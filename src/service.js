import { badRequest, conflict, forbidden, notFound } from './errors.js';

const MAX_AMOUNT = 100_000_000;

// ---------- 입력 검증 ----------

export function validateTitle(title) {
  if (typeof title !== 'string') throw badRequest('공사명은 문자열이어야 합니다.');
  const trimmed = title.trim();
  if (trimmed.length < 1 || trimmed.length > 100) throw badRequest('공사명은 1~100자여야 합니다.');
  return trimmed;
}

export function validateItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw badRequest('공사 항목은 1개 이상이어야 합니다.');
  }
  return items.map((item) => {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const amount = item?.amount;
    if (name.length < 1 || name.length > 100) throw badRequest('항목명은 1~100자여야 합니다.');
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_AMOUNT) {
      throw badRequest('금액은 1~100,000,000원 사이의 정수여야 합니다.');
    }
    return { name, amount };
  });
}

export function validateReason(reason) {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (trimmed.length < 1 || trimmed.length > 300) throw badRequest('반려 사유는 1~300자로 입력해야 합니다.');
  return trimmed;
}

// ---------- 공통 도우미 ----------

// 여러 변경을 하나의 트랜잭션으로 묶는다. 실패하면 전부 되돌린다.
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function loadEstimate(db, id) {
  const row = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
  if (!row) throw notFound();
  return row;
}

function assertOwner(actor, estimate) {
  if (actor.role !== 'CONTRACTOR' || estimate.contractor_id !== actor.id) throw forbidden();
}

function assertAdjuster(actor) {
  if (actor.role !== 'ADJUSTER') throw forbidden('보험사 담당자만 실행할 수 있습니다.');
}

// 조건부 갱신: 현재 상태가 fromStates 중 하나일 때만 변경한다.
// 변경된 행이 0개면 다른 요청이 먼저 상태를 바꾼 것이므로 409를 낸다.
function changeStatus(db, id, fromStates, setSql, params = []) {
  const placeholders = fromStates.map(() => '?').join(', ');
  const result = db
    .prepare(`UPDATE estimates SET ${setSql}, updated_at = datetime('now')
              WHERE id = ? AND status IN (${placeholders})`)
    .run(...params, id, ...fromStates);
  if (result.changes === 0) {
    const current = loadEstimate(db, id);
    throw conflict(`현재 상태(${current.status})에서는 이 작업을 할 수 없습니다.`);
  }
}

function sumAmount(items) {
  return items.reduce((total, item) => total + item.amount, 0);
}

function insertItems(db, estimateId, items) {
  const insert = db.prepare('INSERT INTO estimate_items (estimate_id, name, amount) VALUES (?, ?, ?)');
  for (const item of items) insert.run(estimateId, item.name, item.amount);
}

function toDto(db, estimate) {
  const items = db
    .prepare('SELECT name, amount FROM estimate_items WHERE estimate_id = ? ORDER BY id')
    .all(estimate.id);
  const claim = db
    .prepare('SELECT amount, created_at AS createdAt FROM claims WHERE estimate_id = ?')
    .get(estimate.id) ?? null;
  return {
    id: estimate.id,
    title: estimate.title,
    status: estimate.status,
    contractorId: estimate.contractor_id,
    totalAmount: estimate.total_amount,
    approvedAmount: estimate.approved_amount,
    rejectReason: estimate.reject_reason,
    items,
    claim,
    updatedAt: estimate.updated_at,
  };
}

// ---------- 조회 ----------

export function listEstimates(db, actor) {
  const rows = actor.role === 'CONTRACTOR'
    ? db.prepare('SELECT * FROM estimates WHERE contractor_id = ? ORDER BY id DESC').all(actor.id)
    : db.prepare('SELECT * FROM estimates ORDER BY id DESC').all();
  return rows.map((row) => toDto(db, row));
}

export function getEstimate(db, actor, id) {
  const estimate = loadEstimate(db, id);
  if (actor.role === 'CONTRACTOR') assertOwner(actor, estimate);
  return toDto(db, estimate);
}

// ---------- 시공사 행동 ----------

// 작성: 누구나 시공사라면 DRAFT 상태로 생성
export function createEstimate(db, actor, body) {
  if (actor.role !== 'CONTRACTOR') throw forbidden('시공사만 견적을 작성할 수 있습니다.');
  const title = validateTitle(body.title);
  const items = validateItems(body.items);
  return tx(db, () => {
    const result = db
      .prepare(`INSERT INTO estimates (contractor_id, title, status, total_amount)
                VALUES (?, ?, 'DRAFT', ?)`)
      .run(actor.id, title, sumAmount(items));
    const id = Number(result.lastInsertRowid);
    insertItems(db, id, items);
    return id;
  });
}

// 수정: DRAFT 또는 REJECTED 상태에서만 가능. 수정하면 DRAFT로 돌아간다.
export function updateEstimate(db, actor, id, body) {
  const before = loadEstimate(db, id);
  assertOwner(actor, before);
  const title = validateTitle(body.title);
  const items = validateItems(body.items);
  tx(db, () => {
    const current = loadEstimate(db, id);
    if (!['DRAFT', 'REJECTED'].includes(current.status)) {
      throw conflict(`현재 상태(${current.status})에서는 수정할 수 없습니다.`);
    }
    db.prepare(`UPDATE estimates
                SET title = ?, total_amount = ?, status = 'DRAFT', reject_reason = NULL,
                    updated_at = datetime('now')
                WHERE id = ?`)
      .run(title, sumAmount(items), id);
    db.prepare('DELETE FROM estimate_items WHERE estimate_id = ?').run(id);
    insertItems(db, id, items);
  });
  return id;
}

// 승인 요청: DRAFT 또는 REJECTED → SUBMITTED
export function submitEstimate(db, actor, id) {
  const estimate = loadEstimate(db, id);
  assertOwner(actor, estimate);
  tx(db, () => changeStatus(db, id, ['DRAFT', 'REJECTED'], "status = 'SUBMITTED'"));
}

// 공사 완료 보고: APPROVED → COMPLETED
export function completeEstimate(db, actor, id) {
  const estimate = loadEstimate(db, id);
  assertOwner(actor, estimate);
  tx(db, () => changeStatus(db, id, ['APPROVED'], "status = 'COMPLETED'"));
}

// 청구: COMPLETED → CLAIMED, 승인액 이하, 한 번만
export function claimEstimate(db, actor, id, body) {
  const estimate = loadEstimate(db, id);
  assertOwner(actor, estimate);
  if (estimate.status !== 'COMPLETED') {
    throw conflict(`현재 상태(${estimate.status})에서는 청구할 수 없습니다.`);
  }
  const amount = body.amount;
  if (!Number.isInteger(amount) || amount < 1 || amount > estimate.approved_amount) {
    throw badRequest(`청구 금액은 1원 이상 ${estimate.approved_amount}원 이하여야 합니다.`);
  }
  tx(db, () => {
    changeStatus(db, id, ['COMPLETED'], "status = 'CLAIMED'");
    db.prepare('INSERT INTO claims (estimate_id, amount) VALUES (?, ?)').run(id, amount);
  });
}

// ---------- 보험사 담당자 행동 ----------

// 승인: SUBMITTED → APPROVED, 승인액은 견적 합계
export function approveEstimate(db, actor, id) {
  assertAdjuster(actor);
  loadEstimate(db, id);
  tx(db, () =>
    changeStatus(db, id, ['SUBMITTED'], "status = 'APPROVED', approved_amount = total_amount"));
}

// 반려: SUBMITTED → REJECTED, 사유 필수
export function rejectEstimate(db, actor, id, body) {
  assertAdjuster(actor);
  loadEstimate(db, id);
  const reason = validateReason(body.reason);
  tx(db, () =>
    changeStatus(db, id, ['SUBMITTED'], "status = 'REJECTED', reject_reason = ?", [reason]));
}
