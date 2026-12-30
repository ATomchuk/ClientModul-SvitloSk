# 05 — API-контракт

> **Статус:** погоджено v0.2 · 29.12.2026  
> **Пов’язані:** [02 — Архітектура](02-architecture.md) · [03 — Доменна модель](03-domain-model.md) · [04 — Рушій сповіщень](04-notification-engine.md) · [06 — Модель даних](06-data-model.md) · [07 — Безпека](07-security-and-privacy.md)  
> **Рішення:** [ADR-0008](decisions/0008-client-api-lifecycle.md)

## 1. Загальні правила

1. **Результат, а не виняток.** Публічні функції SDK повертають `Promise<Result<T>>`. Штатні помилки (мережа, відмова, валідація, ліміт) не кидаються як винятки. Виняток — помилка програмування (невалідний аргумент виклику, SDK не ініціалізовано): вона теж нормалізується в `Result`, доки це можливо; у будь-якому разі PWA не мусить покладатися на `try/catch` навколо кожного виклику.
2. **Сервер не приймає `user_id` від клієнта.** RPC визначають користувача через `auth.uid()`. Спробу підставити чужий ідентифікатор неможливо «передати» — його просто немає в контракті.
3. **Правила — на сервері.** Перевірки SDK (ліміт локацій, формат полів) лише полегшують UX; джерело істини — сервер. Однаковий код помилки може прийти від клієнтської перевірки й від сервера.
4. **Ініціалізація.** SDK імпортується динамічно лише для входу/кабінету. `init(config)` перевіряє сумісність схеми й отримує публічну конфігурацію; до успішного `init` інші методи повертають `NOT_INITIALIZED`.
5. **Час.** Моменти — ISO 8601 із зсувом або `Z`; дати — `YYYY-MM-DD`; локальний час — `HH:MM` у `Europe/Kyiv`. Сервер приймає лише ISO-моменти, не «локальний рядок без зони».
6. **Версіонування.** Версія SDK — семантична (`major.minor.patch`). Публічні типи й коди помилок змінюються сумісно в межах `major`. `init` повертає `SCHEMA_INCOMPATIBLE`, якщо версія SDK несумісна зі схемою БД. Невідомий код помилки PWA трактує як `INTERNAL`.
7. **Ідемпотентність.** Повторний виклик із тим самим наміром не створює дублікатів: `acceptConsent`, `enablePush`, `createLocation` з тим самим `clientRequestId` (див. 2.5), `ingest-schedule`.

**Нормативні вимоги контракту:**

- **INT-01.** Усі публічні методи повертають `Result<T>`; штатні помилки не кидаються; коди й `details` стабільні та безпечні (без сирих SQL/stack/секретів); невідомий код PWA трактує як `INTERNAL`.
- **INT-02.** Ідентичність і права визначає сервер (`auth.uid()`, стан профілю, роль); `user_id`, `role`, `status` ніколи не приймаються з клієнта; чужий `id` дає `NOT_FOUND`/`FORBIDDEN` без розкриття даних.
- **INT-03.** Операції, які можна повторити, ідемпотентні за ключем наміру: згода, реєстрація підписки, створення локації з `clientRequestId`, ingest за власним `content_hash`, тик/звірка; повтор не створює дубля.
- **INT-04.** Контракт версіонується: semver SDK, `schema_version` у `InitInfo`, `v` у push-payload, `major` контракту даних ingest; несумісність → `SCHEMA_INCOMPATIBLE` або ігнорування невідомого `kind`.
- **INT-05.** Публічні, адмінські, парсерні й системні поверхні розділені: адмінські RPC/Edge не входять до SDK; ingest/dispatch/cleanup автентифікуються секретами; `service_role` і секрети не потрапляють у клієнт.

## 2. Публічні типи SDK

### 2.1. Результат і помилка

```ts
export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface ApiError {
  /** Машинний код; повний перелік — у розділі 4. */
  code: ErrorCode;
  /** Безпечні для показу структуровані деталі (без секретів і сирих SQL-помилок). */
  details?: Record<string, unknown>;
  /** Чи має сенс повторити той самий виклик пізніше (мережа/5xx/429). */
  retryable?: boolean;
  /** Для RATE_LIMITED: через скільки секунд повторити. */
  retryAfterSeconds?: number;
  /** Ідентифікатор запиту для звернення в підтримку (не містить персональних даних). */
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
```

Правила:

- `details` містить лише безпечні машинні поля: `field`, `currentVersion`, `limit`, `max`, `retryAfterSeconds`, `currentState` тощо. Сирі тексти PostgreSQL, stack trace, токени й персональні дані не повертаються.
- `NOT_AUTHENTICATED` — сесії немає або вона прострочена й не відновлюється. PWA переводить у `guest`/екран входу.
- `FORBIDDEN` — сесія є, але дія заборонена роллю (наприклад, не-адмін звернувся до адмінського RPC). Не розкриває, чи існує об’єкт.
- `NOT_FOUND` — об’єкта немає **або** він чужий (щоб не розкривати існування чужих даних).
- `NETWORK_ERROR`/`TIMEOUT` не означають вихід із акаунта: стан сесії лишається локальним.
- Невідомий код PWA трактує як `INTERNAL` і показує загальну помилку з `requestId`.

### 2.2. Конфігурація та ініціалізація

