PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS organizations (
 id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
 timezone TEXT NOT NULL DEFAULT 'Europe/Moscow', currency TEXT NOT NULL DEFAULT 'RUB',
 phone TEXT, address TEXT, description TEXT, is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN(0,1)),
 created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS admins (
 id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 telegram_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN('owner','manager')),
 created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(organization_id,telegram_id)
);
CREATE TABLE IF NOT EXISTS services (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 name TEXT NOT NULL, description TEXT, duration_minutes INTEGER NOT NULL CHECK(duration_minutes BETWEEN 5 AND 1440),
 price_minor INTEGER NOT NULL DEFAULT 0 CHECK(price_minor>=0), is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN(0,1)),
 sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS specialists (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 name TEXT NOT NULL, bio TEXT, is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN(0,1)),
 sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS specialist_services (
 specialist_id TEXT NOT NULL REFERENCES specialists(id) ON DELETE CASCADE,
 service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, PRIMARY KEY(specialist_id,service_id)
);
CREATE TABLE IF NOT EXISTS working_hours (
 id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 specialist_id TEXT REFERENCES specialists(id) ON DELETE CASCADE, weekday INTEGER NOT NULL CHECK(weekday BETWEEN 0 AND 6),
 start_time TEXT NOT NULL, end_time TEXT NOT NULL, is_day_off INTEGER NOT NULL DEFAULT 0 CHECK(is_day_off IN(0,1)),
 CHECK(start_time<end_time)
);
CREATE TABLE IF NOT EXISTS schedule_exceptions (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 specialist_id TEXT REFERENCES specialists(id) ON DELETE CASCADE, exception_date TEXT NOT NULL,
 start_time TEXT, end_time TEXT, is_day_off INTEGER NOT NULL DEFAULT 0 CHECK(is_day_off IN(0,1)),
 reason TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS schedule_breaks (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 specialist_id TEXT REFERENCES specialists(id) ON DELETE CASCADE, weekday INTEGER CHECK(weekday BETWEEN 0 AND 6),
 break_date TEXT, start_time TEXT NOT NULL, end_time TEXT NOT NULL, CHECK(start_time<end_time),
 CHECK(weekday IS NOT NULL OR break_date IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS customers (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 telegram_id TEXT NOT NULL, username TEXT, first_name TEXT, last_name TEXT, phone TEXT,
 created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
 UNIQUE(organization_id,telegram_id)
);
CREATE TABLE IF NOT EXISTS bookings (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 customer_id TEXT NOT NULL REFERENCES customers(id), service_id TEXT NOT NULL REFERENCES services(id),
 specialist_id TEXT NOT NULL REFERENCES specialists(id), starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN('pending','confirmed','cancelled','completed','no_show')),
 customer_note TEXT, admin_note TEXT, price_minor INTEGER NOT NULL DEFAULT 0 CHECK(price_minor>=0),
 idempotency_key TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
 CHECK(starts_at<ends_at), UNIQUE(organization_id,idempotency_key)
);
CREATE TABLE IF NOT EXISTS notification_jobs (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN('confirmation','cancellation','reminder_24h','reminder_2h')),
 scheduled_at TEXT NOT NULL, sent_at TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','sent','failed','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
 UNIQUE(booking_id,kind)
);
CREATE TABLE IF NOT EXISTS organization_settings (
 organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
 booking_window_days INTEGER NOT NULL DEFAULT 30, min_notice_minutes INTEGER NOT NULL DEFAULT 60,
 slot_step_minutes INTEGER NOT NULL DEFAULT 15, cancellation_enabled INTEGER NOT NULL DEFAULT 1,
 reschedule_enabled INTEGER NOT NULL DEFAULT 1, reminder_24h_enabled INTEGER NOT NULL DEFAULT 1,
 reminder_2h_enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS audit_log (
 id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 actor_telegram_id TEXT, action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, details_json TEXT,
 created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_services_org_active ON services(organization_id,is_active,sort_order);
CREATE INDEX IF NOT EXISTS idx_specialists_org_active ON specialists(organization_id,is_active,sort_order);
CREATE INDEX IF NOT EXISTS idx_hours_org_specialist_day ON working_hours(organization_id,specialist_id,weekday);
CREATE INDEX IF NOT EXISTS idx_exceptions_org_date ON schedule_exceptions(organization_id,exception_date);
CREATE INDEX IF NOT EXISTS idx_customers_org_telegram ON customers(organization_id,telegram_id);
CREATE INDEX IF NOT EXISTS idx_bookings_org_start ON bookings(organization_id,starts_at);
CREATE INDEX IF NOT EXISTS idx_bookings_specialist_time ON bookings(specialist_id,starts_at,ends_at,status);
CREATE INDEX IF NOT EXISTS idx_bookings_customer ON bookings(customer_id,starts_at);
CREATE INDEX IF NOT EXISTS idx_notifications_due ON notification_jobs(status,scheduled_at);
CREATE INDEX IF NOT EXISTS idx_audit_org_created ON audit_log(organization_id,created_at);
