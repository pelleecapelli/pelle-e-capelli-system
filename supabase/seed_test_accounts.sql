-- TEST SERVER ONLY. Run after creating these 5 users in Supabase (Authentication, Users, Add user, tick "Auto Confirm User").
-- Emails (use any password you like, all fake): manager@test.example, reception@test.example, owner@test.example, maya@test.example, lina@test.example
insert into public.profiles (user_id, full_name, role, technician_id)
select u.id, v.full_name, v.role, (select t.id from public.technicians t where t.name = v.tech)
  from auth.users u
  join (values
    ('manager@test.example',   'Test Manager',   'manager',    null),
    ('reception@test.example', 'Test Reception', 'reception',  null),
    ('owner@test.example',     'Test Owner',     'owner',      null),
    ('maya@test.example',      'Maya (test)',    'technician', 'Maya'),
    ('lina@test.example',      'Lina (test)',    'technician', 'Lina')
  ) as v(email, full_name, role, tech) on lower(u.email) = v.email
on conflict (user_id) do update set full_name = excluded.full_name, role = excluded.role, technician_id = excluded.technician_id, active = true;
select p.full_name, p.role, t.name as technician from public.profiles p left join public.technicians t on t.id = p.technician_id order by p.role;