```ts
export interface SdkConfig {
  supabaseUrl: string;          // https://<project-ref>.supabase.co
  supabaseAnonKey: string;      // публічний anon key (не секрет)
  vapidPublicKey: string;       // публічний VAPID-ключ (base64url, стиснений)
  /** Абсолютний origin PWA для OAuth redirect; має бути в allow-list Supabase. */
  appOrigin?: string;
  /** Куди повернутися після OAuth (відносний шлях PWA). */
  redirectPath?: string;
  /** Таймаут одного мережевого виклику, мс (за замовчуванням 15000). */
  requestTimeoutMs?: number;
  /** Мова інтерфейсу для службових рядків; не впливає на тексти push. */
  locale?: 'uk';
}

export interface InitInfo {
  sdkVersion: string;           // напр. '0.1.0'
  schemaVersion: number;        // app_settings.schema_version
  consentVersion: string;       // поточна версія згоди
  limits: {
    maxLocations: number;       // 2
    leadOptions: number[];      // [10, 15, 20] — enabled-набір
    locationNameMax: number;    // 30
    feedbackTextMax: number;    // 2000
  };
  serverTime: string;           // ISO; для діагностики розбіжності годинників
}

export function init(config: SdkConfig): Promise<Result<Sdk>>;
```

- `consentVersion` **не** передається в `SdkConfig`: джерело — серверна конфігурація, щоб застарілий клієнтський бандл не «погодився» на стару версію. Якщо потрібне попереднє відображення тексту, PWA бере поточну версію з `InitInfo`.
- `init()` повторно викликати безпечно: повертається той самий екземпляр для тієї самої конфігурації; інша конфігурація — помилка програмування/`INVALID_STATE`.
- `init()` не кидає виняток, якщо мережа недоступна: `Result` із `NETWORK_ERROR`.

### 2.3. Доступ, профіль, локації

```ts
export type AccessState =
  | 'guest' | 'needs_consent' | 'active' | 'blocked';

export interface AccessSnapshot {
  state: AccessState;
  currentConsentVersion: string;
  acceptedConsentVersion: string | null; // null для guest/першого входу
  isConsentUpdate: boolean;              // у v1 завжди false (рішення 2A: одноразова згода)
  /** true, коли до автовидалення за неактивністю лишилося ≤ 14 днів. */
  inactivityWarningActive: boolean;
  /** Планова дата автовидалення (ISO 8601), якщо попередження активне. */
  inactivityDeletionAt: string | null;
}

export interface Profile {
  email: string;                  // з Auth; лише для показу власнику
  defaultSubqueue: string | null;
  tomorrowNotify: boolean;
  consentVersion: string;
  consentAt: string;
  stayConfirmedAt: string | null;
}

export interface QuietHours { from: string; to: string; } // 'HH:MM', from != to

export interface Location {
  id: string;
  name: string;
  subqueue: string;               // 'N.M' із довідника
  leadMinutes: number;            // з leadOptions
  quietHours: QuietHours | null;  // null = 24/7
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LocationInput {
  name: string;
  subqueue: string;
  leadMinutes: number;
  quietHours: QuietHours | null;
  isActive?: boolean;             // типово true при створенні
  /** Необов’язковий UUID спроби для ідемпотентності створення (див. 2.5). */
  clientRequestId?: string;
}

export type LocationPatch = Partial<Omit<LocationInput, 'clientRequestId'>>;

export interface Subqueue { code: string; queueNo: number; sortOrder: number; }

export interface ProfilePatch {
  defaultSubqueue?: string | null;
  tomorrowNotify?: boolean;
}

export type PushStatus =
  | 'unsupported' | 'needs_ios_install' | 'default' | 'disabled'
  | 'denied' | 'subscribed' | 'lost';

export type FeedbackCategory = 'bug' | 'idea' | 'other';
```

- `LocationInput.isActive` не може бути відсутнім у відповіді; у `LocationPatch` будь-яке поле може бути відсутнім.
- `quietHours: null` — режим 24/7. Форма `{ from, to }` з `from = to` недопустима.
- `createLocation` генерує `id` на сервері. `updateLocation(id, patch)` застосовує патч до поточної локації й валідує **підсумковий** стан; невідомі поля патча відхиляються `VALIDATION_ERROR`.
- `getLeadOptions()` повертає `number[]` (лише enabled-значення); `listSubqueues()` — відсортований довідник за `sortOrder`.

### 2.4. Методи екземпляра `Sdk`

Усі методи асинхронні й повертають `Result<T>`, якщо нижче не вказано інше. Події (`on…`) — синхронні підписки; повертають функцію відписки.

