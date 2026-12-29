// Public contract types for @svitlosk/client (docs/05-api-contract.md v0.2).

export type Result<T> = { ok: true; data: T } | { ok: false; error: ApiError };

export interface ApiError {
  /** Machine-readable error code. */
  code: ErrorCode;
  /** Safe structured details (never raw SQL, stack traces, or secrets). */
  details?: Record<string, unknown>;
  /** Whether retrying the same call later makes sense. */
  retryable?: boolean;
  /** For RATE_LIMITED / TEST_PUSH_COOLDOWN / FEEDBACK_LIMIT_REACHED. */
  retryAfterSeconds?: number;
  /** Support correlation ID (contains no personal data). */
  requestId?: string;
}

export type ErrorCode =
  | 'NOT_INITIALIZED'
  | 'NOT_AUTHENTICATED'
  | 'FORBIDDEN'
  | 'ACCOUNT_BLOCKED'
  | 'CONSENT_REQUIRED'
  | 'CONSENT_VERSION_MISMATCH'
  | 'INVALID_STATE'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'LOCATION_LIMIT_REACHED'
  | 'SUBQUEUE_TAKEN'
  | 'SUBQUEUE_UNKNOWN'
  | 'LEAD_OPTION_INVALID'
  | 'QUIET_RANGE_INVALID'
  | 'FEEDBACK_LIMIT_REACHED'
  | 'RATE_LIMITED'
  | 'TEST_PUSH_COOLDOWN'
  | 'PUSH_UNSUPPORTED'
  | 'PUSH_IOS_INSTALL_REQUIRED'
  | 'PUSH_PERMISSION_DENIED'
  | 'PUSH_SUBSCRIPTION_MISSING'
  | 'PUSH_SUBSCRIPTION_MISMATCH'
  | 'SCHEMA_INCOMPATIBLE'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'INTERNAL';

export interface SdkConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  vapidPublicKey: string;
  appOrigin?: string;
  redirectPath?: string;
  requestTimeoutMs?: number;
  locale?: 'uk';
}

export interface InitInfo {
  sdkVersion: string;
  schemaVersion: number;
  consentVersion: string;
  limits: {
    maxLocations: number;
    leadOptions: number[];
    locationNameMax: number;
    feedbackTextMax: number;
  };
  serverTime: string;
}

export type AccessState = 'guest' | 'needs_consent' | 'active' | 'blocked';

export interface AccessSnapshot {
  state: AccessState;
  currentConsentVersion: string;
  acceptedConsentVersion: string | null;
  isConsentUpdate: boolean;
  inactivityWarningActive: boolean;
  inactivityDeletionAt: string | null;
}

export interface Profile {
  email: string;
  defaultSubqueue: string | null;
  tomorrowNotify: boolean;
  consentVersion: string;
  consentAt: string;
  stayConfirmedAt: string | null;
}

export interface ProfilePatch {
  defaultSubqueue?: string | null;
  tomorrowNotify?: boolean;
}

export interface QuietHours {
  from: string;
  to: string;
}

export interface Location {
  id: string;
  name: string;
  subqueue: string;
  leadMinutes: number;
  quietHours: QuietHours | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LocationInput {
  name: string;
  subqueue: string;
  leadMinutes: number;
  quietHours: QuietHours | null;
  isActive?: boolean;
  clientRequestId?: string;
}

export type LocationPatch = Partial<Omit<LocationInput, 'clientRequestId'>>;

export interface Subqueue {
  code: string;
  queueNo: number;
  sortOrder: number;
}

export type PushStatus =
  | 'unsupported'
  | 'needs_ios_install'
  | 'default'
  | 'disabled'
  | 'denied'
  | 'subscribed'
  | 'lost';

export type FeedbackCategory = 'bug' | 'idea' | 'other';

export interface FeedbackInput {
  category: FeedbackCategory;
  text: string;
}

export interface Sdk {
  readonly info: InitInfo;
  getAccessState(): Promise<Result<AccessSnapshot>>;
  onAccessStateChange(cb: (snapshot: AccessSnapshot) => void): () => void;
  signInWithGoogle(redirectTo?: string): Promise<Result<{ redirecting: true }>>;
  signOut(): Promise<Result<{ signedOut: true }>>;
  acceptConsent(version: string): Promise<Result<AccessSnapshot>>;
  declineConsent(): Promise<Result<{ accountDeleted: boolean }>>;
  getProfile(): Promise<Result<Profile>>;
  updateProfile(patch: ProfilePatch): Promise<Result<Profile>>;
  listSubqueues(): Promise<Result<Subqueue[]>>;
  getLeadOptions(): Promise<Result<number[]>>;
  listLocations(): Promise<Result<Location[]>>;
  createLocation(input: LocationInput): Promise<Result<Location>>;
  updateLocation(id: string, patch: LocationPatch): Promise<Result<Location>>;
  deleteLocation(id: string): Promise<Result<{ deleted: true }>>;
  onLocationsChange(cb: (locations: Location[]) => void): () => void;
  getPushStatus(): Promise<Result<PushStatus>>;
  onPushStatusChange(cb: (status: PushStatus) => void): () => void;
  enablePush(): Promise<Result<PushStatus>>;
  disablePush(): Promise<Result<PushStatus>>;
  syncPush(): Promise<Result<PushStatus>>;
  sendTestPush(): Promise<Result<{ accepted: true; cooldownSeconds: number }>>;
  deleteAccount(): Promise<Result<{ deleted: true }>>;
  confirmStay(): Promise<Result<{ stayConfirmedAt: string }>>;
  submitFeedback(input: FeedbackInput): Promise<Result<{ id: string; createdAt: string }>>;
  getServerTime(): Promise<Result<{ now: string }>>;
  dispose(): void;
}
