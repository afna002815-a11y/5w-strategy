# 📈 5주선 전략 (웹 배포용 프로젝트)

피클 앱 없이 PC·모바일 브라우저 링크로 바로 열어 쓸 수 있는 **5주선 전략** 웹 버전입니다.

## 주요 기능
- **비로그인 테스트**: 처음 링크를 열면 아무 자료도 없는 빈 상태로 시작하며, 시세 조회·종목 추가·예수금 계산·원형그래프까지 로그인 없이 바로 테스트할 수 있습니다.
- **내 자료 저장하기 (아이디·비밀번호)**: 우측 상단 `💾 내 자료 저장하기` 버튼을 눌러 아이디·비밀번호를 만들면 지금 입력해 둔 자료가 즉시 서버에 저장됩니다. (아이디 중복 방지)
- **기존 기기 자동 로그인**: 한 번 로그인한 기기에서는 다음 방문 시 자동으로 로그인됩니다.
- **어디서든 수정 & 완벽한 분리**: 아이디·비밀번호와 링크만 있으면 다른 PC나 폰에서도 내 자료를 불러와 수정할 수 있고, 다른 사람 자료는 볼 수 없습니다.

## 무료 배포 방법 (Vercel + Supabase, 약 5분)
1. **Supabase** (https://supabase.com)에서 새 프로젝트를 만들고, `SQL Editor`에 `supabase_schema.sql` 내용을 붙여 넣어 실행합니다.
2. **Vercel** (https://vercel.com)에서 이 폴더(`web-5w-strategy`)를 GitHub 또는 CLI로 연결해 배포합니다.
3. Vercel 프로젝트 설정 → **Environment Variables**에 아래 3가지를 입력한 뒤 Redeploy 합니다.
   - `SUPABASE_URL`: Supabase Project URL
   - `SUPABASE_SERVICE_ROLE_KEY`: Supabase `service_role` 키 (절대 외부 공개 금지)
   - `AUTH_SECRET`: 아무 긴 랜덤 문자열 (토큰 서명용)
