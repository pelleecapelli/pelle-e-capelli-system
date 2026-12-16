// Edge Function: delivers one notification to the phones/computers that turned push on.
// The database calls it (with a shared secret) each time a notification is created.
// Secrets live only in Supabase (Edge Functions -> Secrets), never in the website or the repository:
//   PUSH_SECRET, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (for example mailto:you@example.com)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are supplied by Supabase itself.
// Deploy with "Verify JWT" turned OFF (the database call carries the shared secret instead of a sign-in).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ ok: true });
  const secret = Deno.env.get('PUSH_SECRET');
  if (!secret || req.headers.get('x-push-secret') !== secret) return json({ error: 'forbidden' }, 403);
  try {
    const { notification_id } = await req.json();
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const { data: n } = await admin.from('notifications').select('id,user_id,title,body,link').eq('id', notification_id).maybeSingle();
    if (!n) return json({ error: 'not found' }, 404);
    const { data: subs } = await admin.from('push_subscriptions').select('id,endpoint,p256dh,auth').eq('user_id', n.user_id);
    if (!subs?.length) return json({ sent: 0 });
    webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT') || 'mailto:admin@example.com', Deno.env.get('VAPID_PUBLIC_KEY')!, Deno.env.get('VAPID_PRIVATE_KEY')!);
    const payload = JSON.stringify({ title: n.title, body: n.body || '', url: n.link || '', tag: n.id });
    let sent = 0;
    for (const s of subs) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3600, urgency: 'high' });
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await admin.from('push_subscriptions').delete().eq('id', s.id); // the device unsubscribed
      }
    }
    return json({ sent });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
