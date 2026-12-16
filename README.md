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
4. Проверить `wrangler.toml`: D1 database ID и имя Worker. Схема базы находится в `migrations/0001_initial.sql`, демо-данные — в `migrations/0002_demo_seed.sql`.
5. Запустить локально: `npm run dev`.
6. Развернуть: `npm run deploy`.

## Telegram

Добавь `BOT_TOKEN` и собственный `WEBHOOK_SECRET` как Worker Secrets. Для `setWebhook` используй то же значение `WEBHOOK_SECRET`, что сохранено в Cloudflare.

После настройки установить webhook:
```bash
curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=https://kyro-booking.diniabariev.workers.dev/telegram/webhook" \\
  -d "secret_token=$WEBHOOK_SECRET"
```

У BotFather нужно создать бота и включить Mini App. В текущем деплое интерфейс доступен по адресу `https://kyro-booking.diniabariev.workers.dev/demo`. Для webhook используй `WEBHOOK_SECRET` как `secret_token` при вызове `setWebhook` и сохрани тот же секрет в Cloudflare. Worker уже имеет Cron Trigger раз в 5 минут.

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
- Проверить часовые пояса и расчёт времени для каждой организации на переходах летнего/зимнего времени.
- Проверить отправку уведомлений на реальном Telegram-боте и настроить мониторинг ошибок доставки.
- Расширить административную панель: редактирование услуг, сотрудников, графика, клиентов, статусов и статистики.
- Уточнить применимые требования к хранению персональных данных и географии инфраструктуры для целевого рынка.

Это рабочая основа проекта, не заявление о готовом production-релизе.


## Административная панель

Демо-панель: `https://kyro-booking.diniabariev.workers.dev/demo/admin`.
Доступ защищён секретом Worker `ADMIN_API_TOKEN`. Панель показывает записи и сводные показатели, позволяет менять статусы, добавлять услуги и специалистов. Секрет не хранится в репозитории.
