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
