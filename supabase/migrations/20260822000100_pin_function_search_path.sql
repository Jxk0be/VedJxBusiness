-- ===========================================================================
-- Pin search_path on every function.
--
-- current_tenant_id() is called by every RLS policy on every row. With a
-- mutable search_path, anyone who can create a schema earlier in the path
-- could shadow the functions it calls and change what those policies decide.
-- Pin it, and schema-qualify everything inside.
-- ===========================================================================

create or replace function public.set_tenant_context(p_tenant_id uuid)
returns void
language sql
volatile
set search_path = pg_catalog
as $$
  select pg_catalog.set_config('app.tenant_id', p_tenant_id::text, true);
$$;

create or replace function public.current_tenant_id()
returns uuid
language sql
stable
set search_path = pg_catalog
as $$
  select nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
$$;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.updated_at = pg_catalog.now();
  return new;
end
$$;