| Метод | Вхід | Успіх `data` | Примітка |
|---|---|---|---|
| `init(config)` (статична) | `SdkConfig` | `Sdk` | див. 2.2 |
| `info` (readonly поле) | — | `InitInfo` | версія SDK/схеми, `consentVersion`, ліміти, `serverTime` |
| `getAccessState()` | — | `AccessSnapshot` | перевіряє сесію + сервер |
| `onAccessStateChange(cb)` | `(snapshot) => void` | `() => void` | подія при зміні стану/сесії |
| `signInWithGoogle(redirectTo?)` | `string?` | `{ redirecting: true }` | ініціює OAuth-редирект; після повернення — `getAccessState()` |
| `signOut()` | — | `{ signedOut: true }` | відв’язує push поточного пристрою (best-effort) і сесію |
| `acceptConsent(version)` | `string` | `AccessSnapshot` | лише поточна версія |
| `declineConsent()` | — | `{ accountDeleted: boolean }` | перший вхід: акаунт видалено; оновлення: лише вихід |
| `getProfile()` | — | `Profile` | `CONSENT_REQUIRED`, якщо профілю немає |
| `updateProfile(patch)` | `ProfilePatch` | `Profile` | `defaultSubqueue` перевіряється на чинність |
| `listSubqueues()` | — | `Subqueue[]` | публічний довідник |
| `getLeadOptions()` | — | `number[]` | enabled-набір |
| `listLocations()` | — | `Location[]` | відсортовано за `createdAt` |
| `createLocation(input)` | `LocationInput` | `Location` | `201`-семантика; ліміт/унікальність — на сервері |
| `updateLocation(id, patch)` | `string`, `LocationPatch` | `Location` | часткове оновлення; порожній патч → `VALIDATION_ERROR` |
| `deleteLocation(id)` | `string` | `{ deleted: true }` | скасовує `pending` попередження локації |
| `getPushStatus()` | — | `PushStatus` | локальна перевірка + серверна звірка; не запитує дозвіл |
| `onPushStatusChange(cb)` | `(status) => void` | `() => void` | зокрема після `enablePush`/`disablePush`/`syncPush` |
| `enablePush()` | — | `PushStatus` | **мусить** викликатися з обробника явного натискання |
| `disablePush()` | — | `PushStatus` | відв’язує поточний пристрій; ставить `disabled` |
| `syncPush()` | — | `PushStatus` | звіряє локальну підписку із сервером; не відновлює після `disabled` |
| `sendTestPush()` | — | `{ accepted: true; cooldownSeconds: number }` | 1 раз на 5 хв на пристрій |
| `deleteAccount()` | — | `{ deleted: true }` | миттєве незворотне самовидалення через Edge `delete-account` (JWT) |
| `confirmStay()` | — | `{ stayConfirmedAt: string }` | «Залишити акаунт»; скидає цикл неактивності |
| `submitFeedback(input)` | `{ category; text }` | `{ id: string; createdAt: string }` | ліміт 5/24 год |
| `onLocationsChange(cb)` | `(locations) => void` | `() => void` | після успішних змін локацій |
| `getServerTime()` | — | `{ now: string }` | необов’язковий діагностичний метод |
| `dispose()` | — | `void` | відписує слухачів і звільняє ресурси; не виходить із сесії |

Пояснення до ключових методів:

- **`signInWithGoogle(redirectTo?)`** — передає `redirectTo` лише якщо він дозволений конфігурацією PWA (same-origin `appOrigin`); інакше `VALIDATION_ERROR`. Виклик не повертає сесію: браузер іде на Google. Після повернення PWA знову створює SDK, викликає `getAccessState()`.
- **`acceptConsent(version)`** — приймає лише `InitInfo.consentVersion`; інша версія → `CONSENT_VERSION_MISMATCH` із `details.currentVersion`. Повторне прийняття тієї самої версії ідемпотентне.
- **`declineConsent()`** — для першого входу (`isConsentUpdate = false`) видаляє порожній Auth-акаунт і завершує сесію; для оновлення версії (`true`) не видаляє акаунт, лише завершує сесію, а стан лишається `needs_consent`.
- **`enablePush()`**:
  1. перевіряє підтримку й iOS-install; інакше `PUSH_UNSUPPORTED` / `PUSH_IOS_INSTALL_REQUIRED` (без запиту дозволу);
  2. якщо дозвіл `denied` — `PUSH_PERMISSION_DENIED`;
  3. запитує `Notification.requestPermission()` **у контексті користувацького жесту**; якщо не `granted` — `PUSH_PERMISSION_DENIED`;
  4. бере `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`; якщо є чинна підписка — використовує її;
  5. реєструє на сервері (`register_subscription`) і повертає `subscribed`;
  6. знімає локальний маркер `disabled`.
  Дозвіл, наданий у браузері, але без реєстрації на сервері, не дає стану `subscribed`.
- **`getPushStatus()`** — не має побічних ефектів і не запитує дозвіл. Порядок визначення: непідтримуваний контекст → `unsupported`; iOS не standalone → `needs_ios_install`; `Notification.permission === 'denied'` → `denied`; локальний маркер `disabled` → `disabled`; немає дозволу → `default`; дозвіл є, але підписки немає або сервер не підтверджує → `lost`; інакше `subscribed`. Мережева помилка під час серверної звірки повертає `NETWORK_ERROR`, не змінює локальний стан і не переводить у `lost`; PWA показує останній відомий стан із позначкою «не вдалося перевірити».
- **`disablePush()`** — відв’язує endpoint на сервері, робить `unsubscribe()` локально (best-effort), виставляє маркер `disabled`. Якщо мережева відв’язка не вдалася, локальна підписка все одно скасовується, щоб припинити доставку; серверний запис стане недійсним після 404/410.
- **`syncPush()`** — викликається PWA при відкритті кабінету/поверненні фокусу й після події `pushsubscriptionchange` у service worker. Порівнює локальну підписку з сервером: якщо локальна змінилася — реєструє нову; якщо локальної немає, а сервер вважає пристрій активним — повертає `lost`; якщо маркер `disabled` — нічого не робить і повертає `disabled`.
- **`deleteAccount()`** — викликає Edge Function `delete-account` із JWT поточного користувача. Сервер миттєво видаляє Auth-акаунт через Admin API (БД каскадно видаляє всі дані) і записує знеособлений UUID у `audit_log`; останнього активного `admin` видалити заборонено (`INVALID_STATE`). Після успіху SDK завершує локальну сесію.
- **`confirmStay()`** — доступний для `active`. Оновлює `stay_confirmed_at` і скидає `inactivityWarningActive`.
- **`submitFeedback(input)`** — `category` з переліку, `text` 1–2000 символів після trim; HTML не інтерпретується, зберігається як текст.

