// Edit these two values after creating your Supabase project
// (Supabase dashboard → Project Settings → API).
// The anon key is designed to be public: the data is protected by login + row-level security.
export const CONFIG = {
  ENV: 'live',                  // 'test' on the test server (shows a red banner)
  SUPABASE_URL: 'https://aiqxhaumpclclminvzrm.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_qZHTyvgTVnb-AgBsi7_m4g_MfiSb0TY',

  VAPID_PUBLIC_KEY: 'BIrRO8wXKExLOQex3zzwEU46MTng5hDNa6i7bbwjiFO77g1nvazO2VB2pi3O133pB92_hexMQsWW2xJm1P1TMkA',   // public key for phone notifications (the private key lives only in Supabase)

  LOGO_URL: '',                 // e.g. 'assets/logo.png' once the logo file is added to the site folder; empty = placeholder
  SALON_NAME: 'Pelle E Capelli',   // fallback; the live name comes from Setup → Salon settings
  TZ: 'Asia/Dubai',             // all times are shown in this zone
  TZ_OFFSET: '+04:00',          // fixed offset of that zone (UAE has no daylight saving)
  CURRENCY: 'AED',
  COUNTRY_CODE: '971',          // used to build WhatsApp links from local numbers like 050…
};
