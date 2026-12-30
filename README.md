# SvitloSk — модуль клієнтів

![Documentation](https://img.shields.io/badge/docs-v0.3-blue)
![Status](https://img.shields.io/badge/status-active%20development-brightgreen)
![SDK](https://img.shields.io/badge/sdk-v0.1.0-blue)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

> **Статус:** реалізовано каркас і основний код модуля (SDK `v0.1.0`, SQL-міграції `0001`–`0013`, 10 Edge Functions, 46 unit-тестів, playground, базовий CI) · 30.12.2026.  
> **Стан запуску:** prod-проєкт Supabase, Google OAuth, `pg_cron`/Vault і публікація npm ще налаштовуються / перед пілотом.

**GitHub:** [ATomchuk/ClientModul-SvitloSk](https://github.com/ATomchuk/ClientModul-SvitloSk)

Модуль клієнтів SvitloSk додає до PWA **необов’язковий обліковий запис**: вхід через Google, до двох локацій (підчерга + параметри сповіщень), персональні Web Push-попередження про відключення та включення світла за графіком погодинних відключень (ГПВ), повідомлення про графік на завтра, миттєве самовидалення акаунта, автовидалення після 12 місяців без активності та зворотний зв’язок.

Публічна частина застосунку — головна, підчерги, архів, пошук — працює **без реєстрації, без цього модуля й без Supabase**.

## Межі цього репозиторію

| Входить у модуль | Не входить |
|---|---|
| Клієнтська TypeScript-бібліотека (SDK) без власного UI | Екрани та візуальний дизайн PWA |
| Supabase (`svitlosk2`): Postgres, RLS, RPC, Auth-конфігурація, Edge Functions, `pg_cron` | Код PWA |
| Серверні можливості для адміністрування (RPC та Edge Functions) | Окремий UI адмінки (на старті — Supabase Dashboard і простий адмін-розділ у PWA; окремий приватний репозиторій — опційно пізніше) |
| Контракт service worker і шаблони push-текстів | Парсер графіків і публікація JSON (`Parser-SvitloSk-2`) |
| Документація, тести, міграції, інженерні скрипти | Резервне копіювання як сервіс (налаштування й процедури — у [10-operations.md](docs/10-operations.md)) |

Повний перелік меж, припущень і відкритих питань — у [01-product-and-scope.md](docs/01-product-and-scope.md) та [open-questions.md](docs/open-questions.md). Межі репозиторію зафіксовано й **прийнято** в [ADR-0001](docs/decisions/0001-repository-scope.md).

## З чого почати

| Роль | Порядок читання |
|---|---|
| Власник продукту / рев’юер | [Продукт і межі](docs/01-product-and-scope.md) → [Архітектура](docs/02-architecture.md) → [Відкриті питання](docs/open-questions.md) → [План поставки](docs/11-delivery-and-risks.md) |
| Розробник | [Архітектура](docs/02-architecture.md) → [Доменна модель](docs/03-domain-model.md) → [Рушій сповіщень](docs/04-notification-engine.md) → [API-контракт](docs/05-api-contract.md) → [Модель даних](docs/06-data-model.md) |
| QA | [Доменна модель](docs/03-domain-model.md) → [Рушій сповіщень](docs/04-notification-engine.md) → [Якість і випуск](docs/09-quality-and-release.md) |
| Інтегратор PWA | [API-контракт](docs/05-api-contract.md) → [Інтеграція з PWA](docs/08-pwa-integration.md) |
| Експлуатація / безпека | [Безпека й приватність](docs/07-security-and-privacy.md) → [Експлуатація](docs/10-operations.md) |

Повна карта документації, статуси та правила змін — у [docs/README.md](docs/README.md).

## Співпраця й безпека

| Що потрібно | Документ |
|---|---|
| запропонувати зміну, поставити питання, зробити PR | [CONTRIBUTING.md](CONTRIBUTING.md), [SUPPORT.md](SUPPORT.md) |
| повідомити про вразливість або витік (приватно) | [SECURITY.md](SECURITY.md) — **не** публічний Issue |
| правила спілкування | [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |
| що змінилося у версії | [CHANGELOG.md](CHANGELOG.md) |

Питання безпеки не обговорюються в публічних Issues; контакт для приватного звіту — GitHub Security Advisories (див. [SECURITY.md](SECURITY.md)). Загальний контакт для питань приватності/юридичних питань наведено в кінці цього файлу й потребує підтвердження ([Q-09](docs/open-questions.md#q-09)).

## Первинний набір документів

| № | Документ | Основне питання |
|---|---|---|
| — | [docs/README.md](docs/README.md) | Як читати документацію, що є джерелом істини, як її змінювати |
| 01 | [Продукт і межі](docs/01-product-and-scope.md) | Для кого продукт, що входить у v1, які результати та обмеження |
| 02 | [Архітектура](docs/02-architecture.md) | Які компоненти, межі довіри, потоки даних і цільова структура репозиторію |
| 03 | [Доменна модель](docs/03-domain-model.md) | Сутності, стани, інваріанти: акаунт, локації, підписки, графік, життєвий цикл |
| 04 | [Рушій сповіщень](docs/04-notification-engine.md) | Коли і як виникають, плануються, скасовуються й доставляються сповіщення |
| 05 | [API-контракт](docs/05-api-contract.md) | Публічні типи, методи SDK, коди помилок, серверні RPC/Edge, push-payload |
| 06 | [Модель даних](docs/06-data-model.md) | Логічні таблиці, ключі, зв’язки, індекси, строки зберігання |
| 07 | [Безпека й приватність](docs/07-security-and-privacy.md) | Модель загроз, доступи, секрети, персональні дані, згода |
| 08 | [Інтеграція з PWA](docs/08-pwa-integration.md) | Відповідальність PWA, екрани, стани push, service worker, доступність |
| 09 | [Якість і випуск](docs/09-quality-and-release.md) | Що і як тестуємо, критичні сценарії, критерії випуску |
| 10 | [Експлуатація](docs/10-operations.md) | Середовища, конфігурація, розгортання, спостережуваність, відновлення |
| 11 | [План поставки й ризики](docs/11-delivery-and-risks.md) | Етапи, залежності, ризики, означення готовності |
| — | [Глосарій](docs/glossary.md) | Єдине тлумачення термінів |
| — | [Відкриті питання](docs/open-questions.md) | Що потребує рішення власника або зовнішньої перевірки |
| — | [Журнал рішень (ADR)](docs/decisions/README.md) | Чому ключові рішення саме такі |

## Принципи первинної редакції

1. **Гість не залежить від модуля.** Публічні сторінки не імпортують SDK і не звертаються до Supabase; модуль завантажується відкладено — лише для входу або кабінету.
2. **Правила — на сервері, UI — у PWA.** SDK повертає стани, дані й машинні коди помилок; тексти, екрани та візуальний дизайн належать PWA.
3. **Одне логічне сповіщення — не один пристрій.** Подія для користувача створюється один раз, а доставляється на всі його живі підписки. Повторна доставка не створює нового логічного сповіщення.
4. **Спочатку звірка, потім відправка.** Стан бажаних сповіщень обчислюється з актуальних даних і звіряється з чергою; планування охоплює поточну й наступну календарні доби, а не ковзні 24 години.
5. **Час — це домен, а не деталь реалізації.** Усі часові правила рахуються в `Europe/Kyiv`; зберігаються `timestamptz`; допуск запізнення, тихі години, межа доби й переходи на літній/зимовий час мають явні правила й тести.
6. **Мінімум персональних даних.** Немає телефону, геолокації, платежів і рекламних ідентифікаторів. Push не містить пошти чи `user_id`; журнали не містять секретів.
7. **Безкоштовний план — проєктне обмеження.** Архітектура, пакетна відправка, частота завдань і спостережуваність проєктуються під ліміти Supabase Free, а не як «потім оптимізуємо».
8. **Рішення, що змінюють попередні матеріали, мають ADR.** Первинна редакція не переписує історію мовчки: спірні місця й свідомі відхилення зафіксовано в [журналі рішень](docs/decisions/README.md).

## Швидкий старт (розробка)

Потрібен Node.js `>= 24`.

```bash
npm install
npm run typecheck
npm run lint
npm run format:check
npm test
npm run build
```

Локальний playground для перевірки SDK (потрібен попередній `npm run build`):

```bash
npm run playground
```

## Фактична структура репозиторію

```text
.
├── README.md
├── CONTRIBUTING.md                # правила внеску, гілки, PR, перевірки
├── SECURITY.md                    # приватне повідомлення про вразливості
├── SUPPORT.md                     # де шукати відповідь і куди писати
├── CODE_OF_CONDUCT.md             # правила спілкування
├── CHANGELOG.md                   # історія версій/редакцій
├── LICENSE                        # MIT
├── .env.example                   # шаблон публічних і серверних змінних (без секретів)
├── .editorconfig
├── .gitattributes
├── .gitignore
├── .prettierrc.json
├── eslint.config.mjs
├── package.json
├── tsconfig.json
├── tsdown.config.ts
├── vitest.config.ts
├── .github/
│   ├── CODEOWNERS
│   ├── PULL_REQUEST_TEMPLATE.md
│   ├── ISSUE_TEMPLATE/
│   │   ├── config.yml
│   │   ├── bug_report.yml
│   │   ├── feature_request.yml
│   │   └── docs_decision.yml
│   └── workflows/
│       ├── ci.yml                 # typecheck, lint, format:check, test, build, npm audit
│       └── keepalive.yml          # щоденний пінг get_public_config проти автопаузи Free
├── docs/                          # документація (01–11, glossary, open-questions, decisions/)
├── playground/                    # локальний інтерактивний стенд для SDK
│   ├── index.html
│   └── sw.js
├── scripts/
│   ├── generate-secrets.mjs
│   ├── generate-vapid.mjs
│   └── playground-server.mjs
├── src/                           # клієнтська бібліотека TypeScript (@svitlosk/client)
│   ├── index.ts                   # єдина публічна точка входу
│   ├── client.ts                  # init(), життєвий цикл і методи SDK
│   ├── public/                    # типи контракту (types.ts) і нормалізація помилок (errors.ts)
│   ├── push/                      # browser.ts, webpush-crypto.ts (RFC 8291/8292)
│   ├── schedule/                  # normalize.ts (канонічна нормалізація й DST, parity з Edge)
│   ├── transport/                 # supabase.ts (RPC/Edge клієнт із таймаутом/abort)
│   └── validation/                # index.ts (назви, тихі години, локації, feedback, redirect)
├── supabase/
│   ├── config.toml
│   ├── migrations/                # 0001..0013 SQL-міграції (схема svitlosk2)
│   └── functions/
│       ├── _shared/               # auth, cors, schedule, secrets, webpush, webpush-crypto
│       ├── ingest-schedule/
│       ├── dispatch-due/
│       ├── decline-consent/
│       ├── delete-account/         # миттєве самовидалення користувачем (JWT, не blocked)
│       ├── test-push/
│       ├── account-cleanup/        # автовидалення 12 міс / порожні Auth-акаунти (секрет)
│       ├── admin-block/
│       ├── admin-unblock/
│       ├── admin-delete/
│       └── admin-set-paused/       # пауза відправки з причиною
└── tests/
    └── unit/                      # push, schedule, sdk, validation, webpush
```

> Поки що в репозиторії реалізовано рівень T1 (unit + parity-тести) і базовий CI. Тести БД (pgTAP), контрактні/інтеграційні й E2E-набори (T2–T7), `supabase/rollbacks/` і автоматичний backup workflow — у плані до/після пілоту ([docs/09](docs/09-quality-and-release.md), [docs/10](docs/10-operations.md)).

Принципи структурування:

- `src/index.ts` — єдина публічна поверхня SDK; внутрішні модулі не імпортують UI-фреймворки й не звертаються до БД напряму.
- Service worker належить PWA-репозиторію; модуль визначає лише контракт payload і вимоги до нього ([ADR-0007](docs/decisions/0007-service-worker-auth.md)). SW не імпортує SDK/`@supabase/supabase-js` і не має JWT.
- `supabase/functions/_shared/` містить спільні перевірки; бізнес-правила не дублюються в різних Edge Functions.
- Тести лежать за рівнями, фікстури — окремо, щоб їх можна було використати в кількох наборах.
- Адмінка, PWA й парсер не мають каталогів у цьому репозиторії.

Детальне обґрунтування структури та залежностей — у [02-architecture.md](docs/02-architecture.md).

## Що є в роботі зараз

- [x] Вивчено наявні матеріали й виявлено прогалини та суперечності.
- [x] Запропоновано структуру репозиторію й первинний набір документів.
- [x] Створено первинну редакцію документації в `docs/`.
- [x] Оформлено публічний GitHub-репозиторій: опис, теми, шаблони співпраці, CODEOWNERS, ліцензія MIT.
- [x] Погоджено ключові рішення власником (29–30.12.2026): ADR-0001…0008 прийнято, Q-01/Q-02/Q-03/Q-04/Q-08/Q-10/Q-11/Q-14 вирішено, контакт `SvitloSk@proton.me` підтверджено, рішення `1A`/`2A`/`3A` зафіксовано.
- [x] Створено кодовий каркас SDK (`@svitlosk/client` `v0.1.0`), SQL-міграції `0001`–`0013`, 10 Edge Functions, unit-тести, playground і базовий CI (`.github/workflows/ci.yml`).
- [ ] Застосувати міграцію `0013_audit_fixes.sql`, перевірити Vault-секрети, Google OAuth і `pg_cron` у проєкті Supabase (`svitlosk2`).
- [ ] Завершити пілотну перевірку та (за потреби) опублікувати npm-пакет.

## Ліцензія та назва пакета

**Ліцензія — MIT** (рішення власника 28.12.2026; [LICENSE](LICENSE); [Q-14](docs/open-questions.md#q-14) закрито). Публічний GitHub-репозиторій: [ATomchuk/ClientModul-SvitloSk](https://github.com/ATomchuk/ClientModul-SvitloSk).

**Назва схеми БД — `svitlosk2`**, робоча публічна назва npm-пакета — **`@svitlosk/client`** (рішення власника 29.12.2026; [Q-02](docs/open-questions.md#q-02) закрито). Публікація npm-пакета відбудеться окремо після перевірки на пілоті.

## Контакт

- **Безпека/вразливості:** приватно через [SECURITY.md](SECURITY.md) (GitHub Security Advisories); не відкривайте публічний Issue.
- **Приватність і юридичні питання:** підтверджений контакт власника — **SvitloSk@proton.me** (29.12.2026). Остаточні юридичні тексти згоди та політики приватності перед публічним запуском — [Q-09](docs/open-questions.md#q-09).
- **Питання щодо проєкту:** Issue за шаблоном або [SUPPORT.md](SUPPORT.md); власник репозиторію — [`@ATomchuk`](https://github.com/ATomchuk).