### 2.5. Ідемпотентність створення локації

`LocationInput` може містити необов’язковий `clientRequestId?: string` (UUID, генерує PWA на спробу створення). Сервер зберігає його разом із локацією (унікальний у межах користувача на короткий строк, наприклад 24 год) і на повтор із тим самим id повертає вже створену локацію без дублювання. Це захищає від подвійного натискання й повтору після таймауту. Поле необов’язкове; без нього повтор може створити другу локацію, якщо перша вже збереглася й ліміт дозволяє.

### 2.6. Події SDK

- `onAccessStateChange(cb)` — спрацьовує при зміні стану доступу, вході/виході, після `acceptConsent`/`declineConsent`/`deleteAccount` та при оновленні сесії, що змінило `AccessState`. Не спрацьовує на кожне мережеве оновлення, якщо стан не змінився.
- `onPushStatusChange(cb)` — після зміни `PushStatus`; також при `visibilitychange`/`focus`, якщо PWA викликала `syncPush()`.
- `onLocationsChange(cb)` — після успішних `createLocation`/`updateLocation`/`deleteLocation` і після `syncLocations()` (якщо додано).
- Слухачі не повинні блокувати обробник; SDK не гарантує порядок між різними типами подій. Після `dispose()` жоден слухач не викликається.
- SDK не зберігає персональні дані поза сесією Supabase (сховище Auth) і локальними технічними маркерами (наприклад, `disabled` для push). Кешування локацій між запусками не передбачене.

## 3. Життєвий цикл виклику

### 3.1. Типовий порядок

```ts
import { init } from '@svitlosk/client';

const initResult = await init({
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
  supabaseAnonKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  vapidPublicKey: import.meta.env.VITE_VAPID_PUBLIC_KEY,
  appOrigin: window.location.origin,
  redirectPath: '/account',
});
if (!initResult.ok) return showError(initResult.error);
const sdk = initResult.data;

const access = await sdk.getAccessState();
if (!access.ok) return showError(access.error);
switch (access.data.state) {
  case 'guest': /* кнопка входу */ break;
  case 'needs_consent': /* екран згоди з access.data.currentConsentVersion */ break;
  case 'blocked': /* контакт і вихід */ break;
  case 'active': /* кабінет; якщо access.data.inactivityWarningActive — показати «Залишити акаунт» */ break;
}

sdk.onAccessStateChange((snapshot) => render(snapshot));
```

### 3.2. Помилки та стан

| Помилка | Що робить SDK | Що робить PWA |
|---|---|---|
| `NETWORK_ERROR` / `TIMEOUT` | не змінює відомий стан | показує «немає зв’язку», пропонує повторити; не виходить із сесії |
| `NOT_AUTHENTICATED` | скидає локальний стан сесії на `guest` | перехід на вхід |
| `ACCOUNT_BLOCKED` | стан `blocked` | екран блокування + контакт |
| `CONSENT_REQUIRED` / `CONSENT_VERSION_MISMATCH` | оновлює `AccessSnapshot` | екран згоди з актуальною версією |
| `RATE_LIMITED` | нічого | показує таймер `retryAfterSeconds` |
| `SCHEMA_INCOMPATIBLE` | блокує роботу SDK | просить оновити застосунок |
| `INTERNAL` | логує `requestId` без персональних даних | загальна помилка, можливість повторити |

## 4. Коди доменних помилок і ситуації

| Код | Коли | `details` (приклади) |
|---|---|---|
| `LOCATION_LIMIT_REACHED` | створення третьої локації | `{ limit: 2 }` |
| `SUBQUEUE_TAKEN` | підчерга вже зайнята іншою локацією користувача | `{ subqueue }` |
| `SUBQUEUE_UNKNOWN` | коду немає в довіднику | `{ subqueue }` |
| `LEAD_OPTION_INVALID` | `leadMinutes` не з enabled-набору | `{ allowed: [10,15,20] }` |
| `QUIET_RANGE_INVALID` | `from = to` або некоректний `HH:MM` | `{ field: 'quietHours' }` |
| `VALIDATION_ERROR` | довжина/формат/невідоме поле/порожній патч | `{ field, reason }` |
| `NOT_FOUND` | локації немає або вона чужа; профіль відсутній | — |
| `INVALID_STATE` | дія недопустима в поточному стані (напр., `deleteAccount` останнім активним `admin`) | `{ currentState }` |
| `FEEDBACK_LIMIT_REACHED` | 6-те звернення за 24 години | `{ limit: 5, retryAfterSeconds }` |
| `TEST_PUSH_COOLDOWN` | тестовий push частіше ніж раз на 5 хв | `{ retryAfterSeconds }` |
| `PUSH_PERMISSION_DENIED` | користувач відхилив або браузер заблокував дозвіл | `{ reason: 'denied' \| 'dismissed' }` |
| `PUSH_IOS_INSTALL_REQUIRED` | iPhone/iPad Safari без standalone | — |
| `PUSH_UNSUPPORTED` | немає Push API / service worker / secure context | — |
| `PUSH_SUBSCRIPTION_MISSING` | локальної підписки немає під час операції | — |
| `PUSH_SUBSCRIPTION_MISMATCH` | endpoint належить іншому користувачу й не може бути прив’язаний | — |
| `RATE_LIMITED` | перевищено будь-який ліміт із 6 | `{ scope, retryAfterSeconds }` |
| `CONSENT_VERSION_MISMATCH` | передано не поточну версію | `{ currentVersion }` |
| `SCHEMA_INCOMPATIBLE` | версія SDK несумісна зі схемою | `{ sdkVersion, schemaVersion }` |

