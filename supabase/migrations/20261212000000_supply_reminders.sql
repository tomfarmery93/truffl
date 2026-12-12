-- Supply-side Phase 2, automated reminders (GitHub #164, D3).
--
-- Three nudges, all on the existing transactional email pipeline (private.notify_email →
-- the send-notification edge function):
--
--   job_reminder      the evening before, to the carer's own client: "Biscuit's walk is
--                     tomorrow at 9am". Own-client jobs only. Truffl marketplace bookings
--                     belong to the owner's own notification settings, not to the carer's
--                     switch, so they are left out of this one (they are still on the
--                     carer's run sheet).
--   run_sheet         each morning, to the carer: everything on today, jobs and bookings
--                     together, in order, with addresses.
--   invoice_overdue   to the client when an invoice has been unpaid past its due date,
--                     repeating no more often than weekly until it is paid or voided.
--
-- Shape and the reasoning behind it:
--
--   * reminder_settings   per carer, all three OFF until switched on. Two of these send mail
--                         to the carer's clients in the carer's name, so they are opt-in, not
--                         opt-out. Send times are stored as a Sydney-local hour, not UTC.
--   * reminder_log        one row per thing sent, with a unique index that IS the idempotency
--                         guarantee: the tick claims a row first and only then queues the
--                         email, so a double tick, an overlapping run or a retry cannot send
--                         the same reminder twice.
--   * clients.reminder_token / reminders_opt_out
--                         every reminder carries a one-click unsubscribe for that client, so
--                         a person who wants out of a carer's reminders can stop them without
--                         going through the carer.
--   * private.reminder_tick()
--                         runs every 30 minutes and decides, in Sydney local time, what is
--                         due. Deliberately not a cron line per send time: the cron clock is
--                         UTC and Sydney moves twice a year, so a fixed UTC hour would drift
--                         an hour off for half the year. The tick fires on "local time is at
--                         or past the carer's hour and nothing is logged for today", which
--                         also means a missed tick sends late rather than never.
--
-- Nothing here sends mail by itself: it queues through private.notify_email, which is inert
-- until private.email_config is populated.

-- ── 1. Per-carer settings ───────────────────────────────────────────────────
create table if not exists public.reminder_settings (
  provider_user_id     uuid primary key references public.users(id) on delete cascade,
  client_reminders     boolean not null default false,
  client_reminder_hour smallint not null default 18 check (client_reminder_hour between 0 and 23),
  run_sheet            boolean not null default false,
  run_sheet_hour       smallint not null default 7 check (run_sheet_hour between 0 and 23),
  invoice_nudge        boolean not null default false,
  invoice_nudge_hour   smallint not null default 9 check (invoice_nudge_hour between 0 and 23),
  invoice_grace_days   smallint not null default 2 check (invoice_grace_days between 0 and 60),
  signature            text,                                  -- appended to client-facing reminders
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
drop trigger if exists set_reminder_settings_updated_at on public.reminder_settings;
create trigger set_reminder_settings_updated_at before update on public.reminder_settings
  for each row execute function public.set_updated_at();

alter table public.reminder_settings enable row level security;
drop policy if exists reminder_settings_owner_all on public.reminder_settings;
create policy reminder_settings_owner_all on public.reminder_settings
  for all using (provider_user_id = (select auth.uid())) with check (provider_user_id = (select auth.uid()));
revoke all on public.reminder_settings from public, anon;
grant select, insert, update, delete on public.reminder_settings to authenticated, service_role;

-- ── 2. A client can turn a carer's reminders off for themselves ─────────────
alter table public.clients add column if not exists reminders_opt_out boolean not null default false;
alter table public.clients add column if not exists reminder_token text;

update public.clients
   set reminder_token = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
 where reminder_token is null;
alter table public.clients
  alter column reminder_token set default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  alter column reminder_token set not null;
create unique index if not exists idx_clients_reminder_token on public.clients (reminder_token);

-- Anon-callable: the unsubscribe link in the footer of every reminder. Returns what to show
-- on the page, and nothing at all for an unknown token (no enumeration signal).
create or replace function public.reminder_unsubscribe(p_token text, p_resubscribe boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_client public.clients; v_carer text;
begin
  if p_token is null or length(p_token) < 32 then return null; end if;
  select * into v_client from public.clients where reminder_token = p_token;
  if v_client.id is null then return null; end if;
  update public.clients set reminders_opt_out = not coalesce(p_resubscribe, false) where id = v_client.id;
  select coalesce(nullif(btrim(concat_ws(' ', u.first_name, u.last_name)), ''), 'your carer')
    into v_carer from public.users u where u.id = v_client.provider_user_id;
  return jsonb_build_object(
    'client_first', v_client.first_name,
    'carer_name', v_carer,
    'opted_out', not coalesce(p_resubscribe, false));
end;
$$;
revoke all on function public.reminder_unsubscribe(text, boolean) from public;
grant execute on function public.reminder_unsubscribe(text, boolean) to anon, authenticated;

-- ── 3. What was sent ────────────────────────────────────────────────────────
create table if not exists public.reminder_log (
  id                uuid primary key default gen_random_uuid(),
  provider_user_id  uuid not null references public.users(id) on delete cascade,
  kind              text not null check (kind in ('job_reminder','run_sheet','invoice_overdue')),
  subject_id        uuid,                                   -- job / invoice; null for the run sheet
  target_date       date not null,                          -- Sydney-local day the reminder is about
  recipient         text,
  status            text not null default 'queued' check (status in ('queued','skipped')),
  detail            text,
  created_at        timestamptz not null default now()
);
-- The idempotency guarantee. NULLS NOT DISTINCT so the run sheet (subject_id null) collides
-- with itself on the same day instead of inserting a second row.
create unique index if not exists idx_reminder_log_claim
  on public.reminder_log (provider_user_id, kind, subject_id, target_date) nulls not distinct;
create index if not exists idx_reminder_log_recent on public.reminder_log (provider_user_id, created_at desc);

alter table public.reminder_log enable row level security;
drop policy if exists reminder_log_owner_select on public.reminder_log;
create policy reminder_log_owner_select on public.reminder_log
  for select using (provider_user_id = (select auth.uid()));
revoke all on public.reminder_log from public, anon, authenticated;
grant select on public.reminder_log to authenticated;
grant select, insert, update, delete on public.reminder_log to service_role;

-- ── 4. The run sheet's rows ─────────────────────────────────────────────────
-- Reuses private.feed_rows, the same union of jobs and bookings behind the ICS feed and the
-- Google sync, so the morning email and the calendar can never disagree about the day.
-- service_role only: the edge function calls it, the browser reads provider_schedule instead.
create or replace function public.run_sheet_rows(p_user uuid, p_date date)
returns table (
  kind        text,
  id          uuid,
  summary     text,
  description text,
  location    text,
  starts_at   timestamptz,
  ends_at     timestamptz,
  status      text
)
language sql
security definer
stable
set search_path = ''
as $$
  select r.kind, r.id, r.summary, r.description, r.location, r.starts_at, r.ends_at, r.status
    from private.feed_rows(p_user) r
   where (r.starts_at at time zone 'Australia/Sydney')::date = p_date
     and r.status <> 'CANCELLED'
   order by r.starts_at;
$$;
revoke all on function public.run_sheet_rows(uuid, date) from public, anon, authenticated;
grant execute on function public.run_sheet_rows(uuid, date) to service_role;

-- ── 5. The tick ─────────────────────────────────────────────────────────────
-- Every 30 minutes. Claims each piece of work in reminder_log, then queues the email. Claim
-- before send, never after: a crash between the two costs one missed reminder, whereas the
-- other order costs a duplicate, and a duplicate goes to someone else's client.
-- p_now exists so the hour gating can be tested without waiting for the clock, and so a
-- missed window can be replayed by hand. It cannot cause a duplicate: every send is still
-- claimed against the unique index above, which is keyed on the day, not on p_now.
create or replace function private.reminder_tick(p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now      timestamptz := coalesce(p_now, now());
  v_local    timestamp   := (coalesce(p_now, now()) at time zone 'Australia/Sydney');
  v_today    date        := v_local::date;
  v_hour     smallint    := extract(hour from v_local)::smallint;
  v_jobs     integer     := 0;
  v_sheets   integer     := 0;
  v_invoices integer     := 0;
  v_row      record;
  v_claimed  uuid;
  -- A bug upstream should cost a handful of wrong emails, not a carer's whole client list.
  c_max_jobs_per_carer     constant integer := 60;
  c_max_invoices_per_carer constant integer := 20;
begin
  -- Nothing to do at all, and nowhere to send it: leave without touching anything.
  if not exists (select 1 from private.email_config where id = 1 and enabled = true) then
    return jsonb_build_object('skipped', 'email pipeline not configured');
  end if;

  -- (a) Evening before: the carer's own clients hear about tomorrow.
  -- The cap is applied with a row number rather than a count in the WHERE clause: a count
  -- there is evaluated against the pre-loop state and so never bites as the loop inserts.
  for v_row in
    select q.job_id, q.provider_user_id, q.client_email from (
      select j.id as job_id, j.provider_user_id, c.email as client_email,
             row_number() over (partition by j.provider_user_id order by j.starts_at) as rn,
             (select count(*) from public.reminder_log l
               where l.provider_user_id = j.provider_user_id and l.kind = 'job_reminder'
                 and l.target_date = v_today + 1) as already
        from public.reminder_settings s
        join public.users u on u.id = s.provider_user_id and u.is_active
        join public.jobs j on j.provider_user_id = s.provider_user_id
        join public.clients c on c.id = j.client_id
       where s.client_reminders
         and v_hour >= s.client_reminder_hour
         and j.status = 'scheduled'
         and (j.starts_at at time zone 'Australia/Sydney')::date = v_today + 1
         and c.is_archived = false
         and c.reminders_opt_out = false
         and nullif(btrim(coalesce(c.email, '')), '') is not null
    ) q
     where q.rn + q.already <= c_max_jobs_per_carer
     order by q.provider_user_id, q.rn
  loop
    insert into public.reminder_log (provider_user_id, kind, subject_id, target_date, recipient)
    values (v_row.provider_user_id, 'job_reminder', v_row.job_id, v_today + 1, v_row.client_email)
    on conflict do nothing
    returning id into v_claimed;
    if v_claimed is not null then
      begin perform private.notify_email(jsonb_build_object('type', 'job_reminder', 'job_id', v_row.job_id));
      exception when others then null; end;
      v_jobs := v_jobs + 1;
    end if;
    v_claimed := null;
  end loop;

  -- (b) Morning: the carer's own run sheet. Skipped on a day with nothing on, so an empty
  -- inbox is the signal for a day off rather than a daily email saying nothing.
  for v_row in
    select s.provider_user_id
      from public.reminder_settings s
      join public.users u on u.id = s.provider_user_id and u.is_active
     where s.run_sheet
       and v_hour >= s.run_sheet_hour
       and nullif(btrim(coalesce(u.email, '')), '') is not null
       and exists (select 1 from public.run_sheet_rows(s.provider_user_id, v_today))
  loop
    insert into public.reminder_log (provider_user_id, kind, subject_id, target_date, recipient)
    select v_row.provider_user_id, 'run_sheet', null, v_today, u.email
      from public.users u where u.id = v_row.provider_user_id
    on conflict do nothing
    returning id into v_claimed;
    if v_claimed is not null then
      begin perform private.notify_email(jsonb_build_object(
        'type', 'run_sheet', 'provider_user_id', v_row.provider_user_id, 'date', v_today));
      exception when others then null; end;
      v_sheets := v_sheets + 1;
    end if;
    v_claimed := null;
  end loop;

  -- (c) Overdue invoices, weekly at most. An invoice that has been chased in the last seven
  -- days is left alone: a daily nudge reads as harassment and gets the carer blocked.
  -- The "once a week" rule is keyed on target_date, the Sydney day the nudge was about, not
  -- on created_at: the two agree in production, and target_date is the one that still holds
  -- if a tick is ever replayed by hand for a past window.
  for v_row in
    select q.invoice_id, q.provider_user_id, q.client_email from (
      select i.id as invoice_id, i.provider_user_id, c.email as client_email,
             row_number() over (partition by i.provider_user_id order by i.due_on) as rn,
             (select count(*) from public.reminder_log l
               where l.provider_user_id = i.provider_user_id and l.kind = 'invoice_overdue'
                 and l.target_date = v_today) as already
        from public.reminder_settings s
        join public.users u on u.id = s.provider_user_id and u.is_active
        join public.invoices i on i.provider_user_id = s.provider_user_id
        join public.clients c on c.id = i.client_id
       where s.invoice_nudge
         and v_hour >= s.invoice_nudge_hour
         and i.status = 'unpaid'
         and i.due_on is not null
         and i.due_on + s.invoice_grace_days <= v_today
         and i.sent_at is not null               -- never chase an invoice the client never got
         and c.is_archived = false
         and c.reminders_opt_out = false
         and nullif(btrim(coalesce(c.email, '')), '') is not null
         and not exists (select 1 from public.reminder_log l
                          where l.kind = 'invoice_overdue' and l.subject_id = i.id
                            and l.target_date > v_today - 7)
    ) q
     where q.rn + q.already <= c_max_invoices_per_carer
     order by q.provider_user_id, q.rn
  loop
    insert into public.reminder_log (provider_user_id, kind, subject_id, target_date, recipient)
    values (v_row.provider_user_id, 'invoice_overdue', v_row.invoice_id, v_today, v_row.client_email)
    on conflict do nothing
    returning id into v_claimed;
    if v_claimed is not null then
      begin perform private.notify_email(jsonb_build_object('type', 'invoice_overdue', 'invoice_id', v_row.invoice_id));
      exception when others then null; end;
      v_invoices := v_invoices + 1;
    end if;
    v_claimed := null;
  end loop;

  return jsonb_build_object('local', v_local, 'job_reminders', v_jobs, 'run_sheets', v_sheets, 'invoice_nudges', v_invoices);
end;
$$;

do $$
begin
  perform cron.unschedule('reminder-tick')
  where exists (select 1 from cron.job where jobname = 'reminder-tick');
end $$;
select cron.schedule('reminder-tick', '0,30 * * * *', $$select private.reminder_tick();$$);

-- ── 6. Account deletion: the reminder trail goes with the carer ─────────────
-- Full replacement of admin_delete_account (last changed in 20260918000000); the only new
-- lines are the two deletes marked "D3".
create or replace function public.admin_delete_account(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cp_id  uuid;
  v_pp_id  uuid;
  v_email  text;
  v_future integer;
  v_owed   integer;
  v_tag    text := replace(p_user_id::text, '-', '');
  v_pings  integer := 0;
  v_msgs   integer := 0;
  v_sessions uuid[];
  v_clients integer := 0;
begin
  select email into v_email from public.users where id = p_user_id;
  if v_email is null then
    raise exception 'No such user: %', p_user_id;
  end if;

  select id into v_cp_id from public.customer_profiles where user_id = p_user_id;
  select id into v_pp_id from public.provider_profiles where user_id = p_user_id;

  select count(*) into v_future
  from public.bookings b
  where b.status in ('pending', 'confirmed')
    and coalesce(b.ends_at, b.scheduled_at) > now()
    and ( (v_cp_id is not null and b.customer_id = v_cp_id)
       or (v_pp_id is not null and b.provider_id = v_pp_id) );
  if v_future > 0 then
    raise exception 'Cannot delete: % future booking(s) still scheduled', v_future;
  end if;

  select count(*) into v_owed
  from public.bookings b
  where b.status = 'completed'
    and coalesce(b.payment_status, 'unpaid') in ('unpaid', 'failed', 'processing')
    and ( (v_cp_id is not null and b.customer_id = v_cp_id)
       or (v_pp_id is not null and b.provider_id = v_pp_id) );
  if v_owed > 0 then
    raise exception 'Cannot delete: % completed booking(s) not yet settled', v_owed;
  end if;

  -- Delist first.
  if v_pp_id is not null then
    update public.provider_profiles
       set is_active = false, updated_at = now()
     where id = v_pp_id;
    update public.provider_services set is_available = false where provider_id = p_user_id;
  end if;

  -- PURGE: the trail.
  select array_agg(ws.id) into v_sessions
    from public.walk_sessions ws
    left join public.bookings b on b.id = ws.booking_id
   where ws.provider_id = p_user_id
      or (v_cp_id is not null and b.customer_id = v_cp_id)
      or (v_pp_id is not null and b.provider_id = v_pp_id);

  delete from public.gps_pings where walk_session_id = any(v_sessions);
  get diagnostics v_pings = row_count;

  update public.messages set body = '[deleted]' where sender_id = p_user_id;
  get diagnostics v_msgs = row_count;

  update public.walk_updates
     set message = null, photo_url = null
   where provider_id = p_user_id
      or walk_session_id = any(v_sessions);

  delete from public.booking_updates bu
   where bu.provider_user_id = p_user_id
      or (v_cp_id is not null and bu.booking_id in (select id from public.bookings where customer_id = v_cp_id));

  delete from public.notifications  where user_id = p_user_id;
  delete from public.system_messages where recipient_user_id = p_user_id;

  if v_cp_id is not null then
    delete from private.backup_access where customer_id = v_cp_id;
  end if;

  update public.search_misses set customer_id = null where customer_id = v_cp_id;

  -- Supply-side additions. A leaving carer's client book, series, jobs (and with them any
  -- job-backed walk sessions), templates and send log are deleted outright. A leaving owner
  -- is scrubbed from every carer's book where Truffl created the record.
  delete from public.reminder_log                 where provider_user_id = p_user_id;  -- D3
  delete from public.reminder_settings            where provider_user_id = p_user_id;  -- D3
  delete from public.invoices                     where provider_user_id = p_user_id;  -- E2 (items cascade)
  delete from public.invoice_settings             where provider_user_id = p_user_id;  -- E2
  delete from private.google_tokens              where provider_user_id = p_user_id;  -- C3
  delete from public.calendar_event_links         where provider_user_id = p_user_id;  -- C3
  delete from public.google_calendar_connections  where provider_user_id = p_user_id;  -- C3
  delete from public.message_log       where provider_user_id = p_user_id;  -- D1
  delete from public.message_templates where provider_user_id = p_user_id;  -- D1
  delete from public.jobs        where provider_user_id = p_user_id;
  delete from public.job_series  where provider_user_id = p_user_id;
  delete from public.clients     where provider_user_id = p_user_id;
  get diagnostics v_clients = row_count;

  if v_cp_id is not null then
    update public.client_pets
       set name = 'Pet', breed = null, dob = null, weight_kg = null,
           behaviour_notes = null, medical_notes = null, vet_name = null, vet_phone = null,
           photo_url = null, is_active = false, linked_pet_id = null
     where client_id in (select id from public.clients where linked_customer_id = v_cp_id and source = 'truffl');
    update public.clients
       set first_name = 'Deleted', last_name = 'user', phone = null, email = null,
           address = null, suburb = null, postcode = null, notes = null, tags = '{}',
           is_archived = true, linked_customer_id = null
     where linked_customer_id = v_cp_id and source = 'truffl';
    update public.clients set linked_customer_id = null where linked_customer_id = v_cp_id;
  end if;

  -- ANONYMISE: the identity.
  if v_cp_id is not null then
    update public.customer_profiles
       set address = null, suburb = null, postcode = null,
           emergency_contact = null, emergency_phone = null,
           location = null,
           backup_cover_enabled = false,
           updated_at = now()
     where id = v_cp_id;

    update public.pets
       set name = 'Pet', breed = null, microchip_no = null,
           vet_name = null, vet_phone = null,
           medical_notes = null, behaviour_notes = null,
           photo_url = null, is_active = false
     where customer_id = v_cp_id;
  end if;

  if v_pp_id is not null then
    update public.provider_profiles
       set bio = null, suburb = null, postcode = null, abn = null,
           location = null, service_area = null,
           updated_at = now()
     where id = v_pp_id;
  end if;

  update public.carer_requests
     set contact_name = 'Deleted user', contact_email = null, contact_phone = null,
         note = null, dog_name = null, dog_breed = null, dog_temperament_note = null,
         search_params = null
   where (v_cp_id is not null and (customer_id = v_cp_id or converted_customer_id = v_cp_id))
      or lower(contact_email) = lower(v_email);

  update public.users
     set first_name = 'Deleted',
         last_name  = 'user',
         email      = 'deleted+' || v_tag || '@trufflpets.com',
         phone      = null,
         avatar_url = null,
         is_active  = false,
         is_admin   = false,
         updated_at = now()
   where id = p_user_id;

  return jsonb_build_object(
    'user_id',              p_user_id,
    'gps_pings_deleted',    v_pings,
    'messages_redacted',    v_msgs,
    'clients_deleted',      v_clients,
    'had_customer_profile', v_cp_id is not null,
    'had_provider_profile', v_pp_id is not null
  );
end;
$$;
revoke all on function public.admin_delete_account(uuid) from public, anon, authenticated;
grant execute on function public.admin_delete_account(uuid) to service_role;
