import { createClient } from '@supabase/supabase-js';

const rawUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://dummy.supabase.co').trim();
// Defensively strip accidental /rest/v1 suffix and trailing slashes
const supabaseUrl = rawUrl.replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'dummy').trim();

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    realtime: {
        params: {
            eventsPerSecond: 40,
        },
    },
});

export const isSupabaseConfigured = () => {
    return Boolean(
        process.env.NEXT_PUBLIC_SUPABASE_URL &&
        process.env.NEXT_PUBLIC_SUPABASE_URL.trim().length > 0 &&
        !process.env.NEXT_PUBLIC_SUPABASE_URL.includes('dummy.supabase.co')
    );
};
