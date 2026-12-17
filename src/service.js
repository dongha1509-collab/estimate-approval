import { badRequest, conflict, forbidden, notFound } from './errors.js';

const MAX_AMOUNT = 100_000_000;
export const CLAIM_DEADLINE_DAYS = 30;
export const STATUSES = ['DRAFT', 'SUBMITTED', 'REJECTED', 'APPROVED', 'COMPLETED', 'CLAIMED', 'CANCELLED'];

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

function record(db, estimateId, actorId, action, fromStatus, toStatus, note = null) {
  db.prepare(`INSERT INTO estimate_history (estimate_id, actor_id, action, from_status, to_status, note)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(estimateId, actorId, action, fromStatus, toStatus, note);
}

// 상태 변경 + 이력 기록. 반드시 tx() 안에서 호출한다.
// 현재 상태가 fromStates에 없으면 409를 낸다.
function changeStatus(db, actor, id, fromStates, toState, action, { extraSql = '', extraParams = [], note = null } = {}) {
  const current = loadEstimate(db, id);
  if (!fromStates.includes(current.status)) {
    throw conflict(`현재 상태(${current.status})에서는 이 작업을 할 수 없습니다.`);
  }
  const sets = ['status = ?', "updated_at = datetime('now')"];
  if (extraSql) sets.push(extraSql);
  const result = db
    .prepare(`UPDATE estimates SET ${sets.join(', ')} WHERE id = ? AND status = ?`)
    .run(toState, ...extraParams, id, current.status);
  if (result.changes === 0) {
    throw conflict(`현재 상태(${current.status})에서는 이 작업을 할 수 없습니다.`);
  }
  record(db, id, actor.id, action, current.status, toState, note);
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
  const comments = db.prepare(`
    SELECT c.body, c.created_at AS createdAt, u.name AS actorName
    FROM estimate_comments c JOIN users u ON u.id = c.actor_id
    WHERE c.estimate_id = ? ORDER BY c.id`).all(estimate.id);
  const history = db.prepare(`
    SELECT h.action, h.from_status AS fromStatus, h.to_status AS toStatus,
           h.note, h.created_at AS createdAt, u.name AS actorName
    FROM estimate_history h JOIN users u ON u.id = h.actor_id
    WHERE h.estimate_id = ? ORDER BY h.id`).all(estimate.id);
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
    history,
    comments,
    updatedAt: estimate.updated_at,
  };
}

// ---------- 조회 ----------

// 목록 조회: 시공사는 본인 견적만. status와 q(공사명 검색)로 거를 수 있다.
export function listEstimates(db, actor, { status, q } = {}) {
  const where = [];
  const params = [];
  if (actor.role === 'CONTRACTOR') {
    where.push('contractor_id = ?');
    params.push(actor.id);
  }
  if (status !== undefined) {
    if (typeof status !== 'string' || !STATUSES.includes(status)) throw badRequest('알 수 없는 상태입니다.');
    where.push('status = ?');
    params.push(status);
  }
  if (q !== undefined) {
    if (typeof q !== 'string' || q.trim().length > 50) throw badRequest('검색어는 50자 이하 문자열이어야 합니다.');
    const keyword = q.trim();
    if (keyword) {
      where.push('instr(title, ?) > 0');
      params.push(keyword);
    }
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM estimates ${whereSql} ORDER BY id DESC`).all(...params);
  return rows.map((row) => toDto(db, row));
}

export function getEstimate(db, actor, id) {
  const estimate = loadEstimate(db, id);
  if (actor.role === 'CONTRACTOR') assertOwner(actor, estimate);
  return toDto(db, estimate);
}

// ---------- 시공사 행동 ----------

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
    record(db, id, actor.id, 'CREATE', null, 'DRAFT');
    return id;
  });
}

// 수정: 작성 중·반려 상태에서만. 수정하면 작성 중으로 돌아간다.
export function updateEstimate(db, actor, id, body) {
  assertOwner(actor, loadEstimate(db, id));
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
    record(db, id, actor.id, 'EDIT', current.status, 'DRAFT');
  });
  return id;
}

// 승인 요청: 작성 중·반려 → 승인 대기
export function submitEstimate(db, actor, id) {
  assertOwner(actor, loadEstimate(db, id));
  tx(db, () => changeStatus(db, actor, id, ['DRAFT', 'REJECTED'], 'SUBMITTED', 'SUBMIT'));
}

// 견적 취소: 작성 중인 견적만. 승인 요청 이후에는 취소할 수 없다.
export function cancelEstimate(db, actor, id) {
  assertOwner(actor, loadEstimate(db, id));
  tx(db, () => changeStatus(db, actor, id, ['DRAFT'], 'CANCELLED', 'CANCEL'));
}

