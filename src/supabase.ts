import { createClient } from '@supabase/supabase-js';

export const supabase = createClient(
  'https://fevlfmlcfdwgpvabjzql.supabase.co',
  'sb_publishable_DNFvnqkMtzuZX2ySAmmtTg_D1kLYO9G',
  { auth: { storageKey: 'chess-platform-auth-v1', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } },
);

export async function chessApi<T = any>(payload: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('chess-api', { body: payload });
  if (error) {
    let message = error.message || 'The Chess server could not complete this request.';
    try {
      const response = (error as { context?: Response }).context;
      const body = response ? await response.clone().json() as { error?: string } : null;
      if (body?.error) message = body.error;
    } catch { /* Keep the SDK error when no structured response is available. */ }
    throw new Error(message);
  }
  if (data?.error) throw new Error(String(data.error));
  return data as T;
}
