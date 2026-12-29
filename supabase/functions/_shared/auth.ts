// Shared JWT verification & service_role client factory (Edge Functions only).
import { createClient, type SupabaseClient, type User } from 'jsr:@supabase/supabase-js@2';

export function getAdminClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceKey) {
    throw new Error('MISSING_SUPABASE_ENV');
  }
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: 'svitlosk2' },
  });
}

export async function verifyUserFromRequest(
  req: Request,
): Promise<{ user: User | null; errorCode: string | null }> {
  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !anonKey) {
    return { user: null, errorCode: 'INTERNAL' };
  }

  const authHeader = req.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match?.[1]) {
    return { user: null, errorCode: 'NOT_AUTHENTICATED' };
  }

  const token = match[1].trim();
  const userClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await userClient.auth.getUser(token);
  if (error || !data.user) {
    return { user: null, errorCode: 'NOT_AUTHENTICATED' };
  }

  return { user: data.user, errorCode: null };
}