// 공사 완료 보고: 승인 → 공사 완료
export function completeEstimate(db, actor, id) {
  assertOwner(actor, loadEstimate(db, id));
  tx(db, () => changeStatus(db, actor, id, ['APPROVED'], 'COMPLETED', 'COMPLETE'));
}

// 청구: 공사 완료 → 청구 완료. 승인액 이하, 한 번만.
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
  const daysSinceComplete = db.prepare(`
    SELECT julianday('now') - julianday(created_at) AS days FROM estimate_history
    WHERE estimate_id = ? AND action = 'COMPLETE' ORDER BY id DESC LIMIT 1`).get(id)?.days;
  if (daysSinceComplete !== undefined && daysSinceComplete > CLAIM_DEADLINE_DAYS) {
    throw conflict(`공사 완료 후 ${CLAIM_DEADLINE_DAYS}일이 지나 청구할 수 없습니다.`);
  }
  tx(db, () => {
    changeStatus(db, actor, id, ['COMPLETED'], 'CLAIMED', 'CLAIM', { note: `${amount}원 청구` });
    db.prepare('INSERT INTO claims (estimate_id, amount) VALUES (?, ?)').run(id, amount);
  });
}

// ---------- 보험사 담당자 행동 ----------

// 승인: 승인 대기 → 승인, 승인액은 견적 합계
export function approveEstimate(db, actor, id) {
  assertAdjuster(actor);
  loadEstimate(db, id);
  tx(db, () => changeStatus(db, actor, id, ['SUBMITTED'], 'APPROVED', 'APPROVE', {
    extraSql: 'approved_amount = total_amount',
  }));
}

// 반려: 승인 대기 → 반려, 사유 필수
export function rejectEstimate(db, actor, id, body) {
  assertAdjuster(actor);
  loadEstimate(db, id);
  const reason = validateReason(body.reason);
  tx(db, () => changeStatus(db, actor, id, ['SUBMITTED'], 'REJECTED', 'REJECT', {
    extraSql: 'reject_reason = ?',
    extraParams: [reason],
    note: reason,
  }));
}

// 견적 복제: 기존 견적의 공사명·항목을 가져와 새 작성 중 견적을 만든다.
export function duplicateEstimate(db, actor, id) {
  const source = loadEstimate(db, id);
  assertOwner(actor, source);
  const items = db
    .prepare('SELECT name, amount FROM estimate_items WHERE estimate_id = ? ORDER BY id')
    .all(id)
    .map((row) => ({ name: row.name, amount: row.amount }));
  return tx(db, () => {
    const title = `${[...source.title].slice(0, 93).join('')} (복사)`;
    const result = db
      .prepare(`INSERT INTO estimates (contractor_id, title, status, total_amount)
                VALUES (?, ?, 'DRAFT', ?)`)
      .run(actor.id, title, sumAmount(items));
    const newId = Number(result.lastInsertRowid);
    insertItems(db, newId, items);
    record(db, newId, actor.id, 'CREATE', null, 'DRAFT', `#${id} 복제`);
    return newId;
  });
}

// 메모: 시공사는 본인 견적에만, 담당자는 모든 견적에 남길 수 있다
export function addComment(db, actor, id, body) {
  const estimate = loadEstimate(db, id);
  if (actor.role === 'CONTRACTOR') assertOwner(actor, estimate);
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (text.length < 1 || text.length > 500) throw badRequest('메모는 1~500자로 입력해야 합니다.');
  db.prepare('INSERT INTO estimate_comments (estimate_id, actor_id, body) VALUES (?, ?, ?)').run(id, actor.id, text);
}

// CSV 내보내기: 내가 볼 수 있는 견적만, 엑셀에서 한글이 깨지지 않도록 BOM을 붙인다
const STATUS_KO = {
  DRAFT: '작성 중', SUBMITTED: '승인 대기', REJECTED: '반려', APPROVED: '승인',
  COMPLETED: '공사 완료', CLAIMED: '청구 완료', CANCELLED: '취소',
};
export function exportCsv(db, actor) {
  const rows = listEstimates(db, actor);
  const escape = (value) => {
    const text = value == null ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [
    ['번호', '공사명', '상태', '견적 총액', '승인액', '청구액', '수정일시'],
    ...rows.map((r) => [r.id, r.title, STATUS_KO[r.status], r.totalAmount, r.approvedAmount, r.claim?.amount, r.updatedAt]),
  ].map((line) => line.map(escape).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
