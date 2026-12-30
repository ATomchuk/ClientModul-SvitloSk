# Журнал змін (Changelog)

Формат — за принципами [Keep a Changelog](https://keepachangelog.com/uk/1.1.0/). Дати — за київським часом. Поточна версія пакета в `package.json`: **`0.1.0`**; нумерація нижче відображає етапи репозиторію (документація + реалізація + аудит).

## 0.3.0 — 2026-12-30 (реалізація + виправлення за ревізією)

### Додано

- Клієнтський SDK `@svitlosk/client` `v0.1.0` (`src/`): `init`, `AccessSnapshot`, згода, профіль, локації, push, `sendTestPush`, `deleteAccount`, `confirmStay`, `submitFeedback`.
- SQL-міграції `supabase/migrations/0001`–`0013` (схема `svitlosk2`), включно з `0011_grant_guest_access_snapshot.sql`, `0012_fix_accept_consent_order.sql` і `0013_audit_fixes.sql`.
- 10 Supabase Edge Functions (`ingest-schedule`, `dispatch-due`, `test-push`, `decline-consent`, `delete-account`, `account-cleanup`, `admin-block`, `admin-unblock`, `admin-delete`, `admin-set-paused`) та спільні модулі `_shared/` (включно з власною RFC 8291/8292 Web Push криптографією).
- Локальний `playground/` для ручного тестування SDK та unit/parity-тести (`tests/unit/`).
- Базовий GitHub Actions CI (`.github/workflows/ci.yml`): `typecheck`, `lint`, `format:check`, `test`, `build`, `npm audit --omit=dev`.

### Рішення власника (30.12.2026)

- **1A (строки зберігання):** `delivery_log` / не-`pending` черга / `ingest_log` / superseded-знімки — 14 діб; `outage_blocks` і `cron.job_run_details` — 7 діб; `tomorrow_follow_state` і відв’язані/відкликані push-підписки — 3 доби; `rate_limit_events` — 25 год; закриті `feedback` — 180 діб; `audit_log` — 365 діб.
- **2A (згода):** у v1 діє просте одноразове підтвердження при першому вході; наявні профілі лишаються `active` при зміні тексту (`isConsentUpdate = false`). `T-AUTH-06` переведено у deferred.
- **3A (самовидалення заблокованих):** `delete-account` забороняє самовидалення користувачам зі `status = 'blocked'` (`403 ACCOUNT_BLOCKED`).

### Виправлено (за ревізією коду й документації)

- Монотонна обробка весняного DST-переходу (`kyivWallClockToUtc`), заборона невалідних меж інтервалів у `replace_outage_blocks`.
- 3-добове зшивання `yesterday + today + tomorrow` і видалення `outage_blocks` за перетином вікна (виправлено «привидів» через північ).
- Перевірка помилок `replace_outage_blocks` і `reconcile_notifications` в `ingest-schedule`, `content-length` до читання тіла.
- `dispatch-due`: `deadlineMs` (90 с) і `batchSize` (50) до 2-хв lease, свіжа перевірка `service_recheck_dispatch_item()`, `TTL`/`Urgency`/`Topic` і `Retry-After` за контрактом, перевірка кожної відповіді `record_dispatch_result()`.
- `account-cleanup`: батчі по 50 і повторна перевірка `service_can_delete_account()` безпосередньо перед `deleteUser()`.
- `guard_last_admin()`, `_check_rate_limit()` і `accept_consent()`: транзакційні advisory lock.
- `test-push`: контракт `{ accepted: true }`, SHA-256 хешування `endpoint` у `rate_limit_events`, запис ліміту після успішної відправки.
- `admin-block`: Auth ban виконується до оновлення `profiles` (ідемпотентний повтор після часткового збою), перевірка помилок detach/cancel.
- `admin_list_users` / `admin_list_feedback` / `admin_get_feedback`: виправлена курсорна пагінація з `nextCursor` і tie-breaker, повний текст `feedback` винесено в картку.
- `register_subscription`: валідація довжини `p256dh`/`auth`, `origin` і allow-list хостів push-сервісів (upsert збережено).
- SDK: захист `navigator.serviceWorker.ready` від зависання, дедуплікація паралельного `init()`, ізоляція падіння слухачів, повний `configKey`, валідація URL/`isActive`/`null`, `AbortSignal` у `callRpc`, `transport.dispose()`.
- Єдина копія `schedule.ts` (parity-тест) і синхронізована документація v0.3 (`README`, `CHANGELOG`, `SECURITY`, `CONTRIBUTING`, `SUPPORT`, `docs/01`–`11`, `glossary`, `open-questions`).

## 0.2.0 — 2026-12-29 (документація, погоджена база)

Рішення власника за підсумками рев’ю документації та вивчення живого репозиторію `ATomchuk/Parser-SvitloSk-2`. Код, міграції та проєкт Supabase ще не створювалися.

### Змінено (рішення власника)

- **Схема БД і межі (`Q-01`, `Q-02` закрито):** репозиторій містить SDK + Supabase-частину; назва схеми БД — `svitlosk2`, робоча назва пакета — `@svitlosk/client`.
- **Цільовий масштаб і бюджет (`Q-11` закрито):** до **1000 клієнтів** (суто соціальний, некомерційний проєкт, строго безкоштовний сегмент). Створюється новий окремий Supabase-проєкт поруч зі старим (Free дозволяє 2 проєкти); після запуску старий проєкт видаляється.
- **Миттєве самовидалення акаунта:** замість 7-денного ручного видалення адміном (`deletion_pending`, `deletion_requests`, `requestDeletion`, `cancelDeletion`) користувач видаляє свій акаунт одразу через `deleteAccount()` → Edge Function `delete-account` (JWT). `AccessState` спрощено до 4 станів (`guest`, `needs_consent`, `active`, `blocked`). Автовидалення через 12 міс без активності з попередженням за 14 днів та модуль `feedback` збережено.
- **Проста згода на старті та контакт (`Q-09` частково вирішено):** підтверджено реальну пошту `SvitloSk@proton.me`. На старті v1 достатньо простого підтвердження правил при першому вході (версія згоди й надалі зберігається в БД на майбутнє; примусове блокування наявних користувачів при зміні тексту відкладено). Прибрано `'migration'` із `consent_log.source` (міграція зі старого додатка не потрібна).
- **Адміністрування на старті:** Supabase Dashboard + серверні адмін-RPC/Edge для простого адмін-розділу всередині PWA (без обов’язкового окремого 4-го репозиторію на старті).
- **Реальний контракт `Parser-SvitloSk-2` (`Q-10` закрито):** формат `subqueues` оновлено на реальний `{ intervals, grid_48 }`, `revision` у тілі файлу, розклади `gpv-today` / `gpv-tomorrow` / `daily-rollover` (`00:03`). Основна доставка — `curl POST` у workflow парсера; резервне опитування `manifest.json` — опційно.
- **Плавний перехід доби — варіант 5-Б (`Q-03` закрито):** зберігання за календарною датою `YYYY-MM-DD`, склеювання `D` + `D+1` у безперервну 48-годинну стрічку. Якщо `D` закінчується о `24:00`, а `D+1` ще `waiting`, попередження `on_warning` о `24:00` **не надсилається**.
- **DST (`Q-04` закрито):** `Parser-SvitloSk-2` завжди віддає 48 настінних півгодинних слотів `Europe/Kyiv`; модуль конвертує їх у `timestamptz` за стандартними правилами `Europe/Kyiv` без змін у парсері.
- **ADR-0001…0008** переведено зі статусу «запропоновано» у **«прийнято»** (29.12.2026).

### Виправлено (дефекти контрактів v0.1)

- `docs/05-api-contract.md`: додано `sdk.info` (`InitInfo`), `clientRequestId?` у `LocationInput`, `inactivityWarningActive` і `inactivityDeletionAt` у `AccessSnapshot`, приклади реального payload `Parser-SvitloSk-2`.
- `docs/06-data-model.md`: виправлено стару назву `starkon.last_activity` на `svitlosk2.last_activity`, прибрано дубль `get_public_config()`, уточнено `dedupe_key` для `tomorrow_changed` (`tmr_chg:...` і `ON CONFLICT` для не-`sent` записів).
- `docs/04-notification-engine.md`: виправлено посилання `NOT-03` на `LOC-09…LOC-11` (§5 цього документа).
- `docs/glossary.md`: виправлено помилкове формулювання «платне відключення / планові-аварійні графіки ГПВ».

## 0.1.0 — 2026-12-28 (документація, на погодженні)

Первинна редакція документації й оформлення репозиторію **SvitloSk Client Module**. Код, міграції, CI та публікація npm-пакета ще не створювалися.

### Додано

- Кореневий [README.md](README.md): межі репозиторію, порядок читання, цільова структура, статус робіт, принципи первинної редакції.
- Документацію первинного рівня в `docs/`:
  - [01 — Продукт і межі](docs/01-product-and-scope.md), [02 — Архітектура](docs/02-architecture.md), [03 — Доменна модель](docs/03-domain-model.md);
  - [04 — Рушій сповіщень](docs/04-notification-engine.md), [05 — API-контракт](docs/05-api-contract.md), [06 — Модель даних](docs/06-data-model.md);
  - [07 — Безпека й приватність](docs/07-security-and-privacy.md), [08 — Інтеграція з PWA](docs/08-pwa-integration.md);
  - [09 — Якість і випуск](docs/09-quality-and-release.md), [10 — Експлуатація](docs/10-operations.md), [11 — План поставки й ризики](docs/11-delivery-and-risks.md);
  - [Глосарій](docs/glossary.md), [відкриті питання Q-01…Q-16](docs/open-questions.md).
- [Журнал рішень](docs/decisions/README.md) і 8 ADR (`0001`–`0008`) зі статусом «запропоновано»; зафіксовано свідомі відхилення й уточнення щодо вихідних матеріалів.
- Оформлення публічного GitHub-репозиторію: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [SUPPORT.md](SUPPORT.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), шаблони Issue/Pull Request, `.github/CODEOWNERS`, `.editorconfig`, `.gitattributes`.
- Ліцензію [MIT](LICENSE) (рішення власника 28.12.2026; Q-14 закрито).
- Базова гігієна: `.gitignore` (тимчасові матеріали `/tmp/`, залежності, збірка, `.env`, локальний стан Supabase, IDE).

### Важливі рішення первинної редакції (усі — пропозиції до погодження)

- Власний канонічний знімок графіка й `content_hash` замість довіри до `sha256`/`block_hash` маніфесту.
- Звірка бажаної черги з актуальними входами; горизонт — поточна й наступна календарні доби за Києвом.
- Тихі години: `null` або `{ from, to }`, напіввідкритий інтервал; без окремого `always_on`.
- Стан «Графік на завтра» на `(user_id, target_date)` із базовим і повідомленими хешами, лімітом 5 змін.
- Семантика доставки: одне логічне сповіщення, кілька спроб; at-most-once рішення; best-effort Web Push без обіцянки exactly-once.
- Service worker без JWT; реєстрація/перепідписка — через сторінку/SDK.
- Один екземпляр SDK; серверна публічна конфігурація; розширений `AccessSnapshot`; `Result<T>`; окремий стан push `disabled`.
- Edge `account-cleanup` для автовидалення після 12 міс (крім адмінів) і прибирання порожніх Auth-акаунтів (за Q-08).

### Свідомо не входить у цю версію

- Код `src/`, SQL-міграції, RPC, Edge Functions, service worker PWA.
- UI PWA й адмінки, парсер — окремі репозиторії (ADR-0001; Q-01 очікує підтвердження).
- Публікація npm-пакета (після створення коду й рішення про назву — Q-02), остаточна версія згоди/юридичні тексти (Q-09), test/prod-середовище (Q-11), бібліотека Web Push (Q-12).

### Що потрібно для наступного етапу

- Рішення власника/команди за [Q-01](docs/open-questions.md#q-01), [Q-02](docs/open-questions.md#q-02), [Q-07](docs/open-questions.md#q-07), [Q-09](docs/open-questions.md#q-09), [Q-10](docs/open-questions.md#q-10), [Q-12](docs/open-questions.md#q-12).
- Погодження ADR-0001…0008 (або заміна рішеннями); рішення на воротях G0.
- Після G0 — етап 1: спайк Web Push, контракт парсера, каркас репозиторію (див. [11](docs/11-delivery-and-risks.md)).
