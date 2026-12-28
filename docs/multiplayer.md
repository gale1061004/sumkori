# 숨소리 멀티플레이 — GitHub + Render 배포

클라우드 컴퓨터 없이 GitHub와 Render만 사용합니다. 정적 클라이언트만으로는 WebSocket 서버가 실행되지 않으므로,
Render Web Service가 `server/authoritative_server.mjs`를 실행하고 빌드된 클라이언트(`dist/`)를 같은 오리진에서 서빙합니다.

## 배포 절차 (Render)

1. 이 저장소를 GitHub에 푸시합니다.
2. Render 대시보드에서 **New Web Service** → GitHub 저장소 연결 → `render.yaml` Blueprint를 적용합니다.
   - Build: `pnpm install --frozen-lockfile && pnpm build`
   - Start: `node server/authoritative_server.mjs`
   - Health check: `/health`
3. 환경변수 `ADMIN_CODE`를 설정합니다 (관리자 페이지 `/admin/` 코드). `ALLOWED_ORIGINS`는 기본값(빈 값 = 모든 오리진 허용)이며,
   필요하면 클라이언트 오리진을 쉼표로 지정합니다.
4. 배포 URL에서 게임을 열고 **멀티플레이** 버튼으로 로비에 들어갑니다. 같은 오리진이라 `wss://` 자동 연결됩니다
   (`public/multiplayer/bootstrap.json`의 `signalingUrl`이 비어 있으면 현재 오리진의 `/ws`를 사용).

로컬 테스트:

```bash
pnpm install
pnpm build          # dist/ 생성 (서버가 정적 파일 서빙)
pnpm start          # http://localhost:10000  (PORT 환경변수로 변경 가능)
pnpm test:server    # 두 클라이언트 프로토콜 테스트
```

## 프로토콜 개요

- `hello` (build `sumkori-multi-v1`, tab-scoped 토큰) → `welcome` (코인·보유·장착·카탈로그)
- `create_room` / `join_room` (팀코드 6자리, 비밀번호 선택, 비밀 방은 목록에서 숨김) → `joined` + `room` 스냅샷
- `list_rooms` → 공개 방 목록 (비밀 방 제외)
- `set_seeker` (방장만), `start_round` / `end_round` (방장만)
- `chat` 텍스트 채팅 (욕설 필터, 300자)
- `pose` 내 포즈 즉시 전송 (서버는 경계·속도·순번 검증 후 중계)
- `signal` WebRTC 음성 signaling 중계 (미디어는 peer-to-peer, STUN 사용)
- `catch` 술래의 잡기 주장 — 서버가 마지막 포즈 거리 2.6m 이내일 때만 `caught` 통보
- `shop_buy` / `shop_equip` 서버 장부 (코인·소유·장착을 서버가 소유)
- `admin_grant` 관리자 코드 검증 후 코인 지급

방장(호스트)은 비밀 방이어도 계속 자기 방에 들어갈 수 있습니다. 관리자 페이지는 `/admin/`이며
`GET /api/admin/rooms`는 `ADMIN_CODE` 헤더(`x-admin-code`)로만 접근합니다.

재연결: 토큰(sessionStorage)으로 90초 grace 안에 같은 좌석을 되돌려받습니다. 서버 재시작 시 방은 초기화됩니다.

## 클라이언트 책임 분리

- 각 클라이언트: 자기 플레이어 이동·애니메이션·렌더링 (서버 왕복 대기 없음)
- 서버: 방·좌석·라운드·술래·채팅 중계·음성 signaling·상점 장부·잡기 판정 (referee)
