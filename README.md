# 공사 견적 승인 서비스

시공사가 공사 견적을 작성해 보험사 담당자에게 승인을 요청하고, 승인 후 공사 완료 보고와 공사대금 청구까지 처리하는 웹 서비스입니다. 웹서비스설계 Term Project입니다.

- 기술: Node.js 22.13 이상, Express 5, SQLite(`node:sqlite`), JWT 인증, Vue 3 (CDN)
- 모든 데이터는 가상 데이터입니다.

## 1. 설치

```bash
npm install
```

## 2. 환경변수

`.env.example`을 참고해 환경변수를 지정합니다.

| 이름 | 설명 | 예시 |
|---|---|---|
| `JWT_SECRET` | 토큰 서명 키 (필수, 저장소에 넣지 않음) | 32자 이상 임의 문자열 |
| `PORT` | 서버 포트 | `3000` |
| `HOST` | 바인드 주소 | `0.0.0.0` |
| `DB_FILE` | SQLite 파일 경로 | `data/estimate.sqlite` |
| `DEMO_ACCOUNTS` | 시연 계정 생성 여부 | `true` |

## 3. 실행

```bash
JWT_SECRET=your-secret-value npm start
```

브라우저에서 `http://127.0.0.1:3000`을 엽니다. DB 파일은 첫 실행 때 자동으로 만들어지고 테이블과 시연 계정이 준비됩니다.

## 4. 시연 계정

| 역할 | 이메일 | 비밀번호 |
|---|---|---|
| 시공사 A | contractor@test.local | Contractor!2026 |
| 시공사 B | contractor2@test.local | Contractor!2026 |
| 보험사 담당자 | adjuster@test.local | Adjuster!2026 |

## 5. 테스트

```bash
npm test
```

테스트는 메모리 DB에서 실행되며 실제 데이터 파일을 건드리지 않습니다.

## 6. 업무 규칙

| 행동 | 실행 주체 | 허용 상태 | 추가 조건 |
|---|---|---|---|
| 작성·수정 | 시공사 본인 | 작성 중, 반려 | 항목 1개 이상, 금액 1~1억 원 정수 |
| 승인 요청 | 시공사 본인 | 작성 중, 반려 | - |
| 견적 취소 | 시공사 본인 | 작성 중 | 승인 요청 후에는 취소 불가 |
| 승인 | 보험사 담당자 | 승인 대기 | 승인액 = 견적 합계 |
| 반려 | 보험사 담당자 | 승인 대기 | 사유 필수 (1~300자) |
| 공사 완료 보고 | 시공사 본인 | 승인 | - |
| 청구 | 시공사 본인 | 공사 완료 | 승인액 이하, 한 번만, 공사 완료 후 30일 이내 |
| 복제 | 시공사 본인 | 모든 상태 | 공사명과 항목을 복사해 작성 중 견적 생성 |
| 메모 | 시공사(본인 견적), 담당자 | 모든 상태 | 1~500자 |

상태 전이: `작성 중 → 승인 대기 → 승인 → 공사 완료 → 청구 완료`, 승인 대기에서 `반려`로 갈 수 있고 반려된 견적은 수정 후 다시 요청할 수 있습니다. 작성 중 견적은 `취소`로 끝낼 수 있습니다.

모든 상태 변경은 `estimate_history` 테이블에 누가, 언제, 어떤 상태에서 어떤 상태로 바꿨는지 기록됩니다. 화면의 "변경 이력"에서 볼 수 있습니다.

## 7. API

| Method | 경로 | 설명 |
|---|---|---|
| POST | `/api/auth/login` | 로그인, JWT 발급 |
| GET | `/api/estimates?status=SUBMITTED&q=도배` | 목록 (시공사는 본인 것만, 상태·공사명 검색 가능) |
| POST | `/api/estimates` | 견적 작성 |
| GET | `/api/estimates/:id` | 상세 |
| PATCH | `/api/estimates/:id` | 수정 (작성 중·반려 상태만) |
| POST | `/api/estimates/:id/submit` | 승인 요청 |
| POST | `/api/estimates/:id/approve` | 승인 (담당자) |
| POST | `/api/estimates/:id/reject` | 반려 (담당자, `reason` 필수) |
| POST | `/api/estimates/:id/cancel` | 견적 취소 (작성 중만) |
| POST | `/api/estimates/:id/duplicate` | 견적 복제 |
| POST | `/api/estimates/:id/comments` | 메모 등록 (`body` 필수) |
| GET | `/api/estimates/export.csv` | 내가 볼 수 있는 견적을 CSV로 내려받기 |
| POST | `/api/estimates/:id/complete` | 공사 완료 보고 |
| POST | `/api/estimates/:id/claim` | 청구 (`amount` 필수) |

오류 응답은 `{ "code": "...", "message": "..." }` 형식입니다. 권한 없음은 403, 상태 충돌은 409, 입력 오류는 400, 인증 실패는 401입니다.

## 8. 설계 요점

- **권한:** 역할과 소유권을 서버 서비스 계층에서 검사합니다. 화면에서 버튼을 숨기는 것만으로 막지 않습니다.
- **상태 변경:** `UPDATE ... WHERE status IN (...)` 조건부 갱신을 사용합니다. 변경된 행이 없으면 409를 냅니다. 같은 견적에 대한 중복 승인이나 중복 청구를 막습니다.
- **일관성:** 청구 기록 저장과 상태 변경은 하나의 트랜잭션입니다. `claims.estimate_id`에 UNIQUE 제약을 두어 DB 수준에서도 중복 청구를 막습니다.

## 9. 기존 DB 파일 주의 (상태 `CANCELLED` 추가 시점 기준)

상태 `CANCELLED`가 추가되어 스키마가 바뀌었습니다. 이전 버전으로 만든 `data/estimate.sqlite`가 있다면 서버를 끄고 `data` 폴더를 지운 뒤 다시 실행하세요. 시연용 데이터만 저장되므로 지워도 괜찮습니다.

## 10. 제한사항

- 관리자 역할과 청구 취소 기능은 구현하지 않았습니다.
- 견적 취소는 작성 중인 견적에만 가능하며, 승인 요청 이후 취소는 담당자와 협의하는 것으로 가정했습니다.
- 실제 보험사 연동과 개인정보 처리는 하지 않습니다.
- 시연 계정 비밀번호는 공개되어 있으므로 실제 운영 시에는 `DEMO_ACCOUNTS=false`로 설정해야 합니다.
