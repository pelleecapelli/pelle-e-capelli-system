-- Patch 11: fixes "operator does not exist: text = text[]" when completing a job card (introduced by Patch 10).
-- Safe to run more than once.
do $$ declare d text; bad text := 'any ((select payment_methods from public.settings where id = 1))';
begin
  select pg_get_functiondef('public.complete_booking(uuid,text,jsonb)'::regprocedure) into d;
  if position(bad in d) > 0 then
    execute replace(d, bad, 'any (coalesce((select payment_methods from public.settings where id = 1), array[]::text[]))');
  elsif position('payment_methods' in d) = 0 then
    raise exception 'complete_booking is not in the expected form - send this message to Claude';
  end if;
end $$;
