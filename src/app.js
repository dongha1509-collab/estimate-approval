import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { login, requireAuth } from './auth.js';
import { AppError, badRequest } from './errors.js';
import * as svc from './service.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');

function parseId(value) {
  if (!/^[1-9]\d*$/.test(value)) throw badRequest('잘못된 ID 형식입니다.');
  return Number(value);
}

export function createApp({ db, jwtSecret }) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(publicDir));

  app.post('/api/auth/login', login(db, jwtSecret));

  const auth = requireAuth(db, jwtSecret);
  app.use('/api/estimates', auth);

  app.get('/api/estimates', (req, res) => {
    res.json(svc.listEstimates(db, req.actor, { status: req.query.status, q: req.query.q }));
  });

  app.post('/api/estimates', (req, res) => {
    const id = svc.createEstimate(db, req.actor, req.body ?? {});
    res.status(201).location(`/api/estimates/${id}`).json(svc.getEstimate(db, req.actor, id));
  });

  // 주의: 정적 경로(export.csv)는 :id 경로보다 먼저 등록해야 한다
  app.get('/api/estimates/export.csv', (req, res) => {
    res.type('text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="estimates.csv"');
    res.send(svc.exportCsv(db, req.actor));
  });

  app.get('/api/estimates/:id', (req, res) => {
    res.json(svc.getEstimate(db, req.actor, parseId(req.params.id)));
  });

  app.patch('/api/estimates/:id', (req, res) => {
    const id = parseId(req.params.id);
    svc.updateEstimate(db, req.actor, id, req.body ?? {});
    res.json(svc.getEstimate(db, req.actor, id));
  });

  // 상태 변경 행동: 실행 후 최신 견적을 돌려준다
  const action = (name, run) => {
    app.post(`/api/estimates/:id/${name}`, (req, res) => {
      const id = parseId(req.params.id);
      run(db, req.actor, id, req.body ?? {});
      res.json(svc.getEstimate(db, req.actor, id));
    });
  };
  action('submit', svc.submitEstimate);
  action('approve', svc.approveEstimate);
  action('reject', svc.rejectEstimate);
  action('complete', svc.completeEstimate);
  action('cancel', svc.cancelEstimate);

  app.post('/api/estimates/:id/duplicate', (req, res) => {
    const newId = svc.duplicateEstimate(db, req.actor, parseId(req.params.id));
    res.status(201).location(`/api/estimates/${newId}`).json(svc.getEstimate(db, req.actor, newId));
  });
  action('claim', svc.claimEstimate);

  app.post('/api/estimates/:id/comments', (req, res) => {
    const id = parseId(req.params.id);
    svc.addComment(db, req.actor, id, req.body ?? {});
    res.status(201).json(svc.getEstimate(db, req.actor, id));
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ code: 'NOT_FOUND', message: '요청한 API가 없습니다.' });
  });

  // 오류 처리 미들웨어: 예외를 HTTP 응답으로 바꾼다
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ code: err.code, message: err.message });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ code: 'BAD_INPUT', message: 'JSON 형식이 잘못되었습니다.' });
    }
    if (err.status && err.status < 500) {
      return res.status(err.status).json({ code: 'BAD_INPUT', message: '요청을 처리할 수 없습니다.' });
    }
    console.error(err);
    res.status(500).json({ code: 'INTERNAL', message: '서버 처리 중 오류가 발생했습니다.' });
  });

  return app;
}
