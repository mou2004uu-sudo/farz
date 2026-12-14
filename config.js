// اكتب هنا بيانات مشروع Supabase بتاعك (من Project Settings ← API).
// المفتاح ده (anon / publishable) عادي يبقى ظاهر للناس؛ الصلاحيات محمية في قاعدة البيانات.
// متحطش هنا أبداً مفتاح service_role ولا مفتاح Claude.
window.HIRING_CONFIG = {
  supabaseUrl: 'https://ojefmfmeidvxpvwhswmd.supabase.co',      // مثال: 'https://abcdefgh.supabase.co'
  supabaseAnonKey: 'sb_publishable__vohBdXXh2df8k1VKFpYag_qM04jKLh',  // مثال: 'eyJhbGciOi...' أو 'sb_publishable_...'
  // اختياري بس مهم: مفتاح Cloudflare Turnstile (Site Key) عشان البوتات ماتعملش آلاف الحسابات.
  // لو حطيته هنا، لازم تفعّل CAPTCHA في Supabase بنفس الخدمة (الخطوة 3 في الدليل).
  turnstileSiteKey: '0x4AAAAAAGv2w9DQdWfqt-BE',
};
