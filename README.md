# 📈 5주선 전략 (웹 배포용 프로젝트)

피클 앱 없이 PC·모바일 브라우저 링크로 바로 열어 쓸 수 있는 **5주선 전략** 웹 버전입니다.
👉 https://5w-strategy.pages.dev

## 주요 기능
- **비로그인 테스트**: 링크를 열면 아무 자료도 없는 빈 상태로 시작하며, 시세 조회·종목 추가·예수금 계산·원형그래프까지 로그인 없이 바로 쓸 수 있습니다.
- **내 자료 저장하기 (아이디·비밀번호)**: 우측 상단 `💾 내 자료 저장하기`로 아이디를 만들면 지금 입력한 자료가 서버(Supabase)에 저장되고, 다음 방문부터 자동 로그인됩니다. 다른 사람 자료는 볼 수 없습니다.
- **주봉 5주선 판정**: 관심 지수별 현재가·5주선·이격도와 함께, 이번 주에 5주선을 **돌파 ▲ / 이탈 ▼** 했는지 표시합니다.
- **🧭 오늘의 권장 비중 (5주선 × VIX 조화 전략)**: 맨 위 배너가 기준 지수(QQQ 기본, SOXX·SPY 전환 가능)의 주봉 5주선 상태와 CBOE VIX를 조합해 4단계 권장 비중을 신호등처럼 보여 줍니다.
  - 5주선 위 + VIX > 16 → **100% 풀보유** / 5주선 위 + VIX ≤ 16 → **주식 70% · 현금 30%**
  - 5주선 아래 + VIX ≥ 20 → **50% 공포 선진입** / 5주선 아래 + VIX < 20 → **0% 현금 관망**
  - 버퍼(0% / ±1% / ±2%)를 켜면 5주선 ±버퍼 안쪽은 **기존 비중 유지**로 표시합니다.
- **VIX 구간 배지**: VIX 숫자 아래에 `16↓ 안도(현금확보)` · `16~20 중립` · `20↑ 공포(선진입)` 배지를 붙입니다.
- **권장 비중 vs 내 실제 비중**: `💎 보유자산` 탭에서 내 주식 비중과 오늘의 권장 비중을 나란히 비교하고, 차액을 원화 금액(현금화 권장 / 매수 여유)으로 알려 줍니다.
- **화면 내 알림 배지**: 상단에 조건이 맞은 알림(5주선 돌파/이탈, VIX, VIX 20 돌파·16 하회, 공포·탐욕, RSI 과매도)을 칩으로 보여 줍니다.
- **알림 설정 + 웹 푸시**: `🔔 알림`에서 항목별 켜기/끄기와 기준값을 정하고, `푸시 알림 켜기`를 누르면 창을 닫아도 알림을 받습니다. **이메일은 수집·발송하지 않습니다.** VIX 20 돌파·VIX 16 하회는 전일 종가 대비 **새로 넘어선 순간**에만 알립니다(`scripts/push_check.py`).
  - 로그인 상태: 알림 설정이 `ma5_portfolios.data.alerts`에 함께 저장됩니다.
  - 비로그인: 브라우저 `localStorage`에 저장됩니다.
- **방문자 통계**: Cloudflare Web Analytics(무료, 쿠키 없음)로 집계합니다.
- **요청사항 · 건의해요**: `전략·사용법·Q&A` 탭 아래에서 기능 요청·불편 사항을 남길 수 있고, 최근 의견이 목록으로 보입니다. 별도 테이블 없이 예약 계정 `__feedback__`의 포트폴리오 한 줄에 최근 100개까지 담습니다 (로그인용 계정이 아니며 `/api/auth`에서 가입·로그인이 막혀 있습니다).

## 구조
```
public/                 화면(정적) — index.html, sw.js, manifest.json, 아이콘
functions/api/          Cloudflare Pages Functions
  dashboard.js          시세·5주선·RSI·공포탐욕 계산
  push.js               푸시 구독 저장/해제 + 점검 스크립트용 tick/report
  feedback.js           요청사항·건의 저장/목록 (예약 계정 __feedback__ 사용)
  auth.js, portfolio.js 아이디 저장·로그인
scripts/
  push_check.py         15분마다 조건 점검 후 pywebpush 발송 (GitHub Actions가 실행)
  vapid_gen.py          VAPID 키쌍 생성기 (개발용)
.github/workflows/push-check.yml   스케줄 실행 정의
supabase_schema.sql     테이블 정의 (ma5_users·ma5_portfolios·ma5_push_subscriptions)
```

## 알림(웹 푸시) 동작 방식
1. 브라우저가 만든 `PushSubscription`(endpoint + p256dh/auth)과 알림 설정을 `POST /api/push`(action=`subscribe`)로 보내면 Supabase `ma5_push_subscriptions`에 한 줄로 저장됩니다.
2. GitHub Actions가 15분마다 `scripts/push_check.py`를 실행합니다.
   - Yahoo Finance 주봉으로 5주선 돌파/이탈, 일봉으로 RSI(14), `^VIX`, CNN 공포·탐욕 지수를 계산합니다.
   - 구독 목록은 `POST /api/push`(action=`tick`)로 받아 옵니다. 이 요청은 **VAPID 개인키로 서명한 짧은 토큰(ES256)** 으로 인증하므로 Supabase `service_role` 키는 GitHub에 두지 않습니다.
   - 조건이 맞은 구독자에게만 `pywebpush`로 보내고, 같은 조건의 반복 발송은 쿨다운(일반 12시간 / 5주선 72시간)으로 막습니다.
   - 푸시 서비스가 404/410을 주면(브라우저에서 구독 해제) 그 구독을 지웁니다.
3. 브라우저는 `public/sw.js` 서비스 워커로 창이 닫혀 있어도 알림을 표시합니다.

### 필요한 GitHub Actions 시크릿
| 이름 | 값 |
| --- | --- |
| `VAPID_PRIVATE_KEY` | VAPID 개인키 PEM (절대 코드에 넣지 마세요) |
| `VAPID_SUBJECT` | `https://5w-strategy.pages.dev` (끝 슬래시 없이) |

프론트에 들어 있는 공개키(`public/index.html`의 `VAPID_PUBLIC_KEY`)와 위 개인키는 한 쌍입니다. 키를 새로 만들려면
`python3 scripts/vapid_gen.py`로 생성해 공개키는 `index.html`, 개인키는 GitHub 시크릿에 넣습니다.

### 수동 테스트
Actions → `5주선 알림 체크` → **Run workflow** 에서 `test`를 켜고 실행하면, 조건과 상관없이 구독자 전원에게 테스트 알림을 보냅니다.
로컬에서는 `DRY_RUN=1`로 발송 없이 계산만 확인할 수 있습니다.

> 참고: 이 저장소의 자동 커밋 도구(Pickle GitHub 앱)에는 `workflows` 쓰기 권한이 없어 `.github/workflows/` 파일은 `git push`로 올릴 수 없습니다. 워크플로 파일은 GitHub 웹 편집기에서 고칩니다.

## 무료 배포 (Cloudflare Pages + Supabase)
1. **Supabase**: `SQL Editor`에 `supabase_schema.sql`을 실행합니다.
2. **Cloudflare Pages**: 이 저장소를 연결하고, 빌드 출력 디렉터리를 `public`으로 지정합니다(`functions/`는 자동 인식).
3. Pages → Settings → Environment variables 에 아래를 넣습니다.
   - `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (절대 외부 공개 금지), `AUTH_SECRET`
4. GitHub 저장소 → Settings → Secrets and variables → Actions 에 위 표의 두 시크릿을 넣습니다.
