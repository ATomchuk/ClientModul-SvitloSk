// Single public entrypoint for @svitlosk/client (docs/02-architecture.md & docs/05-api-contract.md).
export { init, SDK_VERSION, SUPPORTED_SCHEMA_MIN, SUPPORTED_SCHEMA_MAX } from './client.js';

export type {
  AccessSnapshot,
  AccessState,
  ApiError,
  ErrorCode,
  FeedbackCategory,
  FeedbackInput,
  InitInfo,
  Location,
  LocationInput,
  LocationPatch,
  Profile,
  ProfilePatch,
  PushStatus,
  QuietHours,
  Result,
  Sdk,
  SdkConfig,
  Subqueue,
} from './public/types.js';
