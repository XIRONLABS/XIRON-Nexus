# XIRON 서버 — DAO 공동투표 + 법인 금고(Safe) API

XIRON NEXUS 앱의 DAO 투표와 금고 화면을 실제로 움직이는 서버입니다.
Node.js 22 + PostgreSQL(Supabase)로 동작하며, **개인키를 하나도 보관하지 않습니다.**

| 기능 | 방식 |
|---|---|
| 투표권 | XIRON `Transfer` 이벤트를 배포 블록부터 DB에 색인 → 제안별 기준 블록 시점 잔액 = 투표권 (1 XIRON = 1표). 아카이브 노드 불필요 |
| 체인 재구성(Reorg) | 색인한 블록 해시를 저장하고 매 주기 마지막 블록 해시를 체인과 비교, 10분마다 최근 3,000블록 재검증. 불일치 시 일치하는 블록까지 되감고 재색인. 기준 블록이 영향받은 제안은 투표 중지 + 결과 '무효' 처리 |
| 투표 | MetaMask EIP-712 서명(가스비 없음). 서버가 서명 복원 → 지갑당 1회(DB 기본키) → 표는 수정·삭제 불가(DB 트리거) |
| 이중투표 방지 | 기준 블록 이후 받은 토큰은 투표권 0. 같은 토큰을 다른 지갑으로 옮겨 다시 투표할 수 없음 |
| 제안 등록 | `DAO_ADMINS` 지갑의 EIP-712 서명만 허용. 본문 해시까지 서명에 포함 → 서명 후 내용 변경 불가 |
| 투표 제외 지갑 | 제안 등록 순간 제외 목록과 기준 블록 잔액을 제안별로 고정·공개. 이후 목록을 바꿔도 진행 중 투표의 투표권·정족수는 변하지 않음 |
| 정족수·참여율 | 투표권 총량 = 총발행량 − 제외 지갑(대표·금고) 잔액. 정족수 기본 4% |
| 금고 | Safe{Wallet} 소유자·기준·nonce를 체인에서 직접 조회, 잔액(XIRON·USDT·BNB·BTCB·ETH), 가격(PancakeSwap v2 + Chainlink BNB/USD) |
| 금고 거래 | 소유자가 서명한 SafeTx만 **Safe Queue Service**(api.safe.global/queue)로 제안·서명 전달. Safe 서비스에서 받은 거래·서명은 서버가 해시 재계산·서명자 복원으로 다시 검증. delegatecall·가스 환급 필드 차단. 집행은 기준 서명 수 충족 후 소유자가 직접 체인에 전송 |
| DAO ↔ 금고 | 금고 거래에 연결하는 DAO 제안은 **투표 종료 + 정족수 충족 + 가결 + 미취소 + 재구성 없음**일 때만 허용 (`REQUIRE_DAO_FOR_TREASURY=true`면 연결 필수). **DAO 결과만으로 자산은 절대 이동하지 않음** |
| DB 접속 보안 | Supabase 접속은 TLS 인증서 검증 필수 (`DATABASE_CA_CERT`) |

## 폴더

```
src/            서버 코드 (index.mjs = 시작점)
supabase/schema.sql   데이터베이스 설정 (Supabase SQL Editor에 붙여넣어 1회 실행)
scripts/        migrate.mjs (스키마 적용), find-deploy-block.mjs (배포 블록 찾기)
test/           자동 테스트 (모의 체인·모의 Safe 서비스, 실제 Safe 컨트랙트 로컬 실행, 앱 브라우저 E2E)
Dockerfile, render.yaml, .env.example
TEST_RESULTS.txt      마지막 테스트 결과
```

## 배포 순서 (약 30분)

### 1. Supabase
1. supabase.com → New project (리전: Seoul `ap-northeast-2` 권장). DB 비밀번호를 안전하게 보관.
2. 왼쪽 **SQL Editor** → `supabase/schema.sql` 전체를 붙여넣고 **Run**. (여러 번 실행해도 안전)
3. **Project Settings → Database → Connection string → URI**에서 **Session pooler** 주소를 복사 (Render·Railway 등 IPv4 환경에서는 pooler 사용).
   같은 화면의 **SSL Configuration → Download certificate**로 받은 인증서 내용 전체를 `DATABASE_CA_CERT`에 넣습니다. 없으면 서버가 DB에 접속하지 않습니다(인증서 검증 필수).
   → 이 값이 `DATABASE_URL` 입니다. **서버 환경변수에만** 넣고, 앱·홈페이지·깃허브에는 절대 넣지 마세요.
4. 이 서버는 Supabase의 `anon`/`service_role` 키를 쓰지 않습니다. 모든 테이블은 RLS가 켜져 있고 공개 API 권한이 없으므로, 브라우저에서 Supabase로 직접 접근할 수 없습니다.

