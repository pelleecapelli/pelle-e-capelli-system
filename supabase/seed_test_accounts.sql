-- TEST SERVER ONLY. Run after creating these 5 users in Supabase (Authentication, Users, Add user, tick "Auto Confirm User").
-- The users are matched by the part before the @ (manager, reception, owner, maya, lina), whatever the domain is.
insert into public.profiles (user_id, full_name, role, technician_id)
select u.id, v.full_name, v.role, (select t.id from public.technicians t where t.name = v.tech)
  from auth.users u
  join (values
    ('manager',   'Test Manager',   'manager',    null),
    ('reception', 'Test Reception', 'reception',  null),
    ('owner',     'Test Owner',     'owner',      null),
    ('maya',      'Maya (test)',    'technician', 'Maya'),
    ('lina',      'Lina (test)',    'technician', 'Lina')
  ) as v(email, full_name, role, tech) on lower(split_part(u.email, '@', 1)) = v.email
on conflict (user_id) do update set full_name = excluded.full_name, role = excluded.role, technician_id = excluded.technician_id, active = true;
select p.full_name, p.role, t.name as technician from public.profiles p left join public.technicians t on t.id = p.technician_id order by p.role;
