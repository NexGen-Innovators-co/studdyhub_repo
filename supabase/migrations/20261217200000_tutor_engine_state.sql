-- Tutor engine state.
-- chat_tutor_states stores the live lesson plan, learner model and pending
-- question for each AI chat session. tutor_learner_profiles stores the small
-- cross-session memory used to personalise teaching.

create table if not exists public.chat_tutor_states (
  session_id uuid primary key references public.chat_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists chat_tutor_states_user_id_idx
  on public.chat_tutor_states (user_id);

create table if not exists public.tutor_learner_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  profile jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.chat_tutor_states enable row level security;
alter table public.tutor_learner_profiles enable row level security;

drop policy if exists "Users can view own tutor state" on public.chat_tutor_states;
create policy "Users can view own tutor state"
  on public.chat_tutor_states for select
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own tutor state" on public.chat_tutor_states;
create policy "Users can insert own tutor state"
  on public.chat_tutor_states for insert
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own tutor state" on public.chat_tutor_states;
create policy "Users can update own tutor state"
  on public.chat_tutor_states for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can view own tutor profile" on public.tutor_learner_profiles;
create policy "Users can view own tutor profile"
  on public.tutor_learner_profiles for select
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own tutor profile" on public.tutor_learner_profiles;
create policy "Users can insert own tutor profile"
  on public.tutor_learner_profiles for insert
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own tutor profile" on public.tutor_learner_profiles;
create policy "Users can update own tutor profile"
  on public.tutor_learner_profiles for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
