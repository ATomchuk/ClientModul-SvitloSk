-- 0011_grant_guest_access_snapshot.sql
-- Allow unauthenticated guests (anon role) to call get_access_snapshot() so it returns state='guest'.
GRANT EXECUTE ON FUNCTION svitlosk2.get_access_snapshot() TO anon, authenticated;
