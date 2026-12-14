-- Supabase SQL Editor에서 그대로 복사해 실행하세요.
create table if not exists public.ma5_users (
  id bigserial primary key,
  username text not null unique,
  pw_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.ma5_portfolios (
  username text primary key references public.ma5_users(username) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 클라이언트 직접 접근 차단 (서버리스 함수의 service_role 키로만 접근)
alter table public.ma5_users enable row level security;
alter table public.ma5_portfolios enable row level security;

-- Cloudflare/서버리스 함수가 service_role 키로 접근할 수 있도록 테이블 권한 부여
-- (Supabase 신규 프로젝트는 public 스키마 기본 권한이 자동으로 주어지지 않습니다)
grant usage on schema public to service_role;
grant select, insert, update, delete on table public.ma5_users to service_role;
grant select, insert, update, delete on table public.ma5_portfolios to service_role;
grant usage, select on sequence public.ma5_users_id_seq to service_role;

-- ----------------------------------------------------------------
-- 웹 푸시 구독 (이메일 수집·발송 없음)
-- 브라우저가 만든 PushSubscription 과 사용자가 켜 둔 알림 조건을 한 줄로 저장합니다.
-- endpoint 가 기본키라 같은 브라우저로 다시 구독하면 그 줄이 갱신됩니다.
create table if not exists public.ma5_push_subscriptions (
  endpoint text primary key,
  p256dh text not null,
  auth text not null,
  username text,
  settings jsonb not null default '{}'::jsonb,
  last_sent jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 클라이언트 직접 접근 차단: /api/push 와 GitHub Actions 만 service_role 키로 접근합니다.
alter table public.ma5_push_subscriptions enable row level security;
grant select, insert, update, delete on table public.ma5_push_subscriptions to service_role;
