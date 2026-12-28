# Журнал змін (Changelog)

Формат — за принципами [Keep a Changelog](https://keepachangelog.com/uk/1.1.0/). Проєкт поки що в стадії первинної документації; версії SDK і схеми БД з’являться разом із кодом. Дати — за київським часом.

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
- Оформлення GitHub-репозиторію: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [SUPPORT.md](SUPPORT.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), шаблони Issue/Pull Request, `.github/CODEOWNERS`, `.editorconfig`, `.gitattributes`.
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
- Ліцензія й публікація npm-пакета (Q-14), назва пакета/схеми (Q-02), остаточна версія згоди/юридичні тексти (Q-09), test/prod-середовище (Q-11), бібліотека Web Push (Q-12).

### Що потрібно для наступного етапу

- Рішення власника/команди за [Q-01](docs/open-questions.md#q-01), [Q-02](docs/open-questions.md#q-02), [Q-07](docs/open-questions.md#q-07), [Q-09](docs/open-questions.md#q-09), [Q-10](docs/open-questions.md#q-10), [Q-12](docs/open-questions.md#q-12), [Q-14](docs/open-questions.md#q-14).
- Погодження ADR-0001…0008 (або заміна рішеннями); рішення на воротях G0.
- Після G0 — етап 1: спайк Web Push, контракт парсера, каркас репозиторію (див. [11](docs/11-delivery-and-risks.md)).