### 2. 배포 블록 찾기 (1회)
```
npm install
ETHERSCAN_API_KEY=... npm run find-deploy-block
# 또는 아카이브 RPC가 있으면 BSC_RPC_URLS=... npm run find-deploy-block
```
출력된 `TOKEN_DEPLOY_BLOCK=` 값을 환경변수에 넣습니다. (BscScan의 컨트랙트 생성 트랜잭션에서 블록 번호를 직접 확인해도 됩니다.)

### 3. 서버 배포 (택1)
- **Render**: 이 폴더를 깃허브 저장소로 올린 뒤 render.com → New → Blueprint → `render.yaml` 선택 → 환경변수 입력.
- **Railway / Fly.io / 자체 서버**: `Dockerfile` 그대로 사용. 헬스체크 `GET /api/health`.
- **로컬 확인**: `cp .env.example .env` → 값 입력 → `node --env-file=.env src/index.mjs`

필수 환경변수: `DATABASE_URL`, `TOKEN_DEPLOY_BLOCK`, `BSC_RPC_URLS`(유료 RPC 권장), `DAO_ADMINS`, `DAO_EXCLUDED_VOTERS`.
금고 사용 시: `SAFE_ADDRESS`, `SAFE_API_KEY`(developer.safe.global에서 발급, 서버 전용).
전체 목록과 설명은 `.env.example` 참고.

### 4. 앱 연결 — 두 가지 방법
- **(권장) 같은 주소에서 운영**: `APP_DIR`에 `XIRON-website` 폴더 경로를 지정하면 서버가 홈페이지와 `/app/`을 함께 제공하고, 앱 설정의 `"api": null`을 자동으로 `"/"`(같은 서버)로 바꿉니다. CORS 설정이 필요 없습니다. 도메인(www.xiron.io)을 이 서버에 연결하세요.
- **홈페이지를 다른 곳에 호스팅**: `app/index.html`의 `xiron-config`에서 `"api": "https://<서버 주소>"`로 바꾸고, 서버 `CORS_ORIGINS`에 홈페이지 주소를 넣습니다.

### 5. 첫 실행 확인
- `GET /api/config` → `tokenVerified: true`, `indexedBlock`이 계속 올라가는지 확인 (처음에는 배포 블록부터 따라잡는 데 시간이 걸립니다).
- `tokenVerified`가 false면 실제 컨트랙트 코드가 검토된 XIRON.sol과 다르다는 뜻이며, 이때 DAO 쓰기(제안·투표)는 자동으로 막힙니다.

## 보안 원칙
- 서버·앱 어디에도 개인키·복구문구 입력란이 없습니다. 모든 서명은 사용자의 MetaMask에서 사용자가 직접 승인합니다.
- 서버는 서명을 **검증·전달만** 하며 자산을 움직일 권한이 없습니다. 금고 집행은 Safe 기준(2-of-3) 서명이 모여야만 Safe 컨트랙트가 허용합니다.
- 비밀값(`DATABASE_URL`, `SAFE_API_KEY`, `ETHERSCAN_API_KEY`)은 서버 환경변수에만 둡니다.
- 요청 제한: IP당 분당 읽기 300 / 쓰기 30 (`RATE_LIMIT_GET`, `RATE_LIMIT_POST`).
- 회사·금고 지갑은 `DAO_EXCLUDED_VOTERS`로 투표에서 제외하세요. 현재 공급량 대부분이 대표 지갑에 있으므로, 제외하지 않으면 한 지갑이 모든 투표를 결정합니다.

## API 요약
| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | /api/health · /api/config | 상태, 색인 진행(lastBlock·head·lag·lastError·reorgs), 토큰 검증, 배포 블록·배포 거래, DAO·금고 설정 |
| GET | /api/history/:address?before= | 지갑의 XIRON 거래 내역(색인) |
| GET | /api/dao/proposals?state=all\|open\|past&category= | 제안 목록(집계 포함) |
| GET | /api/dao/proposals/:id?voter= | 상세 + 내 투표권·내 투표 |
| GET | /api/dao/proposals/:id/votes | 개별 투표(서명 포함, 누구나 재검증 가능) |
| GET | /api/dao/snapshot | 새 제안용 기준 블록 |
| POST | /api/dao/proposals · /api/dao/proposals/:id/cancel | 관리자 서명 제안·취소 |
| POST | /api/dao/votes | 서명 투표 |
| GET | /api/treasury · /queue · /history | 금고 잔액·평가액·비중, 승인 대기, 입출금 |
| POST | /api/treasury/propose · /confirm | 소유자 서명 거래 제안·추가 서명 |

## 테스트
```
npm test            # DB·DAO·금고·재구성 54개 + 정적 호스팅 4개
npm run test:safe   # 실제 Safe v1.4.1 컨트랙트를 로컬 EVM에 배포해 2-of-3 집행 검증 (테스트 도구를 임시 설치)
npm run test:e2e    # 앱 브라우저 E2E 42개 (Python Playwright + Chromium 필요, 앱을 먼저 빌드)
```
모든 테스트는 모의 체인·로컬 EVM에서 실행되며 메인넷·실제 Supabase·실제 Safe에는 접근하지 않습니다.
