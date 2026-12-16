// Used ONLY for the test copy of the site (/test/). The workflow copies this over config.js there.
// Edit these two values after creating your Supabase project
// (Supabase dashboard → Project Settings → API).
// The anon key is designed to be public: the data is protected by login + row-level security.
export const CONFIG = {
  ENV: 'test',                  // this is the TEST server: red banner, fake data only
  SUPABASE_URL: 'https://tssrzcemxmkcbfsicrhd.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_AB4OJu-PwhbO8KYxQ34p1w_dfhQiAVy',

  VAPID_PUBLIC_KEY: 'BEO6Hj4P_0f-RJbpwDE4sDVYS2gbKBPH-Ebq9I9OggBOGGovAHeJ_5Km0tS8s_cQrhVrFZZVOHHMRjjrkLf_d9s',   // public key for phone notifications (the private key lives only in Supabase)

  LOGO_URL: '',                 // e.g. 'assets/logo.png' once the logo file is added to the site folder; empty = placeholder
  SALON_NAME: 'Pelle E Capelli',   // fallback; the live name comes from Setup → Salon settings
  TZ: 'Asia/Dubai',             // all times are shown in this zone
  TZ_OFFSET: '+04:00',          // fixed offset of that zone (UAE has no daylight saving)
  CURRENCY: 'AED',
  COUNTRY_CODE: '971',          // used to build WhatsApp links from local numbers like 050…
};
