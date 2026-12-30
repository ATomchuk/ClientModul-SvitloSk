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
): Promise<{ user: User | null; status: number; errorCode: string | null }> {
  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !anonKey) {
    return { user: null, status: 503, errorCode: 'INTERNAL' };
  }

  const authHeader = req.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match?.[1]) {
    return { user: null, status: 401, errorCode: 'NOT_AUTHENTICATED' };
  }

  const token = match[1].trim();
  try {
    const userClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data, error } = await userClient.auth.getUser(token);
    if (error) {
      const errStatus = typeof (error as { status?: number }).status === 'number'
        ? (error as { status: number }).status
        : 401;
      if (errStatus >= 500 || errStatus === 0) {
        return { user: null, status: 503, errorCode: 'INTERNAL' };
      }
      return { user: null, status: 401, errorCode: 'NOT_AUTHENTICATED' };
    }
    if (!data.user) {
      return { user: null, status: 401, errorCode: 'NOT_AUTHENTICATED' };
    }

    return { user: data.user, status: 200, errorCode: null };
  } catch {
    return { user: null, status: 503, errorCode: 'INTERNAL' };
  }
}

export async function requireAdminFromRequest(
  req: Request,
): Promise<{ user: User | null; admin: SupabaseClient | null; status: number; errorCode: string | null }> {
  const { user, status: authStatus, errorCode } = await verifyUserFromRequest(req);
  if (!user || errorCode) {
    return { user: null, admin: null, status: authStatus, errorCode: errorCode ?? 'NOT_AUTHENTICATED' };
  }

  let admin: SupabaseClient;
  try {
    admin = getAdminClient();
  } catch {
    return { user: null, admin: null, status: 503, errorCode: 'INTERNAL' };
  }
  const { data: profile, error } = await admin
    .from('profiles')
    .select('role, status')
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) {
    return { user: null, admin: null, status: 500, errorCode: 'INTERNAL' };
  }
  if (!profile || profile.role !== 'admin' || profile.status !== 'active') {
    return { user: null, admin: null, status: 403, errorCode: 'FORBIDDEN' };
  }

  return { user, admin, status: 200, errorCode: null };
}
