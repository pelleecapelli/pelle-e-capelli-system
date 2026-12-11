// Edge Function: staff accounts. Only a signed-in MANAGER can call it.
// It uses the project's service key, which Supabase supplies to the function itself
// (SUPABASE_SERVICE_ROLE_KEY) — the key is never in the website or the repository.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const ROLES = ['reception', 'technician', 'manager', 'owner'];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!, service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    const admin = createClient(url, service, { auth: { persistSession: false } });
    // check the caller's sign-in token with the service client (works with both old and new Supabase API keys)
    const { data: u, error: ue } = await admin.auth.getUser(token);
    if (ue || !u?.user) return json({ error: `Sign-in check failed: ${ue?.message || (token ? 'no user' : 'no token received')}` }, 401);
    const { data: me, error: meErr } = await admin.from('profiles').select('role, active').eq('user_id', u.user.id).maybeSingle();
    if (meErr) return json({ error: `Could not read the staff list: ${meErr.message}` }, 500);
    if (!me || !me.active || me.role !== 'manager') return json({ error: 'Only the manager can manage staff accounts' }, 403);

    const b = await req.json();
    const cleanDays = (d: unknown) => (Array.isArray(d) ? d.map(Number).filter((n) => n >= 0 && n <= 6) : [0, 1, 2, 3, 4, 5, 6]);

    if (b.action === 'list') {
      const { data: users, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
      if (error) throw error;
      const { data: profiles } = await admin.from('profiles').select('*');
      const byId = new Map((profiles || []).map((p) => [p.user_id, p]));
      return json({ staff: users.users.map((x) => ({ user_id: x.id, email: x.email, last_sign_in_at: x.last_sign_in_at, ...(byId.get(x.id) || { role: null, active: false }) })) });
    }

    if (b.action === 'create') {
      const email = String(b.email || '').trim().toLowerCase(), password = String(b.password || '');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'Enter a valid email address' }, 400);
      if (password.length < 10) return json({ error: 'The password must be at least 10 characters' }, 400);
      if (!ROLES.includes(b.role)) return json({ error: 'Choose a role' }, 400);
      if (b.role === 'technician' && !b.technician_id) return json({ error: 'Link a technician to this login' }, 400);
      const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error) return json({ error: error.message }, 400);
      const { error: pe } = await admin.from('profiles').insert({
        user_id: created.user.id, full_name: String(b.full_name || '').trim() || email, role: b.role,
        technician_id: b.role === 'technician' ? b.technician_id : null, working_days: cleanDays(b.working_days), active: true,
      });
      if (pe) { await admin.auth.admin.deleteUser(created.user.id); return json({ error: pe.message }, 400); }
      return json({ ok: true, user_id: created.user.id });
    }

    if (b.action === 'update') {
      if (!ROLES.includes(b.role)) return json({ error: 'Choose a role' }, 400);
      if (b.user_id === u.user.id && (b.role !== 'manager' || b.active === false)) return json({ error: 'You cannot remove your own manager access' }, 400);
      if (b.role === 'technician' && !b.technician_id) return json({ error: 'Link a technician to this login' }, 400);
      const { error } = await admin.from('profiles').update({
        full_name: String(b.full_name || '').trim(), role: b.role, technician_id: b.role === 'technician' ? b.technician_id : null,
        working_days: cleanDays(b.working_days), active: b.active !== false,
      }).eq('user_id', b.user_id);
      if (error) return json({ error: error.message }, 400);
      // an inactive account cannot sign in at all
      await admin.auth.admin.updateUserById(b.user_id, { ban_duration: b.active === false ? '876000h' : 'none' });
      return json({ ok: true });
    }

    if (b.action === 'delete') {
      if (b.user_id === u.user.id) return json({ error: 'You cannot remove your own login' }, 400);
      const { data: target } = await admin.from('profiles').select('role, active').eq('user_id', b.user_id).maybeSingle();
      if (target?.role === 'manager' && target.active) {
        const { count } = await admin.from('profiles').select('user_id', { count: 'exact', head: true }).eq('role', 'manager').eq('active', true);
        if ((count || 0) < 2) return json({ error: 'There must always be one active manager' }, 400);
      }
      const { error } = await admin.auth.admin.deleteUser(b.user_id); // the staff profile goes with it
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    if (b.action === 'set_password') {
      const password = String(b.password || '');
      if (password.length < 10) return json({ error: 'The password must be at least 10 characters' }, 400);
      const { error } = await admin.auth.admin.updateUserById(b.user_id, { password });
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }
    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || 'Something went wrong' }, 500);
  }
});