Коди `ACCOUNT_BLOCKED`, `CONSENT_REQUIRED`, `NOT_AUTHENTICATED`, `FORBIDDEN` описані в 2.1/3.2.

## 5. Сповіщення й payload

### 5.1. Формат payload

Push-payload — компактний JSON (UTF-8), цільовий розмір ≤ 1 КБ, абсолютний максимум — 2 КБ (обмеження браузерів нижчі; перевіряється тестом):

```json
{
  "v": 1,
  "id": "0b7e4f9c-2f3d-4a51-9a2e-1d0c6b3f7a10",
  "kind": "off_warning",
  "title": "Дім: відключення через 15 хв",
  "body": "Підчерга 3.1 · 18:30–19:30",
  "url": "/?view=location&id=0b7e4f9c-2f3d-4a51-9a2e-1d0c6b3f7a10",
  "tag": "svitlosk:loc:7a1c9e2f",
  "ts": "2026-12-27T18:15:00+02:00"
}
```

| Поле | Обов’язкове | Призначення |
|---|---|---|
| `v` | так | версія формату (1); невідома — service worker ігнорує payload без помилки |
| `id` | так | UUID логічного запису черги (не `user_id`); для `notificationclick` і дедуплікації |
| `kind` | так | `off_warning`, `on_warning`, `tomorrow_ready`, `tomorrow_changed`, `inactivity_warning`, `test` |
| `title`, `body` | так | готові українські тексти за шаблонами 5.2 |
| `url` | так | відносний шлях PWA для відкриття (same-origin); не містить персональних даних |
| `tag` | ні | тег для заміни/угруповання сповіщень у браузері |
| `ts` | так | момент формування (ISO 8601 зі зсувом) |

Заборонено в payload: email, `user_id`, назва пошти, токени, ключі підписки, точна адреса, вільний текст звернення, дані інших локацій. Назва локації — єдиний користувацький текст у payload. `url` не містить локацію/особу в параметрах, крім `id` локації (випадковий UUID).

### 5.2. Шаблони текстів

Тексти формує **сервер**; PWA/service worker їх не перекладають і не збирають самостійно. `{name}` — назва локації, `{N}` — `leadMinutes` (10/15/20), `{X.X}` — код підчерги, `{HH:MM}` — київський час, `{DD.MM}` — дата графіка у форматі день.місяць.

| `kind` | `title` | `body` |
|---|---|---|
| `off_warning` | `{name}: відключення через {N} хв` | `Підчерга {subqueue} · {start}–{end}` |
| `on_warning` | `{name}: світло з’явиться через {N} хв` | `Підчерга {subqueue} · очікуємо о {time}` |
| `tomorrow_ready` | `Графік на {DD.MM} з’явився` | `Відкрийте застосунок, щоб переглянути` |
| `tomorrow_changed` | `Графік на {DD.MM} змінився` | `Відкрийте застосунок, щоб переглянути` |
| `inactivity_warning` | `Збережіть акаунт SvitloSk` | `Скоро акаунт буде видалено через тривалу неактивність. Відкрийте застосунок, щоб залишити його` |
| `test` | `Тестове сповіщення` | `Сповіщення на цьому пристрої працюють` |

Примітки:

