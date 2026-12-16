# KYRO BOOKING

Мультитенантная система онлайн-записи для бизнеса: Telegram-бот, Telegram Mini App, API на Cloudflare Workers и Cloudflare D1.

## Уже заложено

- Изоляция организаций через `organization_id`.
- Услуги, специалисты и связь специалиста с услугами.
- Рабочие часы, исключения, выходные и перерывы.
- Клиенты и записи с проверкой пересечения интервалов.
- Идемпотентность записи и очередь уведомлений.
- API каталога, свободных слотов, создания/отмены записи и списка записей клиента.
- Telegram webhook с кнопкой открытия Mini App.
- Защищённый токеном административный endpoint для списка записей.
- Демо-организация `demo` с примерами услуг и специалистов.

## Стек

- Cloudflare Workers
- Cloudflare D1
- Telegram Bot API / Telegram Web Apps
- JavaScript ES Modules

## Настройка

1. Установить Node.js 20+.
2. Выполнить `npm install`.
3. Создать секреты:
   ```bash
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put ADMIN_API_TOKEN
   ```
4. Проверить `wrangler.toml`: D1 database ID и имя Worker.
5. Запустить локально: `npm run dev`.
6. Развернуть: `npm run deploy`.

## Telegram

После деплоя установить webhook:
```bash
curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=https://YOUR-WORKER.workers.dev/telegram/webhook"
```

У BotFather нужно создать бота и включить Mini App. Переменная `PUBLIC_APP_URL` должна указывать на опубликованный HTTPS адрес фронтенда. Сейчас она указывает на демонстрационный placeholder и должна быть заменена перед запуском.

## API

- `GET /health`
- `GET /api/:organization/services`
- `GET /api/:organization/specialists`
- `GET /api/:organization/slots?service_id=...&specialist_id=...&date=YYYY-MM-DD`
- `POST /api/:organization/bookings` (требует валидный Telegram Web App initData)
- `GET /api/:organization/my-bookings` (требует валидный Telegram Web App initData)
- `POST /api/:organization/bookings/:id/cancel` (требует валидный Telegram Web App initData)
- `GET /api/:organization/admin/bookings` (Bearer ADMIN_API_TOKEN)

## Важно перед production

- Указать реальные домены Mini App и webhook.
- Добавить проверку Telegram initData и тесты безопасности для всех публичных сценариев.
- Привязать реальные Telegram ID администраторов к организациям.
- Проверить часовые пояса и расчёт времени для каждой организации (текущая первая версия слотов использует московское смещение при фильтрации минимального времени).
- Настроить расписание Cron Triggers для напоминаний и заполнение reminder jobs при создании записи.
- Добавить полноценный интерфейс управления услугами, сотрудниками, графиком и клиентами.
- Уточнить применимые требования к хранению персональных данных и географии инфраструктуры для целевого рынка.

Это рабочая основа проекта, не заявление о готовом production-релизе.
