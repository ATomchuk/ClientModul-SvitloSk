# 06 — Модель даних

> **Статус:** погоджено v0.2 · 29.12.2026  
> **Пов’язані:** [02 — Архітектура](02-architecture.md) · [03 — Доменна модель](03-domain-model.md) · [04 — Рушій сповіщень](04-notification-engine.md) · [05 — API](05-api-contract.md) · [07 — Безпека](07-security-and-privacy.md)  
> **Рішення:** [ADR-0002](decisions/0002-canonical-schedule.md), [ADR-0004](decisions/0004-reconciliation.md), [ADR-0005](decisions/0005-tomorrow-follow-state.md)

## 1. Принципи

1. **PostgreSQL у Supabase.** Схема — окрема, затверджена назва **`svitlosk2`** ([Q-02](open-questions.md#q-02)); `public` не використовується для таблиць модуля. Розширення — `pg_cron`, `pg_net`, `pgcrypto` (генерація UUID), за потреби `vault` (секрети).
2. **Час — `timestamptz` (UTC).** Локальні правила (Київ, тихі години, вікна) обчислюються функціями з `AT TIME ZONE 'Europe/Kyiv'`; у БД не зберігається «локальний час без зони».
3. **Джерело істини про користувача — `auth.users`.** Профіль — розширення з даними модуля; він не дублює email. Каскад видалення Auth → усі дочірні дані.
4. **Кожна таблиця має власника даних.** Персональні таблиці (профіль, локації, підписки, згода, звернення, стан «завтра») прив’язані до `user_id` і видаляються каскадом. Службові таблиці (черга, журнали, графіки) не містять персональних даних або знеособлюються.
5. **Обмеження — у БД, не лише в коді.** Унікальність, ліміти, check-обмеження й часткові індекси дублюють бізнес-правила. `SECURITY DEFINER`-функції виконують атомарні операції.
6. **Ідемпотентність через ключі.** Кожна операція, яку можна повторити (ingest, звірка, тик, реєстрація підписки), має природний унікальний ключ.
7. **Дані обмеженого строку — не назавжди.** Черга й журнал доставки — 3 доби, графіки — 35 діб, звернення й аудит — 12 міс. Очищення — щоденним завданням.
8. **Міграції — джерело фізичної істини.** Цей документ описує логічну модель; після створення `supabase/migrations/` саме вони фіксують типи, індекси й обмеження. Розбіжність усувається в тому самому PR.

## 2. Схема й перелік таблиць

| Група | Таблиці | Персональні дані |
|---|---|---|
| Конфігурація | `app_settings`, `subqueues`, `lead_options` | ні |
| Облікові записи | `profiles`, `consent_log` | так |
| Локації | `locations` | так |
| Push | `push_subscriptions` | так (endpoint, ключі) |
| Графік | `schedule_datasets`, `outage_blocks`, `ingest_log` | ні |
| Рушій | `notification_queue`, `delivery_log`, `tomorrow_follow_state` | черга — `user_id`; доставки — `subscription_id` |
| Зворотний зв’язок і журнали | `feedback`, `audit_log`, `daily_stats`, `page_hits_daily`, `rate_limit_events` | `feedback`, `rate_limit_events`; аудит — UUID цілі |

Усі таблиці — у схемі `svitlosk2` (всього 18 таблиць). Перелік enum-типів: `user_role`, `profile_status`, `notification_kind`, `notification_status`, `skip_reason`, `feedback_category`, `feedback_status`, `dataset_status`.

### 2.1. `app_settings`

Один рядок (`id boolean PK default true check (id)`) — налаштування рівня системи:

| Поле | Тип | Значення / призначення |
|---|---|---|
| `schema_version` | integer | версія контракту БД (див. [05](05-api-contract.md#10-сумісність-і-зміни)) |
| `consent_version` | text | поточна версія тексту згоди |
| `sending_paused` | boolean | пауза відправки push |
| `paused_at` | timestamptz | коли ввімкнено паузу |
| `paused_reason` | text | причина (до 200 символів) |
| `paused_by` | uuid | `actor_id` адміна |
| `max_locations` | smallint | 2 |
| `tolerance_minutes` | smallint | 3 |
| `dispatch_batch_size` | smallint | початково 100; уточнюється [Q-12](open-questions.md#q-12) |
| `dispatch_max_parallel` | smallint | початково 4 |
| `dispatch_deadline_ms` | integer | ліміт часу обробки пакета Edge (менший за 150 с wall-clock); уточнюється [Q-12](open-questions.md#q-12) |
| `reconcile_interval_seconds` | integer | запобіжна звірка |
| `tomorrow_window_start` | time | 18:00 (за Києвом) |
| `tomorrow_window_end` | time | 24:00 (за Києвом) |
| `tomorrow_debounce_seconds` | smallint | 180 |
| `tomorrow_max_changes` | smallint | 5 |
| `rate_limits` | jsonb | початкові ліміти з [05](05-api-contract.md#6-ліміти-частоти) |
| `updated_at` | timestamptz | |

- Зміна `sending_paused` — лише через `admin-set-paused` (Edge) або міграцію; прямий UPDATE із клієнта неможливий.
- `rate_limits` — єдине місце зміни лімітів без релізу; значення перевіряються check-обмеженням на допустимі діапазони.

### 2.2. Довідники: `subqueues`, `lead_options`

**`subqueues`**

| Поле | Тип | Обмеження |
|---|---|---|
| `code` | text PK | формат `^\d+\.\d+$` (приклад `3.1`); не зашитий у коді перелік |
| `queue_no` | smallint | номер черги, ≥ 1 |
| `sort_order` | smallint | порядок показу |
| `is_active` | boolean | неактивні не пропонуються для нових локацій |

Джерело — довідник парсера; синхронізується міграцією/скриптом. Локація посилається на `code` (`ON UPDATE CASCADE` заборонено: зміна коду — окрема міграція з перенесенням).

**`lead_options`**

| Поле | Тип | Обмеження |
|---|---|---|
| `minutes` | smallint PK | > 0, ≤ 120 |
| `is_enabled` | boolean | у v1 увімкнені 10, 15, 20 |
| `sort_order` | smallint | |

- `locations.lead_minutes` → FK на `lead_options(minutes)`; сервер додатково перевіряє `is_enabled` при створенні/оновленні. Вимкнення опції не ламає наявні локації, але звірка враховує лише enabled-набір для нових значень; якщо значення стало вимкненим, локація лишається чинною до наступної зміни (рішення зафіксовано тут; альтернатива — примусово замінити — не обрана).

### 2.3. `profiles`

| Поле | Тип | Обмеження / примітка |
|---|---|---|
| `user_id` | uuid PK, FK → `auth.users(id)` ON DELETE CASCADE | не дорівнює `id` у `auth.users` за назвою — прив’язка до Auth |
| `role` | `user_role` NOT NULL DEFAULT `'user'` | `'user' \| 'admin'`; зміна лише прямим SQL |
| `status` | `profile_status` NOT NULL DEFAULT `'active'` | `'active' \| 'blocked'` |
| `default_subqueue` | text NULL, FK → `subqueues(code)` ON DELETE SET NULL | стартова підчерга |
| `consent_version` | text NOT NULL | версія згоди |
| `consent_at` | timestamptz NOT NULL | момент згоди |
| `stay_confirmed_at` | timestamptz NULL | «Залишити акаунт» |
| `tomorrow_notify` | boolean NOT NULL DEFAULT false | перемикач «Графік на завтра» |
| `inactivity_warned_at` | timestamptz NULL | коли створено/надіслано попередження про видалення |
| `inactivity_warned_for` | date NULL | якір циклу = `date(last_activity)`, для якого виставлялося попередження; запобігає повтору в межах циклу |
| `created_at`, `updated_at` | timestamptz NOT NULL DEFAULT now() | |

- Тригер `set_updated_at` на `UPDATE`; тригера створення профілю на `auth.users` **немає**.
- `sweep_inactive` створює попередження лише тоді, коли `inactivity_warned_for IS DISTINCT FROM date(last_activity)` і до `last_activity + 12 міс` лишилося ≤ 14 днів; `confirmStay()` оновлює `stay_confirmed_at` (отже, й `last_activity`/якір) і скидає обидва поля. Новий явний вхід змінює `last_sign_in_at` → новий якір; старе попередження не блокує наступний цикл. Деталі — [04](04-notification-engine.md#9-службові-завдання).
- Остання активність: `greatest(coalesce(auth.users.last_sign_in_at, '-infinity'), coalesce(stay_confirmed_at, '-infinity'))`. Окремої колонки `last_activity_at` немає — щоб не розходилася з Auth; функція `svitlosk2.last_activity(user_id)`.
- Індекси: `(status)`, `(role) WHERE role = 'admin'`.
- Автоматичне видалення за неактивністю **не застосовується до `role = 'admin'`**: `sweep_inactive`/`account-cleanup` їх пропускають; облікові записи адмінів змінюються лише вручну ([10 §11](10-operations.md#11-ролі-й-доступ)).
- Заборона «останнього адміна»: тригер `BEFORE UPDATE OR DELETE` на `profiles` — якщо після дії не лишиться жодного `role = 'admin' AND status = 'active'`, кинути виняток. У `admin-block`/`admin-delete` додаткова перевірка в транзакції (щоб не покладатися лише на тригер).

### 2.4. `consent_log`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | bigint GENERATED ALWAYS AS IDENTITY PK | |
| `user_id` | uuid NOT NULL FK → `auth.users(id)` ON DELETE CASCADE | |
| `version` | text NOT NULL | версія тексту |
| `accepted_at` | timestamptz NOT NULL DEFAULT now() | |
| `source` | text NOT NULL DEFAULT `'app'` | `'app'` (міграція зі старого додатка не потрібна) |

- Унікальність `(user_id, version)`? Ні: повторне прийняття тієї самої версії не створює запис (перевірка в RPC), але історія може містити повторний перехід на версію після нової — тоді це інший цикл. Тому унікальності немає; RPC забезпечує ідемпотентність у межах поточного стану. Індекс `(user_id, accepted_at desc)`.
- `consent_log` видаляється разом з акаунтом (каскад) — це дані користувача.

### 2.5. Видалення акаунта

Окрема таблиця `deletion_requests` у v1 **не потрібна**: видалення користувачем відбувається миттєво через Edge Function `delete-account` (Auth Admin API + каскад БД), адміном — через `admin-delete`, автоматично за неактивністю — через `account-cleanup`. Знеособлений факт видалення (лише UUID цілі) пишеться в `audit_log`.

### 2.6. `locations`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | uuid PK DEFAULT gen_random_uuid() | |
| `user_id` | uuid NOT NULL FK → `profiles(user_id)` ON DELETE CASCADE | |
| `name` | text NOT NULL | `char_length(btrim(name)) BETWEEN 1 AND 30`; без `\u0000` і керуючих символів; зберігається в NFC |
| `subqueue` | text NOT NULL FK → `subqueues(code)` | |
| `lead_minutes` | smallint NOT NULL FK → `lead_options(minutes)` | |
| `is_active` | boolean NOT NULL DEFAULT true | |
| `quiet_from` | time NULL | |
| `quiet_to` | time NULL | |
| `client_request_id` | uuid NULL | ідемпотентність створення |
| `created_at`, `updated_at` | timestamptz NOT NULL DEFAULT now() | |

Обмеження:

- `UNIQUE (user_id, subqueue)` — підчерги не повторюються. Ім’я обмеження `locations_user_subqueue_key`; RPC перетворює порушення на `SUBQUEUE_TAKEN`.
- `CHECK ((quiet_from IS NULL) = (quiet_to IS NULL))` і `CHECK (quiet_from IS NULL OR quiet_from <> quiet_to)`.
- Ліміт 2 локації: перевірка в `create_location` під блокуванням рядка профілю (`SELECT … FOR UPDATE`), щоб паралельні створення не обійшли ліміт; додатково можна `CONSTRAINT TRIGGER` на `INSERT` — у v1 достатньо RPC-перевірки + тесту на конкурентність.
- Частковий унікальний індекс `UNIQUE (user_id, client_request_id) WHERE client_request_id IS NOT NULL`.
- Індекс `(user_id)`.

### 2.7. `push_subscriptions`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | uuid PK DEFAULT gen_random_uuid() | |
| `user_id` | uuid NULL FK → `profiles(user_id)` ON DELETE CASCADE | `NULL` = відв’язана/відкликана, не доставляється |
| `endpoint` | text NOT NULL UNIQUE | адреса push-сервісу; чутлива (capability URL) |
| `p256dh` | text NOT NULL | ключ клієнта (base64url) |
| `auth` | text NOT NULL | секрет автентифікації (base64url) |
| `origin` | text NOT NULL | origin PWA, напр. `https://svitlosk.pages.dev` |
| `platform` | text NOT NULL | `android \| ios \| desktop \| other` (визначає клієнт/SDK) |
| `user_agent` | text NULL | обрізається до 512 символів |
| `failed_count` | smallint NOT NULL DEFAULT 0 | послідовних невдач; ≥ 5 — не використовується |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |
| `last_seen_at` | timestamptz NULL | остання реєстрація/успішна доставка |
| `last_success_at` | timestamptz NULL | |
| `detached_at` | timestamptz NULL | коли відв’язано (вихід/вимкнення) |
| `revoked_at` | timestamptz NULL | 404/410; також `user_id = NULL` |
| `revoked_reason` | text NULL | `gone \| detached \| consent \| blocked \| deletion` |

- **Життєвий цикл:** активна = `user_id IS NOT NULL AND revoked_at IS NULL AND failed_count < 5`. `user_id = NULL` ставиться при виході, вимкненні push, блокуванні, запиті на видалення, застарілій згоді. `revoked_at` — при 404/410. Відв’язані записи з `user_id IS NULL` видаляються прибиранням через 3 доби (щоб не тримати чужі ключі).
- Один `endpoint` — один запис; повторна реєстрація тим самим користувачем оновлює `last_seen_at`, `failed_count = 0`, `revoked_at = NULL`, `detached_at = NULL`, ключі й платформу. Інший користувач може переприв’язати endpoint лише через `register_subscription` (явна дія після входу); попередній користувач втрачає доставку.
- Індекси: `UNIQUE(endpoint)`; `(user_id) WHERE user_id IS NOT NULL AND revoked_at IS NULL`; `(detached_at)` для прибирання.
- Ключі `p256dh`/`auth` не повертаються API ні користувачу, ні адміну (адмін бачить лише платформу/дати); не логуються.

### 2.8. `schedule_datasets`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | bigint GENERATED ALWAYS AS IDENTITY PK | |
| `date` | date NOT NULL | київська дата графіка |
| `revision` | integer NOT NULL | ≥ 1 |
| `status` | `dataset_status` NOT NULL | `waiting \| initial \| updated \| canceled \| expired` |
| `content_hash` | text NOT NULL | `sha256:<hex>` від канонічного JSON |
| `normalized` | jsonb NOT NULL | `{ date, status, subqueues: {code: [{from,to}]} }` у канонічному вигляді |
| `source_meta` | jsonb NULL | `generated_at`, `schema_version`, `path`, `run_id`, `block_hash` (без секретів) |
| `is_current` | boolean NOT NULL DEFAULT true | лише один поточний на дату |
| `received_at` | timestamptz NOT NULL DEFAULT now() | коли прийнято |
| `superseded_at` | timestamptz NULL | коли замінено |

- `UNIQUE (date, revision)` — не дає двох ревізій з однаковим номером; конфлікт із іншим хешем відхиляється до вставки (`409`).
- Частковий унікальний індекс `UNIQUE (date) WHERE is_current` — один поточний знімок дати.
- `waiting`/порожній графік не створює поточного знімка; якщо дата раніше мала знімок, він стає `superseded` (`is_current = false`). Для `canceled`/`expired` знімок може зберігатися як поточний із `has_events = false` (обчислюване) — правила в 04.
- Індекси: `(date, is_current)`, `(received_at)` для прибирання.

### 2.9. `outage_blocks`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | bigint GENERATED ALWAYS AS IDENTITY PK | |
| `subqueue` | text NOT NULL | код |
| `starts_at`, `ends_at` | timestamptz NOT NULL | `starts_at < ends_at` |
| `start_date` | date NOT NULL | київська дата початку |
| `merged_across_midnight` | boolean NOT NULL DEFAULT false | |
| `provisional_end` | boolean NOT NULL DEFAULT false | `ends_at` = 24:00 без даних наступної доби |
| `rebuilt_at` | timestamptz NOT NULL DEFAULT now() | |

- **Похідна** таблиця: перебудовується для зачеплених дат після кожної змістовної зміни графіка (або повністю на горизонт дві доби). Не редагується вручну.
- `UNIQUE (subqueue, starts_at)`; індекси `(subqueue, starts_at)`, `(ends_at)`.
- `provisional_end = true` — блок закінчується о 24:00, а даних наступної доби немає; при появі даних D+1, що починаються з `00:00`, блок подовжується, а `provisional_end` знімається.

### 2.10. `ingest_log`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | bigint GENERATED ALWAYS AS IDENTITY PK | |
| `request_id` | text NULL | ідентифікатор запиту Edge |
| `run_id` | text NULL | `run_id` парсера |
| `key` | text NULL | `gpv/today` / `gpv/tomorrow` |
| `date` | date NULL | |
| `revision` | integer NULL | |
| `content_hash` | text NULL | |
| `result` | text NOT NULL | `accepted \| accepted_revision \| duplicate \| ignored_stale \| rejected \| error` |
| `http_status` | smallint NULL | |
| `message` | text NULL | коротко, без тіла й секретів |
| `received_at` | timestamptz NOT NULL DEFAULT now() | |

- Зберігається 35 діб; індекс `(received_at desc)`.

### 2.11. `notification_queue`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | uuid PK DEFAULT gen_random_uuid() | дорівнює `payload.id` |
| `user_id` | uuid NOT NULL | без FK? **ні** — FK → `profiles(user_id)` ON DELETE CASCADE, щоб видалення акаунта чистило чергу |
| `kind` | `notification_kind` NOT NULL | `off_warning \| on_warning \| tomorrow_ready \| tomorrow_changed \| inactivity_warning` |
| `location_id` | uuid NULL FK → `locations(id)` ON DELETE CASCADE | лише для `off_warning`/`on_warning` |
| `event_at` | timestamptz NULL | для `off/on`; для `tomorrow` — NULL |
| `target_date` | date NULL | для `tomorrow_*`; для `inactivity` — NULL |
| `dedupe_key` | text NOT NULL UNIQUE | див. 2.11.1 |
| `content_hash` | text NULL | для `tomorrow_*` — хеш графіка, про який повідомляємо |
| `planned_send_at` | timestamptz NOT NULL | |
| `status` | `notification_status` NOT NULL DEFAULT `'pending'` | `pending \| claimed \| sent \| skipped \| failed` |
| `skip_reason` | `skip_reason` NULL | заповнений лише для `skipped` |
| `attempts` | smallint NOT NULL DEFAULT 0 | кількість циклів спроб (не більше 3 для retryable) |
| `next_attempt_at` | timestamptz NULL | для повторів після 429/5xx |
| `claimed_at` | timestamptz NULL | |
| `claim_token` | uuid NULL | захист від старого власника claim |
| `sent_at` | timestamptz NULL | коли push-сервіс прийняв хоч одне повідомлення |
| `payload` | jsonb NOT NULL | готовий payload (title, body, url, tag, ts) — без PII |
| `created_at`, `updated_at` | timestamptz NOT NULL DEFAULT now() | |

**2.11.1. `dedupe_key`**

| `kind` | Формат | Семантика |
|---|---|---|
| `off_warning` / `on_warning` | `loc:{location_id}:{kind}:{event_at UTC, ISO з Z}` | одна подія локації одного типу |
| `tomorrow_ready` | `tmr_rdy:{user_id}:{target_date}:{content_hash}` | перша поява графіка на дату |
| `tomorrow_changed` | `tmr_chg:{user_id}:{target_date}:{content_hash}` | зміна графіка на дату (`ON CONFLICT DO UPDATE` для не-`sent` записів) |
| `inactivity_warning` | `inact:{user_id}:{cycle_anchor}` | один цикл неактивності (якір — дата останньої активності) |

- **Частковий унікальний індекс** `UNIQUE (user_id, target_date) WHERE kind = 'tomorrow_changed' AND status IN ('pending','claimed')` — не більше одного відкритого `tomorrow_changed` на користувача/дату. Якщо змістовна ревізія повертає хеш, який раніше був лише `skipped` (не `sent`), використовується `ON CONFLICT (dedupe_key) DO UPDATE` для оновлення/повторного відкриття (записи `sent` ніколи не перезаписуються).
- **SCH-18.** `sent` не змінюється: тригер `BEFORE UPDATE` забороняє змінювати `status` з `sent` на будь-який інший і змінювати `payload`, `planned_send_at`, `event_at`, `dedupe_key`, `user_id`. Виняток — службове прибирання (видалення рядка).
- Перевірки: `kind IN ('off_warning','on_warning')` ⇒ `location_id NOT NULL AND event_at NOT NULL AND target_date IS NULL`; `kind IN ('tomorrow_ready','tomorrow_changed')` ⇒ `target_date NOT NULL AND location_id IS NULL AND content_hash IS NOT NULL`; `inactivity_warning` ⇒ `location_id IS NULL AND event_at IS NULL AND target_date IS NULL`.
- `skip_reason`: `late \| quiet \| paused \| ineligible \| schedule_changed \| window_closed \| limit`.
- Індекси: `UNIQUE(dedupe_key)`; `(status, planned_send_at)` для тику; `(user_id)`; `(location_id)`; `(target_date)`; частковий `(next_attempt_at) WHERE status = 'pending'`; частковий `(claimed_at) WHERE status = 'claimed'` для повернення завислих.
- `user_id` FK → `profiles` ON DELETE CASCADE; `location_id` FK → `locations` ON DELETE CASCADE. Видалення локації каскадно прибирає її чергу (але `sent` записи теж зникають — прийнятно, бо це вже доставлені дані; аудит доставки — `delivery_log` з `ON DELETE SET NULL` або каскад? Див. 2.12: `queue_id` REFERENCES `notification_queue(id)` ON DELETE CASCADE — тоді доставки зникають разом; для аналітики за 3 доби достатньо, бо локація видаляється рідко; альтернатива — зберігати знеособлений `delivery_log` без FK. Обираємо каскад для простоти й повного видалення персональних даних).

### 2.12. `delivery_log`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | bigint GENERATED ALWAYS AS IDENTITY PK | |
| `queue_id` | uuid NOT NULL FK → `notification_queue(id)` ON DELETE CASCADE | |
| `subscription_id` | uuid NULL FK → `push_subscriptions(id)` ON DELETE SET NULL | якщо підписку прибрано |
| `attempt_no` | smallint NOT NULL | 1.. |
| `http_status` | smallint NULL | відповідь push-сервісу; NULL — мережева помилка |
| `error_code` | text NULL | `network \| timeout \| gone \| retryable \| too_large \| auth_error \| other` |
| `sent_at` | timestamptz NOT NULL DEFAULT now() | момент спроби |
| `latency_ms` | integer NULL | від `planned_send_at` до прийняття; може бути від’ємним для ранніх? ні, ≥ 0 |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

- Індекси `(queue_id)`, `(sent_at)`, `(subscription_id)`.
- Зберігається 3 доби. Тіло payload і `Authorization` не пишуться.
- Успіх хоча б однієї підписки → `queue.status = 'sent'`; невдачі інших підписок лишаються в `delivery_log` як діагностика (див. [04](04-notification-engine.md#74-відповіді-push-сервісу)).

### 2.13. `tomorrow_follow_state`

| Поле | Тип | Обмеження |
|---|---|---|
| `user_id` | uuid NOT NULL FK → `profiles(user_id)` ON DELETE CASCADE | |
| `target_date` | date NOT NULL | дата графіка, який відстежуємо |
| `baseline_hash` | text NULL | початковий хеш: актуальний на момент увімкнення перемикача у відкритому вікні після появи графіка **або** хеш першого надісланого `tomorrow_ready`; сам не є push |
| `last_notified_hash` | text NULL | останній фактично повідомлений хеш |
| `notified_hashes` | text[] NOT NULL DEFAULT '{}' | множина повідомлених хешів (до 16 останніх) |
| `changes_sent` | smallint NOT NULL DEFAULT 0 | 0..5 |
| `last_revision_at` | timestamptz NULL | час останньої прийнятої змістовної ревізії (для 3-хв debounce) |
| `ready_sent_at` | timestamptz NULL | коли надіслано `tomorrow_ready` |
| `updated_at` | timestamptz NOT NULL DEFAULT now() | |
| | PK `(user_id, target_date)` | |

- Обмеження `changes_sent BETWEEN 0 AND 5`; запис створюється при першому ввімкненні `tomorrowNotify` або при плануванні. «Вже побачений» стан = `baseline_hash` ∪ `notified_hashes`; при надсиланні першого `tomorrow_ready` `baseline_hash` встановлюється в його хеш, якщо був порожній. Деталі — [04 §6](04-notification-engine.md#6-графік-на-завтра), [ADR-0005](decisions/0005-tomorrow-follow-state.md).
- Очищення: `target_date < current_date - 3`; каскад при видаленні профілю.
- Індекс `(target_date)`.

### 2.14. `feedback`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | uuid PK DEFAULT gen_random_uuid() | |
| `user_id` | uuid NOT NULL FK → `profiles(user_id)` ON DELETE CASCADE | |
| `category` | `feedback_category` NOT NULL | `bug \| idea \| other` |
| `text` | text NOT NULL | 1–2000 символів після trim; plain text |
| `status` | `feedback_status` NOT NULL DEFAULT `'new'` | `new \| read \| closed` |
| `created_at`, `updated_at` | timestamptz NOT NULL DEFAULT now() | |
| `status_changed_at` | timestamptz NULL | |

- Індекси `(status, created_at desc)`, `(user_id, created_at desc)`, `(created_at)`.
- Зберігається 12 місяців. Видалення акаунта каскадне.

### 2.15. `rate_limit_events`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | bigint GENERATED ALWAYS AS IDENTITY PK | |
| `user_id` | uuid NOT NULL FK → `profiles(user_id)` ON DELETE CASCADE | |
| `scope` | text NOT NULL | `location_write`, `feedback`, `test_push`, `deletion_request`, `subscription_register`, `consent`, `stay_confirm` |
| `endpoint` | text NULL | для `test_push` — хеш endpoint (не сам endpoint), для інших — NULL |
| `occurred_at` | timestamptz NOT NULL DEFAULT now() | |

- Індекси `(user_id, scope, occurred_at desc)`. Зберігається 25 годин; постанова вікна — `occurred_at > now() - interval`.
- Для `test_push` унікальність `(user_id, scope, endpoint_hash, occurred_at)` не потрібна; перевірка «останній запис» дає cooldown.

### 2.16. `audit_log`

| Поле | Тип | Обмеження |
|---|---|---|
| `id` | bigint GENERATED ALWAYS AS IDENTITY PK | |
| `actor_id` | uuid NULL | без FK, щоб не втрачати історію; для системних дій NULL |
| `actor_role` | text NOT NULL | `admin \| system \| user` |
| `action` | text NOT NULL | напр. `admin.block`, `admin.unblock`, `admin.delete`, `admin.pause`, `admin.resume`, `feedback.status`, `auth.consent_accepted` (за потреби) |
| `target_user_id` | uuid NULL | UUID цілі; після видалення не зникає |
| `meta` | jsonb NOT NULL DEFAULT '{}' | причини, старі/нові статуси; без email, секретів і ключів |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

- Індекси `(created_at desc)`, `(target_user_id)`, `(action)`.
- Зберігається 12 місяців. **Не видаляється каскадом при видаленні акаунта**; `target_user_id`/`actor_id` лишаються UUID (знеособлений технічний ідентифікатор, без пошти/імені).
- Записи створюються лише серверними функціями; прямий INSERT/UPDATE/DELETE для клієнтів заборонено.

### 2.17. `daily_stats`, `page_hits_daily`

- `daily_stats(day date PK, metrics jsonb NOT NULL, created_at timestamptz)` — денні агрегати: кількість активних користувачів, підписок, надісланих/пропущених/невдалих, p50/p95, розмір БД, топ причин пропуску. Без `user_id`. Зберігається безстроково.
- `page_hits_daily(day date PK, hits bigint NOT NULL DEFAULT 0)` — анонімний лічильник відкриттів (без IP, cookie, user_id). Може заповнюватися PWA окремим анонімним викликом; не є обов’язковим для v1.
- Обидві таблиці — лише читання через адмінські RPC; запис — службовими функціями.

## 3. Зв’язки

```text
auth.users 1 ── 0..1 profiles 1 ── 0..2 locations
                       │ 1
                       ├── 0..N push_subscriptions
                       ├── 0..N consent_log
                       ├── 0..N feedback
                       ├── 0..N notification_queue ── 0..N delivery_log
                       ├── 0..N tomorrow_follow_state
                       └── 0..N rate_limit_events

schedule_datasets (date, is_current) ──▶ outage_blocks (похідне) ──▶ notification_queue (через event_at)
subqueues 1 ── 0..N locations ; lead_options 1 ── 0..N locations
```

(Стрілки показують логічну залежність; FK — там, де це явно вказано в таблицях.)

## 4. Функції та права

### 4.1. Класи функцій

| Клас | Приклади | Права виконання |
|---|---|---|
| Публічні RPC | `get_public_config`, `list_subqueues`, `get_lead_options`, `get_access_snapshot` (для `anon` та `authenticated`); `accept_consent`, `get_profile`, `update_profile`, `list_locations`, `create_location`, `update_location`, `delete_location`, `get_push_state`, `register_subscription`, `detach_subscription`, `confirm_stay`, `submit_feedback` | `EXECUTE` для `authenticated` (та 4 читання для `anon`) |
| Адмінські RPC | `admin_get_system_status`, `admin_list_users`, `admin_get_user`, `admin_list_feedback`, `admin_get_feedback`, `admin_update_feedback_status`, `admin_list_recent_events` | `authenticated` (перевірка `is_admin()` всередині) |
| Внутрішні функції | `reconcile_notifications`, `claim_due`, `record_dispatch_result`, `service_recheck_dispatch_item`, `dispatch_tick`, `ingest_schedule`, `replace_outage_blocks`, `sweep_inactive`, `purge_old`, `rollup_stats`, `service_due_account_deletions`, `service_can_delete_account`, `invoke_account_cleanup` | `EXECUTE` лише для власника/`service_role`; `REVOKE` від `public`, `anon`, `authenticated` |
| Тригери | `set_updated_at`, захист `sent`, захист останнього адміна | не викликаються напряму |

- Усі `SECURITY DEFINER`-функції мають `SET search_path = ''` (або фіксований перелік схем) і повністю кваліфіковані імена об’єктів. Власник — роль-мігратор, не `authenticated`.
- `get_public_config` виконується `anon` — повертає лише `schema_version`, `consent_version`, публічні ліміти; жодних даних користувачів.
- `is_admin()` повертає `boolean` для `auth.uid()`; `NULL`/немає сесії → `false`.
- Функції пишуть `audit_log` для адмінських дій; публічні RPC — лише де це потрібно (наприклад, consent фіксується в `consent_log`, не в аудиті).

### 4.2. RLS і права на таблиці

- **REVOKE ALL** на всі таблиці й послідовності схеми `svitlosk2` від `public`, `anon`, `authenticated`; `GRANT` лише власнику схеми й `service_role` (для Edge Functions, де потрібно).
- RLS **увімкнено** на всіх таблицях (`ENABLE ROW LEVEL SECURITY`). Політики для `authenticated` — «власні рядки» (`user_id = auth.uid()`) на `profiles`, `locations`, `push_subscriptions`, `consent_log`, `feedback`, `tomorrow_follow_state`, `notification_queue`, `rate_limit_events`; для `anon` — жодної політики (deny all).
- Оскільки прямі привілеї відкликано, політики — другий рубіж: якщо хтось помилково надасть `SELECT`/`UPDATE`, користувач побачить лише свої рядки. Запис даних — лише через RPC; прямий `UPDATE` у `authenticated` не надається.
- `subqueues`, `lead_options`, `app_settings`, `schedule_datasets`, `outage_blocks`, `ingest_log`, `delivery_log`, `audit_log`, `daily_stats`, `page_hits_daily` — без політик для клієнтів; доступ лише через функції.
- `service_role` використовується тільки в Edge Functions для Admin API (видалення Auth-користувачів) та службових операцій; ключ ніколи не потрапляє в клієнт.

### 4.3. Функції, які мають бути реалізовані (орієнтовний перелік)

| Функція | Призначення |
|---|---|
| `get_public_config()` | `schema_version`, `consent_version`, публічні ліміти, набори `leadOptions` |
| `get_access_snapshot()` | `AccessSnapshot` для `auth.uid()` (стан, версії згоди, попередження про неактивність) |
| `accept_consent(p_version)` | створення/оновлення профілю, запис `consent_log`; серіалізовано advisory lock |
| `get_profile()`, `update_profile(p_patch)` | профіль; валідація `defaultSubqueue`, `tomorrowNotify`; при зміні `tomorrowNotify` — оновлення `tomorrow_follow_state` |
| `list_subqueues()`, `get_lead_options()` | довідники |
| `list_locations()`, `create_location(p_input)`, `update_location(p_id, p_patch)`, `delete_location(p_id)` | CRUD із перевірками ліміту, унікальності, частоти; повертають `Location` |
| `get_push_state(p_endpoint)` | стан підписки для поточного користувача: `subscribed \| lost \| unknown` |
| `register_subscription(p_subscription, p_platform)` | створення/оновлення підписки |
| `detach_subscription(p_endpoint)` | відв’язка поточного користувача |
| `confirm_stay()` | скидання циклу неактивності |
| `submit_feedback(p_category, p_text)` | звернення |
| `ingest_schedule(p_request_id, p_run_id, p_datasets)` | прийом графіка (внутрішня, виклик з Edge) |
| `reconcile_notifications(p_now?, p_reason?)` | звірка черги (внутрішня) |
| `claim_due(p_batch, p_now?)` | вибірка й блокування пакета (внутрішня) |
| `dispatch_tick()` | тик планувальника (внутрішня) |
| `sweep_inactive(p_now?)`, `purge_old(p_now?)`, `rollup_stats(p_now?)`, `health_check(p_now?)` | службові |
| `service_due_account_deletions(p_now?)` | внутрішня: повертає кандидатів на видалення (неактивні 12 міс, крім адмінів; порожні Auth-акаунти старші за 24 год, якщо ухвалено Q-08) для Edge `account-cleanup`; сама не видаляє Auth |
| `is_admin()`, `last_activity(p_user_id)` | допоміжні |
| `admin_get_system_status()`, `admin_list_users(...)`, `admin_get_user(p_user_id)`, `admin_list_feedback(...)`, `admin_update_feedback_status(...)`, `admin_list_recent_events(...)` | адмінські RPC |

> Точні сигнатури фіксуються в SQL-міграціях і синхронізуються з [05](05-api-contract.md#9-відповідність-rpc--sdk).

## 5. Подієві тригери й цілісність

| Тригер/механізм | Що забезпечує |
|---|---|
| `set_updated_at` | оновлення `updated_at` на `profiles`, `locations`, `feedback`, `app_settings`, `tomorrow_follow_state` |
| `guard_sent_queue` | заборона змінювати `notification_queue` у статусі `sent` |
| `guard_last_admin` | не дати понизити/заблокувати/видалити останнього активного адміна через прямий SQL чи каскад |
| `normalize_location_name` | trim/NFC (або в RPC); перевірка довжини — CHECK |
| `after_location_change` | (опційно) виклик `reconcile_notifications` через `pg_notify`/виклик у RPC; у v1 — виклик з RPC після зміни |
| FK `ON DELETE CASCADE` | повне видалення даних користувача; каскад від `auth.users` → `profiles` → дочірні |
| FK `ON DELETE SET NULL` | `delivery_log.subscription_id`, `profiles.default_subqueue` |

- Каскад від `auth.users`: `profiles` → `locations`, `push_subscriptions`, `consent_log`, `notification_queue` → `delivery_log`, `tomorrow_follow_state`, `feedback`, `rate_limit_events`. `audit_log` не зачіпається.
- `locations` → `notification_queue` ON DELETE CASCADE: видалення локації прибирає її записи черги й доставки (вони вже не потрібні; статистика за добу вже згорнута або перерахується).
- Прямий `DELETE` користувача через Admin API видаляє `auth.users`; каскад робить решту. Автоматичне видалення за неактивністю виконує Edge `account-cleanup` (за секретом із `pg_net`): він отримує кандидатів через `service_due_account_deletions`, видаляє Auth-акаунти через Admin API й пише знеособлений запис в `audit_log`; `admin-delete` робить те саме для конкретного користувача за JWT адміна. Обидва шляхи використовують одну процедуру видалення, щоб не розходилися каскади.

## 6. Міграції

- Каталог `supabase/migrations/`; імена `NNNN_назва.sql`, фактичний перелік станом на 30.12.2026:

| № | Зміст |
|---|---|
| `0001_extensions_schema.sql` | схема `svitlosk2`, розширення, enum-типи |
| `0002_config_dictionaries.sql` | `app_settings`, `subqueues`, `lead_options` |
| `0003_profiles_consent.sql` | `profiles`, `consent_log`, `is_admin`, `last_activity`, `guard_last_admin` |
| `0004_locations_push.sql` | `locations`, `push_subscriptions`, обмеження, індекси |
| `0005_schedule_notifications_feedback.sql` | `schedule_datasets`, `outage_blocks`, `ingest_log`, `notification_queue`, `delivery_log`, `tomorrow_follow_state`, `feedback`, `rate_limit_events`, `audit_log`, `daily_stats`, `page_hits_daily` |
| `0006_public_rpc.sql` | публічні й користувацькі RPC |
| `0007_admin_rpc_and_rls.sql` | адмінські RPC, `REVOKE`/`GRANT`, RLS та owner-SELECT політики |
| `0008_seed.sql` | початкові `app_settings`, `subqueues`, `lead_options` |
| `0009_notification_engine.sql` | `ingest_schedule`, `replace_outage_blocks`, `reconcile_notifications`, `claim_due`, `record_dispatch_result`, `dispatch_tick`, `sweep_inactive`, `service_due_account_deletions`, `purge_old`, `rollup_stats`, `invoke_account_cleanup` |
| `0010_cron_jobs.sql` | 6 завдань `pg_cron` (параметри через Vault `svitlosk2_*`) |
| `0011_grant_guest_access_snapshot.sql` | live-fix: `GRANT EXECUTE` на `get_access_snapshot()` для `anon` |
| `0012_fix_accept_consent_order.sql` | live-fix: порядок вставки `profiles` перед `_check_rate_limit` |
| `0013_audit_fixes.sql` | рішення `1A`, advisory lock, валідація підписок, перетин вікна `replace_outage_blocks`, `service_recheck_dispatch_item`, `service_can_delete_account`, пагінація адмінки + `admin_get_feedback`, `reconcile` 60 с |

- **Зворотні скрипти:** каталог `supabase/rollbacks/` ще не створено (за потреби додається перед prod-релізом). Відкат на prod — лише після резервної копії ([10](10-operations.md#7-резервне-копіювання-й-відновлення)).
- Міграції не містять секретів і реальних URL; параметри середовища задаються окремо ([10](10-operations.md#4-секрети-й-конфігурація)).
- Кожна міграція, що змінює публічний контракт, збільшує `app_settings.schema_version` у тій самій міграції.
- Зміна схеми перевіряється на локальному Supabase (`supabase db reset`) і SQL-тестами (pgTAP) до застосування на prod.

## 7. Строки зберігання й очищення (рішення власника 1A)

| Дані | Строк | Як очищується |
|---|---|---|
| `notification_queue` у статусах, відмінних від `pending` | 14 діб від `updated_at` | `purge_old` |
| `delivery_log` | 14 діб | `purge_old` |
| `cron.job_run_details` | 7 діб | `purge_old` (SQL) |
| `schedule_datasets` (superseded, `is_current = false`) | 14 діб від `received_at` | `purge_old` |
| `outage_blocks` | 7 діб від `ends_at` | `purge_old` |
| `ingest_log` | 14 діб | `purge_old` |
| `feedback` (`status = 'closed'`) | 180 діб (6 місяців) | `purge_old` |
| `audit_log` | 365 діб (12 місяців) | `purge_old` |
| `rate_limit_events` | 25 годин | `purge_old` |
| `tomorrow_follow_state` | `target_date + 3 доби` | `purge_old` |
| `push_subscriptions` (відв’язані `user_id IS NULL` або відкликані `revoked_at IS NOT NULL`) | 3 доби | `purge_old` |
| `page_hits_daily`, `daily_stats` | без обмеження | не видаляються |
| Резервні копії | 8 щотижневих + 1 місячна | зовнішній процес ([10](10-operations.md#7-резервне-копіювання-й-відновлення)) |
| Порожні Auth-акаунти (без профілю) | 24 години | `account-cleanup` ([Q-08](open-questions.md#q-08)) |

Порядок очищення враховує FK: спочатку залежні (`delivery_log`), потім `notification_queue`; каскади роблять решту. Для цільового масштабу (≤ 1000 користувачів) `purge_old` виконує прямі індексовані `DELETE` раз на добу.

## 8. Продуктивність і місткість

- Оцінка на **1000** користувачів і 2 локації: `notification_queue` за 3 доби — кілька тисяч рядків; `delivery_log` — десятки тисяч; база орієнтовно **10–40 МБ** із 500 МБ Free; індекси `(status, planned_send_at)` і `(created_at)` тримають тик швидким.
- `reconcile_notifications` обмежується горизонтом двох діб і користувачами з живими підписками/активними локаціями; не сканує всю історію.
- `tomorrow_*` — один рядок на користувача/дату; ліміт 5 змін робить навантаження передбачуваним.
- Важкі метрики для «Стану системи» рахуються за добовими агрегатами (`daily_stats`) або обмеженими вибірками, а не повним скануванням черги на кожне відкриття.
- Розмір БД контролюється: попередження 70 %, критично 90 % від 500 МБ Free ([04](04-notification-engine.md#10-метрики-стану-системи)). Резерв — скорочення строків зберігання, а не платний тариф.
- Плановані параметри для навантажувального тесту: 5000 підписок, 2 локації, пік «завтра» о 18:00–20:00, 100/200/400 записів на пакет ([Q-12](open-questions.md#q-12)).

## 9. Відкриті питання моделі

- [Q-02](open-questions.md#q-02) — **вирішено**: схема `svitlosk2`.
- [Q-04](open-questions.md#q-04) — **вирішено**: 48 настінних слотів `Europe/Kyiv`.
- [Q-06](open-questions.md#q-06) — поля для `inactivity_warning` (якір циклу, чи достатньо `inactivity_warned_at`/`inactivity_warned_for`).
- [Q-08](open-questions.md#q-08) — прибирання порожніх Auth-акаунтів і таблиця-кандидат.
- [Q-10](open-questions.md#q-10) — **вирішено**: реальний формат `Parser-SvitloSk-2`.

---

## Історія змін

- 29.12.2026 — редакція v0.2 (погоджено): схема `svitlosk2`, виправлено `starkon.last_activity`, прибрано `deletion_requests` і `deletion_status`, `'migration'` у `consent_log.source` та дубль `get_public_config()`, уточнено `dedupe_key` для `tomorrow_changed`, оцінку місткості перераховано під 1000 користувачів.
- 27.12.2026 — первинна редакція (v0.1, на погодженні). Створено в межах підготовки документаційного каркаса; код ще не реалізовано.