- `{start}`/`{end}` для блоку, що перетинає північ: `22:00–02:00` (можливо, з уточненням «наступної доби» — [Q-16](open-questions.md#q-16)). Для блоку, що закінчується о 24:00, `{end}` = `24:00` або `00:00` — остаточне формулювання [Q-16](open-questions.md#q-16); до рішення — `24:00`.
- `{N}` — налаштоване `leadMinutes`, а не фактично залишковий час. Якщо відправка затрималася в межах 3 хв, текст не перераховується (погоджені шаблони); альтернатива — [Q-16](open-questions.md#q-16).
- Тексти `inactivity_warning` і `tomorrow_changed` є **пропозицією** первинної редакції: у вихідних матеріалах вони не були затверджені ([Q-06](open-questions.md#q-06)). До затвердження вони не є публічним зобов’язанням.
- `inactivity_warning` за пропозицією [Q-06](open-questions.md#q-06) надсилається один раз за цикл, плановий час — 10:00 за Києвом, без тихих годин локацій; `Urgency: normal`, TTL 24 години. Текст не обіцяє рівно 14 днів, якщо фактично лишилося менше.
- Тексти не містять пошти, `user_id`, точного часу відправки, назв інших локацій.

### 5.3. Поведінка клієнта при `push`

- Service worker приймає подію `push`, читає `payload.json()` (у разі помилки парсингу — не падає, логує безпечний код), показує `showNotification` із `title`, `body`, `tag`, `data: { url, id, kind }`.
- `v` невідомий або `kind` невідомий — не показувати (щоб старі клієнти не падали на нових типах); у лог — код.
- `notificationclick`: закриває сповіщення й відкриває/фокусує вікно PWA на `url` (same-origin перевіряється); якщо вікно вже відкрите — `focus()` і навігація всередині SPA.
- Тексти інтерфейсу після кліку — у PWA; payload несе лише `url` і `id`.

## 6. Ліміти частоти

| Дія | Ліміт | Область | Відповідь |
|---|---|---|---|
| `createLocation`/`updateLocation`/`deleteLocation` (разом) | 30 / годину | користувач | `RATE_LIMITED` |
| `submitFeedback` | 5 / 24 год | користувач | `FEEDBACK_LIMIT_REACHED` |
| `sendTestPush` | 1 / 5 хв; додатково 10 / год | користувач + endpoint | `TEST_PUSH_COOLDOWN` / `RATE_LIMITED` |
| `register_subscription` | 60 / годину | користувач | `RATE_LIMITED` |
| `acceptConsent` | 10 / годину | користувач | `RATE_LIMITED` |
| `confirmStay` | 30 / годину | користувач | `RATE_LIMITED` |
| `dispatch-due` | не більше одного активного пакета на запис | система | `409`/порожній пакет |

- Ліміти зберігаються в `app_settings` і можуть змінюватися без релізу SDK; значення в таблиці — початкові.
- Вікно — ковзне (fixed window для годинних лімітів припустимий, якщо не дає подвійного сплеску; у v1 — ковзне вікно за `rate_limit_events`).
- Відповідь містить `retryAfterSeconds`; PWA показує його користувачу й блокує повторну дію до спливу.
- Ліміти не замінюють перевірку прав; `429` не є авторизаційною помилкою.

## 7. Прийом графіка: `ingest-schedule`

### 7.1. HTTP-контракт

| Параметр | Значення |
|---|---|
| Метод | `POST` |
| URL | `{SUPABASE_URL}/functions/v1/ingest-schedule` |
| `Content-Type` | `application/json; charset=utf-8` |
| Автентифікація | `x-ingest-secret: <секрет>` (лише сервер-парсер; ніколи не в SDK/PWA) |
| Розмір тіла | ≤ 1 МБ |
| Таймаут парсера | 10 с |
| Повтори парсера | мережа, `5xx`, `429`: до 3 разів із паузами 10/30/90 с |
| Ідемпотентність | за власним `content_hash` (не за `block_hash` парсера) |

Тіло запиту (реальний формат `ATomchuk/Parser-SvitloSk-2`, `data_contract 1.4`):

```json
{
  "event": "datasets_updated",
  "sent_at": "2026-12-29T21:25:12+02:00",
  "run_id": "2026-12-29T19:25:00Z-1234",
  "datasets": [
    {
      "key": "gpv/tomorrow",
      "manifest": {
        "path": "data/gpv/tomorrow.json",
        "schema_version": "1.0",
        "sha256": "4fd9ea35a17b3a330dff7ec6854e70e971dc222503741ae6aad08444344d8275",
        "generated_at": "2026-12-29T21:23:27+02:00",
        "date": "2026-12-30",
        "status": "ok"
      },
      "content": {
        "schema_version": "1.0",
        "dataset": "gpv",
        "slice": "tomorrow",
        "date": "2026-12-30",
        "status": "initial",
        "revision": 1,
        "generated_at": "2026-12-29T21:23:27+02:00",
        "source_url": "https://hoe.com.ua/page/pogodinni-vidkljuchennja",
        "subqueues": {
          "3.1": {
            "intervals": [{ "from": "14:00", "to": "17:00" }],
            "grid_48": "111111111111111111111111111100000011111111111111"
          },
          "4.1": {
            "intervals": [{ "from": "22:00", "to": "24:00" }],
            "grid_48": "111111111111111111111111111111111111111111110000"
          }
        },
        "changed_subqueues": ["3.1", "4.1"],
        "revisions_summary": []
      }
    }
  ]
}
```

- `datasets` — 1..2 елементи; `key` ∈ `{gpv/today, gpv/tomorrow}`; дублікати й невідомі ключі — `400`.
- `manifest` — метадані маніфесту (`status` у маніфесті буває `"ok"` або `"waiting"`; `revision` міститься саме в `content`). Модуль ухвалює рішення за `content` і власним `content_hash`.
- `content` — повний вміст файлу `data/gpv/{today,tomorrow}.json` (`schemas/gpv-slice.schema.json`); **обов’язкові поля**: `date`, `status`, `revision`, `subqueues` (мапа 12 кодів на `{ intervals: [{ from, to }], grid_48 }`). `changed_subqueues` і `revisions_summary` — необов’язкові діагностичні поля.
- Основна доставка — `curl POST` у workflow `Parser-SvitloSk-2` (`gpv-today.yml`, `gpv-tomorrow.yml`, `daily-rollover.yml`) із `continue-on-error: true`. Резервний шлях (опційно) — читання `https://atomchuk.github.io/Parser-SvitloSk-2/data/manifest.json` та відповідних JSON ([Q-10](open-questions.md#q-10)).
- `date` у `manifest` і `content` має збігатися; `key` має відповідати даті (для `today` — поточна київська дата на момент прийому, для `tomorrow` — наступна; розбіжність → `400 date_key_mismatch`, окрім вікна зміни доби, коли приймається будь-яка з двох).
- Невідомі додаткові поля в `content` ігноруються (сумісність у межах `minor`), але не впливають на хеш.

### 7.2. Відповіді

```json
{
  "ok": true,
  "requestId": "req_7f3a…",
  "results": [
    {
      "key": "gpv/tomorrow",
      "date": "2026-12-28",
      "revision": 1,
      "result": "accepted",
      "contentHash": "sha256:…",
      "message": null
    }
  ]
}
```

| HTTP | Коли | Тіло/дія парсера |
|---|---|---|
| `200` | усі набори `accepted`, `accepted_revision`, `duplicate` або `ignored_stale` | `results[]`; повтори не потрібні |
| `400` | невалідний JSON/схема/ключ/дата, завелике число наборів | `{ ok: false, error: { code, details }, requestId }`; **не повторювати** |
| `401` | немає/невірний `x-ingest-secret` | без деталей; не повторювати |
| `409` | конфлікт ревізії (та сама `revision`, інший вміст) — жоден набір не застосовано | `error.code = 'revision_conflict'`, `details` з ключем/датою; не повторювати без виправлення |
| `413` | тіло > 1 МБ | не повторювати |
| `429` | ліміт частоти | `Retry-After`; повторити пізніше |
| `500`/`503` | тимчасова помилка/недоступність БД | `retryable: true`; повторити за 10/30/90 с |

- **Атомарність запиту:** якщо хоч один набір не проходить валідацію або конфлікт ревізії — не застосовується жоден; парсер надішле їх повторно.
- `duplicate` і `ignored_stale` — успішні (`200`), щоб парсер не робив зайвих повторів.
- Відповідь не містить даних користувачів, SQL і внутрішніх шляхів.
- **Секрет** зберігається в секретах Edge Functions і в секретах парсера; ротація — [10](10-operations.md#4-секрети-й-конфігурація). Відсутність секрету в Edge → `503` (конфігураційна помилка), у парсера — сигнал у журналі.

## 8. Адмінські серверні можливості

Адмінка — окремий застосунок; SDK не надає цих методів. Усі виклики — з JWT адміна; сервер перевіряє `role = admin` і `status = active` (функція `is_admin()`), а також пише дію в `audit_log` з `actor_id`, `action`, `target`, `at`, `meta` без секретів. Спроба не-адміна → `FORBIDDEN` без даних.

### 8.1. RPC (читання й безпечні зміни)

| Функція | Призначення | Основні параметри/результат |
|---|---|---|
| `admin_get_system_status()` | метрики «Стану системи» (розділ 10 [04](04-notification-engine.md#10-метрики-стану-системи)) | об’єкт метрик; без персональних даних, крім агрегатів |
| `admin_list_users(p_search, p_filter, p_sort, p_cursor, p_limit)` | список користувачів | сторінки ≤ 50; фільтр `blocked`; сортування за реєстрацією/останнім входом; email повністю |
| `admin_get_user(p_user_id)` | картка користувача | email, дати, статус, локації, підписки (без ключів!), згода |
| `admin_list_feedback(p_status, p_cursor, p_limit)` | звернення (без повного тексту) | ≤ 50; `preview` = перші 100 символів у списку; `nextCursor` |
| `admin_get_feedback(p_id)` | картка звернення | повний текст звернення або `NOT_FOUND` |
| `admin_update_feedback_status(p_id, p_status)` | `new → read → closed` | запис в `audit_log` |
| `admin_list_recent_events(p_limit)` | 50 останніх подій `audit_log` + `ingest_log` | без секретів; тип, час, короткий опис |

- Списки курсорні (`p_cursor` — `timestamptz`), `p_limit` ≤ 50; у відповіді `{ items, nextCursor }` (міграція `0013` додає tie-breaker за UUID і напрямок для `created_asc` / `last_login_desc`).
- `admin_get_user` повертає `platform`, `user_agent`, дати підписок, але **не** `endpoint`/`p256dh`/`auth` (ключі шифрування не показуються навіть адміну).

### 8.2. Edge Functions (небезпечні дії)

| Функція | Дія | Правила |
|---|---|---|
| `admin-block` | `{ userId, reason? }` | бан у Auth (спочатку), `status = blocked`, відв’язка всіх підписок, скасування `pending`/`claimed`; не можна заблокувати останнього `admin`; аудит |
| `admin-unblock` | `{ userId }` | зняття бану, `status = active`; push треба ввімкнути знову; аудит |
| `admin-delete` | `{ userId, reason? }` | видалення Auth-користувача через Admin API, каскад даних; не можна видалити останнього `admin`; аудит із знеособленим UUID; для відсутнього повертає `200 { deleted: true, alreadyDeleted: true }` |
| `admin-set-paused` | `{ paused: boolean, reason: string }` (1–200 симв.) | зміна `sending_paused`; причина обов’язкова і при паузі, і при відновленні; аудит; банер у «Стані системи» |
| `account-cleanup` (службова, **не** адмінська) | без користувацьких параметрів; автентифікація `x-cleanup-secret` | автовидалення Auth-акаунтів після 12 міс неактивності (крім `admin`) і, за [Q-08](open-questions.md#q-08), порожніх Auth-акаунтів без профілю старших за 24 год; виклик із `pg_cron`/`pg_net`; не приймає JWT користувача |

- Кожна **адмінська** Edge Function перевіряє: наявність і валідність JWT, `is_admin()`, `status = active`; для `admin-delete` — повторна перевірка «не останній адмін» у транзакції. Службові Edge (`ingest-schedule`, `dispatch-due`, `account-cleanup`) автентифікуються власними секретами, а не JWT адміна.
- Помилки — у форматі `ApiError` (`FORBIDDEN`, `NOT_FOUND`, `INVALID_STATE`, `INTERNAL`); сирі відповіді Admin API не повертаються.
- Ідемпотентність: повторний `admin-block` для вже заблокованого — успіх без повторного бана; повторний `admin-delete` для відсутнього — `200` з `alreadyDeleted: true` (або `NOT_FOUND` — обрати одне й зафіксувати в тесті; рекомендація — успіх, щоб повтор не був помилкою).
- `account-cleanup` не належить до адмінського UI і не викликається з JWT; він працює лише із секретом із Vault, повторно перевіряє умови видалення (не видаляє адмінів, не видаляє профіль, якщо він з’явився) і фіксує результат у `audit_log`/лічильниках. Автовидалення не вимагає попереднього push (він — нагадування, не умова).
- Деталі UI й сценаріїв — [08](08-pwa-integration.md#9-адміністрування-межі-й-вимоги-до-ui) і [09](09-quality-and-release.md).

## 9. Відповідність RPC ↔ SDK

| Метод SDK | Серверний виклик | Тип |
|---|---|---|
| `init` | `get_public_config()` | RPC |
| `getAccessState` | `get_access_snapshot()` (+ Auth-сесія) | RPC |
| `signInWithGoogle` | Supabase Auth OAuth | Auth |
| `signOut` | `detach_subscription(p_endpoint)` + Auth signOut | RPC + Auth |
| `acceptConsent` | `accept_consent(p_version)` | RPC |
| `declineConsent` | Edge `decline-consent` | Edge |
| `getProfile` / `updateProfile` | `get_profile()`, `update_profile(p_patch)` | RPC |
| `listSubqueues` / `getLeadOptions` | `list_subqueues()`, `get_lead_options()` | RPC |
| `listLocations` / `createLocation` / `updateLocation` / `deleteLocation` | `list_locations()`, `create_location(p_input)`, `update_location(p_id, p_patch)`, `delete_location(p_id)` | RPC |
| `getPushStatus` / `syncPush` | локальна перевірка + `get_push_state(p_endpoint)` | RPC |
| `enablePush` | `register_subscription(p_subscription, p_platform)` | RPC |
| `disablePush` | `detach_subscription(p_endpoint)` | RPC |
| `sendTestPush` | Edge `test-push` | Edge |
| `deleteAccount` | Edge `delete-account` | Edge (JWT) |
| `confirmStay` | `confirm_stay()` | RPC |
| `submitFeedback` | `submit_feedback(p_category, p_text)` | RPC |
| *(адмінка)* | `admin_*` RPC + Edge `admin-block`, `admin-unblock`, `admin-delete`, `admin-set-paused` | — |
| *(парсер)* | Edge `ingest-schedule` | секрет |
| *(планувальник)* | Edge `dispatch-due` | секрет |
| *(система)* | Edge `account-cleanup` | секрет `CLEANUP_SECRET` |

Усі RPC викликаються через PostgREST `/rest/v1/rpc/<name>` з `Authorization: Bearer <access_token>` і `apikey: <anon>`; Edge Functions — через `/functions/v1/<name>` з `Authorization: Bearer <access_token>` (публічні/адмінські) або заголовком секрету (службові). Точні назви можуть бути уточнені при кодуванні з обов’язковим оновленням цієї таблиці й [06](06-data-model.md).

## 10. Сумісність і зміни

- **SDK:** `major` — несумісна зміна типів, методів або семантики помилок; `minor` — нові необов’язкові поля/методи/коди; `patch` — виправлення без зміни контракту. Нові коди помилок PWA обробляє як `INTERNAL`.
- **Схема БД:** кожна міграція, що змінює публічний контракт, збільшує `app_settings.schema_version`. `init` порівнює сумісність: SDK знає мінімальну й максимальну підтримувану версію; поза діапазоном → `SCHEMA_INCOMPATIBLE`.
- **Push-payload:** поле `v`; додавання необов’язкових полів — сумісна зміна; новий `kind` старі клієнти ігнорують. Видалення/перейменування полів — нова `v`.
- **Ingest:** нові необов’язкові поля `content` ігноруються; зміна обов’язкових/семантики — нова `major` контракту даних і попередження в «Стані системи» ([04](04-notification-engine.md#10-метрики-стану-системи)). Зміни `data_contract.major` — лише з попередженням ≥ 7 днів ([Q-10](open-questions.md#q-10)).
- **Відкриті питання контракту:** назви RPC і Edge, формат `content` парсера (Q-10), тексти `tomorrow_changed`/`inactivity_warning` (Q-06/Q-16). Робоча назва npm-пакета й схеми — [Q-02](open-questions.md#q-02); ліцензію MIT затверджено 28.12.2026 ([Q-14](open-questions.md#q-14) закрито).

---

## Історія змін

- 27.12.2026 — первинна редакція (v0.1, на погодженні). Створено в межах підготовки документаційного каркаса; код ще не реалізовано.
- 29.12.2026 — редакція v0.2 (погоджено): схема `svitlosk2`, 4 стани `AccessState`, `sdk.info`, `clientRequestId?` у `LocationInput`, `inactivityWarningActive`/`inactivityDeletionAt` в `AccessSnapshot`, миттєве `deleteAccount()` (`delete-account`), реальний формат `Parser-SvitloSk-2` у §7.
- 28.12.2026 — Q-14 закрито (публічний репозиторій, MIT); уточнено посилання на відкриті питання контракту.
