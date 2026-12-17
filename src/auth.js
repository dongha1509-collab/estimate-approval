import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { badRequest } from './errors.js';

const ISSUER = 'estimate-approval';
const AUDIENCE = 'estimate-api';

function deny(res, code) {
  return res
    .set('WWW-Authenticate', 'Bearer')
    .status(401)
    .json({ code, message: '다시 로그인하세요.' });
}

export function login(db, secret) {
  return (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      throw badRequest('이메일과 비밀번호를 입력하세요.');
    }
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ code: 'INVALID_CREDENTIALS', message: '이메일 또는 비밀번호가 맞지 않습니다.' });
    }
    const accessToken = jwt.sign({}, secret, {
      algorithm: 'HS256',
      subject: String(user.id),
      issuer: ISSUER,
      audience: AUDIENCE,
      expiresIn: '2h',
    });
    res.json({ accessToken, user: { id: user.id, name: user.name, role: user.role } });
  };
}

export function requireAuth(db, secret) {
  return (req, res, next) => {
    const match = /^Bearer ([^\s]+)$/.exec(req.get('Authorization') ?? '');
    if (!match) return deny(res, 'TOKEN_REQUIRED');

    let payload;
    try {
      payload = jwt.verify(match[1], secret, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: AUDIENCE,
      });
    } catch (error) {
      return deny(res, error.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN');
    }

    const user = db
      .prepare('SELECT id, name, role FROM users WHERE id = ?')
      .get(Number(payload.sub));
    if (!user) return deny(res, 'INVALID_TOKEN');

    req.actor = user;
    next();
  };
}
