const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const bad = (message, status = 400) => json({ ok: false, error: message }, status);
const id = () => crypto.randomUUID();

function cors(response, request) {
  const origin = request.headers.get("Origin") || "*";
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("vary", "Origin");
  headers.set("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  headers.set("access-control-allow-headers", "content-type,authorization,x-telegram-init-data");
  return new Response(response.body, { status: response.status, headers });
}
function dateWeekday(date) {
  return new Date(date + "T12:00:00Z").getUTCDay();
}
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0,10) === value;
}
function minutes(value) {
  const [h, m] = String(value).split(":").map(Number);
  return h * 60 + m;
}
function hhmm(value) {
  return String(Math.floor(value / 60)).padStart(2, "0") + ":" + String(value % 60).padStart(2, "0");
}
function localDateTimeToUtc(date, time, timeZone) {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23" });
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map(p => [p.type, p.value]));
    const represented = Date.UTC(Number(parts.year), Number(parts.month)-1, Number(parts.day), Number(parts.hour), Number(parts.minute));
    const desired = Date.UTC(year, month-1, day, hour, minute);
    const delta = desired - represented;
    if (!delta) break;
    guess += delta;
  }
  return new Date(guess);
}
function instantToLocalTime(instant, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23" }).formatToParts(instant).map(x => [x.type,x.value]));
  return { date: p.year+"-"+p.month+"-"+p.day, time: p.hour+":"+p.minute };
}
async function orgBySlug(db, slug) {
  return db.prepare("SELECT * FROM organizations WHERE slug = ? AND is_active = 1").bind(slug).first();
}
async function telegramUser(request, env) {
  const raw = request.headers.get("x-telegram-init-data");
  if (!raw || !env.BOT_TOKEN) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
  const webAppKey = await crypto.subtle.importKey("raw", new TextEncoder().encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", webAppKey, new TextEncoder().encode(env.BOT_TOKEN));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(check));
  const expected = [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (expected.length !== hash.length) return null;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ hash.charCodeAt(i);
  if (mismatch !== 0) return null;
  const authDate = Number(params.get("auth_date") || 0);
  const nowSeconds = Date.now() / 1000;
  if (!authDate || authDate > nowSeconds + 300 || nowSeconds - authDate > 86400) return null;
  try { return JSON.parse(params.get("user") || "null"); } catch { return null; }
}
async function slotsFor(db, org, serviceId, specialistId, date) {
  const service = await db.prepare("SELECT * FROM services WHERE id=? AND organization_id=? AND is_active=1").bind(serviceId, org.id).first();
  if (!service) return [];
  const specialist = await db.prepare("SELECT s.id FROM specialists s JOIN specialist_services ss ON ss.specialist_id=s.id WHERE s.id=? AND s.organization_id=? AND s.is_active=1 AND ss.service_id=?").bind(specialistId, org.id, serviceId).first();
  if (!specialist) return [];
  const weekday = dateWeekday(date);
  const exception = await db.prepare("SELECT * FROM schedule_exceptions WHERE organization_id=? AND exception_date=? AND (specialist_id=? OR specialist_id IS NULL) ORDER BY specialist_id IS NULL LIMIT 1").bind(org.id, date, specialistId).first();
  if (exception?.is_day_off) return [];
  let hours;
  if (exception && exception.start_time && exception.end_time) hours = { start_time: exception.start_time, end_time: exception.end_time };
  else hours = await db.prepare("SELECT start_time,end_time,is_day_off FROM working_hours WHERE organization_id=? AND specialist_id=? AND weekday=?").bind(org.id, specialistId, weekday).first();
  if (!hours || hours.is_day_off) return [];
  const settings = await db.prepare("SELECT slot_step_minutes,min_notice_minutes,booking_window_days FROM organization_settings WHERE organization_id=?").bind(org.id).first();
  const todayLocal = instantToLocalTime(new Date(), org.timezone || "Europe/Moscow").date;
  const lastDate = new Date(localDateTimeToUtc(todayLocal, "12:00", org.timezone || "Europe/Moscow").getTime() + (settings?.booking_window_days || 30) * 86400000);
  const maxLocal = instantToLocalTime(lastDate, org.timezone || "Europe/Moscow").date;
  if (date < todayLocal || date > maxLocal) return [];
  const step = Math.max(5, Math.min(60, settings?.slot_step_minutes || 15));
  const duration = service.duration_minutes;
  const breaks = await db.prepare("SELECT start_time,end_time FROM schedule_breaks WHERE organization_id=? AND (specialist_id=? OR specialist_id IS NULL) AND (weekday=? OR break_date=?)").bind(org.id, specialistId, weekday, date).all();
  const bookings = await db.prepare("SELECT starts_at,ends_at FROM bookings WHERE organization_id=? AND specialist_id=? AND substr(starts_at,1,10)=? AND status IN ('pending','confirmed')").bind(org.id, specialistId, date).all();
  const now = new Date();
  const minTime = now.getTime() + (settings?.min_notice_minutes || 60) * 60000;
  const result = [];
  for (let start = minutes(hours.start_time); start + duration <= minutes(hours.end_time); start += step) {
    const end = start + duration;
    const startIso = date + "T" + hhmm(start) + ":00";
    const endIso = date + "T" + hhmm(end) + ":00";
    const startMs = localDateTimeToUtc(date, hhmm(start), org.timezone || "Europe/Moscow").getTime();
    if (startMs < minTime) continue;
    const overlapsBooking = (bookings.results || []).some(b => startIso < b.ends_at.slice(0,16) && endIso > b.starts_at.slice(0,16));
    const overlapsBreak = (breaks.results || []).some(b => start < minutes(b.end_time) && end > minutes(b.start_time));
    if (!overlapsBooking && !overlapsBreak) result.push({ start: hhmm(start), end: hhmm(end) });
  }
  return result;
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function portfolioHtml() {
return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#101214"><title>KYRO BOOKING — демо онлайн-записи</title>
<style>
:root{color-scheme:dark;--bg:#101214;--panel:#191d20;--line:#30383d;--muted:#9ba5aa;--text:#f4f6f4;--accent:#c7f36b}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 80% 0%,#29321e 0,transparent 36%),var(--bg);color:var(--text);font:15px/1.55 Inter,system-ui,sans-serif}main{max-width:1080px;margin:auto;padding:26px 22px 70px}.brand{font-size:12px;letter-spacing:.24em;font-weight:800;color:var(--accent)}.hero{padding:86px 0 64px;max-width:760px}.eyebrow{color:var(--accent);font-size:12px;letter-spacing:.16em;text-transform:uppercase}.hero h1{font-size:clamp(42px,8vw,76px);line-height:.98;letter-spacing:-.06em;margin:18px 0}.hero p{font-size:18px;color:var(--muted);max-width:600px}.actions{display:flex;gap:12px;flex-wrap:wrap;margin-top:30px}.btn{display:inline-flex;align-items:center;justify-content:center;padding:14px 20px;border-radius:10px;text-decoration:none;font-weight:750}.primary{background:var(--accent);color:#111}.secondary{border:1px solid var(--line);color:var(--text);background:#191d20}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin:28px 0}.card{background:linear-gradient(145deg,#1c2124,#15181a);border:1px solid var(--line);border-radius:16px;padding:22px}.num{font-size:12px;color:var(--accent);letter-spacing:.12em}.card h2{font-size:18px;margin:14px 0 7px}.card p{color:var(--muted);margin:0}.section{border-top:1px solid var(--line);padding:30px 0}.section h2{font-size:25px;letter-spacing:-.03em}.steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:18px}.step{color:var(--muted)}.step strong{display:block;color:var(--text);margin-bottom:6px}.foot{color:#737d82;font-size:12px;margin-top:40px}@media(max-width:600px){main{padding:22px 18px 50px}.hero{padding:64px 0 48px}.hero p{font-size:16px}}
</style></head><body><main><div class="brand">KYRO / BOOKING</div><header class="hero"><div class="eyebrow">Демонстрационный проект · Telegram Mini App</div><h1>Онлайн-запись.<br>Без лишних действий.</h1><p>Пример цифрового сервиса для студии или частного специалиста: клиент выбирает услугу, сотрудника и свободное время прямо в Telegram.</p><div class="actions"><a class="btn primary" href="https://t.me/KYROBOOKINGbot">Открыть демо в Telegram</a><a class="btn secondary" href="/demo/admin">Посмотреть админ-панель</a></div></header>
<section class="section"><div class="eyebrow">Что умеет демо</div><div class="grid"><article class="card"><div class="num">01 / CLIENT</div><h2>Запись клиента</h2><p>Каталог услуг, выбор специалиста, календарь доступных слотов и подтверждение записи через Telegram.</p></article><article class="card"><div class="num">02 / OPERATIONS</div><h2>Управление бизнесом</h2><p>Записи, статусы, услуги, специалисты, графики, перерывы и исключения из расписания.</p></article><article class="card"><div class="num">03 / AUTOMATION</div><h2>Уведомления</h2><p>Подтверждения и напоминания клиентам, уведомления владельцу о новых записях.</p></article></div></section>
<section class="section"><h2>Как проходит запись</h2><div class="steps"><div class="step"><strong>01. Выберите услугу</strong>Стоимость и продолжительность видны сразу.</div><div class="step"><strong>02. Выберите специалиста</strong>Доступны только подходящие сотрудники.</div><div class="step"><strong>03. Выберите время</strong>Свободные слоты рассчитываются по графику и занятости.</div><div class="step"><strong>04. Подтвердите</strong>Запись сохраняется, а клиент получает уведомление.</div></div></section>
<section class="section"><div class="eyebrow">Технологии</div><p class="step">Telegram Bot API · Telegram Mini Apps · Cloudflare Workers · Cloudflare D1</p><div class="actions"><a class="btn primary" href="/demo">Попробовать клиентский сценарий</a><a class="btn secondary" href="https://t.me/KYROBOOKINGbot">Открыть Telegram-бота</a></div></section>
<div class="foot">KYRO BOOKING — портфолио-разработка KYRO. Демонстрационные данные не относятся к реальному бизнесу.</div></main></body></html>`;
}
function adminHtml(slug) {
return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#111315"><title>KYRO / Admin</title><script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{color-scheme:dark;--bg:#111315;--panel:#1b1e21;--line:#30363b;--muted:#9ba3a9;--text:#f5f6f6;--accent:#c4f36b;--red:#ff7777}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 Inter,system-ui,sans-serif}main{max-width:1000px;margin:auto;padding:26px 18px 60px}.brand{color:var(--accent);font-weight:800;letter-spacing:.2em;font-size:12px}.top{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:12px 0 24px}.top h1{margin:0;font-size:27px}.muted{color:var(--muted)}.panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px;margin:14px 0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}.stat{font-size:27px;font-weight:800}.field{width:100%;padding:12px;border:1px solid var(--line);border-radius:9px;background:#121517;color:var(--text);font:inherit;margin:5px 0 12px}.btn{padding:11px 14px;border:1px solid var(--line);border-radius:9px;background:#24292d;color:var(--text);font:inherit;cursor:pointer}.btn.primary{background:var(--accent);color:#111;border-color:var(--accent);font-weight:800}.btn.danger{color:var(--red)}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row>*{flex:1}.booking{border-top:1px solid var(--line);padding:13px 0;display:grid;grid-template-columns:1fr auto;gap:12px}.booking:first-child{border:0}.booking strong{display:block}.tag{font-size:11px;color:var(--accent);text-transform:uppercase}.hidden{display:none!important}h2{font-size:17px;margin:0 0 12px}.notice{color:var(--muted);padding:10px 0}.tabs{display:flex;gap:7px;overflow:auto}.tabs button{white-space:nowrap}@media(max-width:540px){.booking{grid-template-columns:1fr}.top h1{font-size:22px}}
</style></head><body><main><div class="brand">KYRO / BOOKING</div><div class="top"><h1>Панель управления</h1><span class="muted">DEMO</span></div>
<section id="login" class="panel"><h2>Вход администратора</h2><p class="muted">Введите административный ключ организации.</p><input id="token" class="field" type="password" placeholder="ADMIN_API_TOKEN" autocomplete="current-password"><button id="enter" class="btn primary">Войти</button><div id="loginError" class="muted"></div></section>
<div id="app" class="hidden">
<div class="grid"><div class="panel"><div class="muted">Всего записей</div><div id="total" class="stat">—</div></div><div class="panel"><div class="muted">Подтверждено</div><div id="confirmed" class="stat">—</div></div><div class="panel"><div class="muted">Завершено</div><div id="completed" class="stat">—</div></div><div class="panel"><div class="muted">Выручка завершённых</div><div id="revenue" class="stat">—</div></div></div>
<section class="panel"><h2>Подключение владельца</h2><p class="muted">Подключите Telegram владельца, чтобы получать новые записи прямо в личные сообщения бота.</p><button id="connectOwner" class="btn primary">Создать ссылку подключения</button><div id="ownerLink" class="notice"></div></section>
<div class="panel"><div class="row"><h2>Записи</h2><select id="filter" class="field" style="max-width:190px;margin:0"><option value="">Все статусы</option><option>confirmed</option><option>completed</option><option>cancelled</option><option>no_show</option></select><button id="refresh" class="btn">Обновить</button></div><div id="bookings" class="notice">Загрузка…</div></div>
<div class="grid"><section class="panel"><h2>Добавить услугу</h2><input id="serviceName" class="field" placeholder="Название"><div class="row"><input id="serviceDuration" class="field" type="number" min="5" max="1440" value="60" placeholder="Минуты"><input id="servicePrice" class="field" type="number" min="0" value="1500" placeholder="Цена ₽"></div><button id="addService" class="btn primary">Добавить услугу</button><div id="serviceList" class="notice"></div></section>
<section class="panel"><h2>Добавить специалиста</h2><input id="specialistName" class="field" placeholder="Имя специалиста"><input id="specialistBio" class="field" placeholder="Описание (необязательно)"><button id="addSpecialist" class="btn primary">Добавить специалиста</button><div id="specialistList" class="notice"></div></section></div>
<section class="panel"><h2>Клиенты</h2><div id="customerList" class="notice">Загрузка…</div></section>
<section class="panel"><h2>Перерывы</h2><p class="muted">Регулярные перерывы специалиста или всей команды.</p><select id="breakSpecialist" class="field"><option value="">Все специалисты</option></select><select id="breakWeekday" class="field"><option value="1">Понедельник</option><option value="2">Вторник</option><option value="3">Среда</option><option value="4">Четверг</option><option value="5">Пятница</option><option value="6">Суббота</option><option value="0">Воскресенье</option></select><div class="row"><input id="breakStart" class="field" type="time" value="13:00"><input id="breakEnd" class="field" type="time" value="14:00"></div><button id="addBreak" class="btn primary">Добавить перерыв</button><div id="breakList" class="notice"></div></section><section class="panel"><h2>Исключения из графика</h2><p class="muted">Выходные, праздники и особые часы на конкретную дату.</p><input id="exceptionDate" class="field" type="date"><select id="exceptionSpecialist" class="field"><option value="">Все специалисты</option></select><label class="muted"><input id="exceptionDayOff" type="checkbox" checked> Выходной на выбранную дату</label><div class="row"><input id="exceptionStart" class="field" type="time" value="10:00"><input id="exceptionEnd" class="field" type="time" value="19:00"></div><input id="exceptionReason" class="field" placeholder="Причина (необязательно)"><button id="addException" class="btn primary">Добавить исключение</button><div id="exceptionList" class="notice"></div></section>
<section class="panel"><h2>График работы</h2><p class="muted">Настройте рабочие часы отдельно для каждого специалиста.</p><select id="scheduleSpecialist" class="field"></select><div id="scheduleRows" class="choices"></div><div class="row"><button id="saveSchedule" class="btn primary">Сохранить график</button><div id="scheduleNotice" class="notice"></div></div></section>
<div class="row"><a class="muted" href="/${slug}">Открыть клиентскую запись</a><button id="logout" class="btn">Выйти</button></div>
</div></main><script>
const ORG=${JSON.stringify(slug)},$=id=>document.getElementById(id);let token="";
const tg=window.Telegram&&window.Telegram.WebApp,initData=tg?tg.initData:"";if(tg){tg.ready();tg.expand();try{tg.setHeaderColor("#111315");tg.setBackgroundColor("#111315")}catch(e){}}
async function api(path,options={}){const r=await fetch("/api/"+ORG+"/admin/"+path,{method:options.method||"GET",headers:{"content-type":"application/json","authorization":token?"Bearer "+token:"","x-telegram-init-data":initData},body:options.body?JSON.stringify(options.body):undefined});const d=await r.json();if(!r.ok||!d.ok)throw Error(d.error||"Ошибка запроса");return d}
function money(n){return (n/100).toLocaleString("ru-RU")+" ₽"}
async function load(){try{const [b,s,p,c,e,k]=await Promise.all([api("bookings"),api("services"),api("specialists"),api("customers"),api("exceptions"),api("breaks")]);const all=b.bookings; $("total").textContent=all.length;$("confirmed").textContent=all.filter(x=>x.status==="confirmed").length;$("completed").textContent=all.filter(x=>x.status==="completed").length;$("revenue").textContent=money(all.filter(x=>x.status==="completed").reduce((a,x)=>a+x.price_minor,0));const filter=$("filter").value,shown=all.filter(x=>!filter||x.status===filter);$("bookings").innerHTML="";if(!shown.length)$("bookings").textContent="Записей пока нет.";shown.forEach(x=>{const el=document.createElement("div");el.className="booking";const info=document.createElement("div"),strong=document.createElement("strong"),detail=document.createElement("div");strong.textContent=x.service_name+" · "+x.specialist_name;detail.className="muted";detail.textContent=x.starts_at.replace("T"," ").slice(0,16)+" · "+[x.first_name,x.last_name].filter(Boolean).join(" ")+" · "+money(x.price_minor)+" · "+x.status;info.append(strong,detail);const actions=document.createElement("div");actions.className="row";if(["confirmed","pending"].includes(x.status)){const complete=document.createElement("button");complete.className="btn";complete.textContent="Завершить";complete.onclick=()=>status(x.id,"completed");const absent=document.createElement("button");absent.className="btn";absent.textContent="Неявка";absent.onclick=()=>status(x.id,"no_show");actions.append(complete,absent)}el.append(info,actions);$("bookings").append(el)});$("serviceList").innerHTML="";s.services.forEach(x=>{const line=document.createElement("div"),edit=document.createElement("button"),toggle=document.createElement("button");line.className="booking";line.textContent=x.name+" · "+x.duration_minutes+" мин · "+money(x.price_minor)+(x.is_active?"":" · скрыта");edit.className="btn";edit.textContent="Изменить";edit.onclick=async()=>{const name=prompt("Название услуги",x.name);if(name===null)return;const duration=prompt("Длительность, минут",x.duration_minutes);if(duration===null)return;const price=prompt("Цена, ₽",x.price_minor/100);if(price===null)return;try{await api("services/"+encodeURIComponent(x.id),{method:"PATCH",body:{name,duration_minutes:Number(duration),price_minor:Math.round(Number(price)*100)}});await load()}catch(e){alert(e.message)}};toggle.className="btn";toggle.textContent=x.is_active?"Скрыть":"Включить";toggle.onclick=async()=>{try{await api("services/"+encodeURIComponent(x.id),{method:"PATCH",body:{is_active:!x.is_active}});await load()}catch(e){alert(e.message)}};line.append(edit,toggle);$("serviceList").append(line)});$("specialistList").innerHTML="";p.specialists.forEach(x=>{const line=document.createElement("div"),edit=document.createElement("button"),toggle=document.createElement("button");line.className="booking";line.textContent=x.name+(x.is_active?"":" · скрыт");edit.className="btn";edit.textContent="Изменить";edit.onclick=async()=>{const name=prompt("Имя специалиста",x.name);if(name===null)return;const bio=prompt("Описание",x.bio||"");if(bio===null)return;try{await api("specialists/"+encodeURIComponent(x.id),{method:"PATCH",body:{name,bio}});await load()}catch(e){alert(e.message)}};toggle.className="btn";toggle.textContent=x.is_active?"Скрыть":"Включить";toggle.onclick=async()=>{try{await api("specialists/"+encodeURIComponent(x.id),{method:"PATCH",body:{is_active:!x.is_active}});await load()}catch(e){alert(e.message)}};line.append(edit,toggle);$("specialistList").append(line)});$("customerList").innerHTML="";if(!c.customers.length)$("customerList").textContent="Клиентов пока нет.";c.customers.forEach(x=>{const row=document.createElement("div");row.className="booking";row.textContent=([x.first_name,x.last_name].filter(Boolean).join(" ")||x.username||"Клиент")+" · записей: "+x.booking_count+" · последняя: "+(x.last_booking||"—")+ (x.phone?" · "+x.phone:"");$("customerList").append(row)});$("exceptionSpecialist").innerHTML="<option value=\"\">Все специалисты</option>";$("breakSpecialist").innerHTML="<option value=\"\">Все специалисты</option>";p.specialists.forEach(x=>{const o=document.createElement("option");o.value=x.id;o.textContent=x.name;$("exceptionSpecialist").append(o);const bo=document.createElement("option");bo.value=x.id;bo.textContent=x.name;$("breakSpecialist").append(bo)});$("breakList").innerHTML="";const dayNames=["Вс","Пн","Вт","Ср","Чт","Пт","Сб"];k.breaks.forEach(x=>{const row=document.createElement("div"),del=document.createElement("button");row.className="booking";row.textContent=(x.specialist_name||"Все специалисты")+" · "+dayNames[x.weekday]+" · "+x.start_time+"–"+x.end_time;del.className="btn danger";del.textContent="Удалить";del.onclick=async()=>{try{await api("breaks/"+encodeURIComponent(x.id),{method:"DELETE"});await load()}catch(e){alert(e.message)}};row.append(del);$("breakList").append(row)});$("exceptionList").innerHTML="";e.exceptions.forEach(x=>{const row=document.createElement("div"),del=document.createElement("button");row.className="booking";row.textContent=x.exception_date+" · "+(x.specialist_name||"Все специалисты")+" · "+(x.is_day_off?"Выходной":x.start_time+"–"+x.end_time)+(x.reason?" · "+x.reason:"");del.className="btn danger";del.textContent="Удалить";del.onclick=async()=>{try{await api("exceptions/"+encodeURIComponent(x.id),{method:"DELETE"});await load()}catch(e){alert(e.message)}};row.append(del);$("exceptionList").append(row)});const selected=$("scheduleSpecialist").value;$("scheduleSpecialist").innerHTML="";p.specialists.forEach(x=>{const option=document.createElement("option");option.value=x.id;option.textContent=x.name;$("scheduleSpecialist").append(option)});if(p.specialists.some(x=>x.id===selected))$("scheduleSpecialist").value=selected;await loadSchedule()}catch(e){$("bookings").textContent=e.message}}
async function status(id,value){try{await api("bookings/"+encodeURIComponent(id)+"/status",{method:"PATCH",body:{status:value}});await load()}catch(e){alert(e.message)}}
async function enterPanel(){try{await api("bookings");$("login").classList.add("hidden");$("app").classList.remove("hidden");load()}catch(e){$("loginError").textContent=e.message}}
$("enter").onclick=async()=>{token=$("token").value.trim();await enterPanel()};
if(initData)enterPanel();
$("connectOwner").onclick=async()=>{const b=$("connectOwner");b.disabled=true;try{const r=await api("telegram-connect",{method:"POST"});$("ownerLink").innerHTML="";const a=document.createElement("a");a.href=r.link;a.textContent="Открыть ссылку подключения в Telegram";a.target="_blank";a.rel="noopener";$("ownerLink").append(a);const p=document.createElement("p");p.textContent="Ссылка действует 15 минут и используется один раз.";$("ownerLink").append(p)}catch(e){$("ownerLink").textContent=e.message}finally{b.disabled=false}};
async function loadSchedule(){const specialistId=$("scheduleSpecialist").value;if(!specialistId){$("scheduleRows").textContent="Сначала добавьте специалиста.";return}try{const r=await api("schedule?specialist_id="+encodeURIComponent(specialistId));const names=["Воскресенье","Понедельник","Вторник","Среда","Четверг","Пятница","Суббота"];$("scheduleRows").innerHTML="";for(let day=0;day<7;day++){const item=r.schedule.find(x=>x.weekday===day)||{start_time:"10:00",end_time:"19:00",is_day_off:1};const row=document.createElement("div");row.className="booking";row.dataset.weekday=String(day);const label=document.createElement("strong");label.textContent=names[day];const times=document.createElement("div");times.className="row";const start=document.createElement("input");start.type="time";start.className="field";start.dataset.start="1";start.value=item.start_time||"10:00";const end=document.createElement("input");end.type="time";end.className="field";end.dataset.end="1";end.value=item.end_time||"19:00";const offLabel=document.createElement("label");offLabel.className="muted";const off=document.createElement("input");off.type="checkbox";off.dataset.off="1";off.checked=!!item.is_day_off;offLabel.append(off,document.createTextNode(" Выходной"));off.onchange=()=>{start.disabled=off.checked;end.disabled=off.checked};off.onchange();times.append(start,end,offLabel);row.append(label,times);$("scheduleRows").append(row)}}catch(e){$("scheduleNotice").textContent=e.message}}$("scheduleSpecialist").onchange=loadSchedule;$("saveSchedule").onclick=async()=>{const button=$("saveSchedule");button.disabled=true;$("scheduleNotice").textContent="Сохраняем…";try{const days=[...$("scheduleRows").children].map(row=>({weekday:Number(row.dataset.weekday),start_time:row.querySelector("[data-start]").value,end_time:row.querySelector("[data-end]").value,is_day_off:row.querySelector("[data-off]").checked?1:0}));await api("schedule",{method:"PUT",body:{specialist_id:$("scheduleSpecialist").value,days}});$("scheduleNotice").textContent="График сохранён."}catch(e){$("scheduleNotice").textContent=e.message}finally{button.disabled=false}};$("refresh").onclick=load;$("filter").onchange=load;$("logout").onclick=()=>{token="";$("token").value="";$("app").classList.add("hidden");$("login").classList.remove("hidden")};
$("addBreak").onclick=async()=>{try{await api("breaks",{method:"POST",body:{specialist_id:$("breakSpecialist").value||null,weekday:Number($("breakWeekday").value),start_time:$("breakStart").value,end_time:$("breakEnd").value}});await load()}catch(e){alert(e.message)}};
$("addException").onclick=async()=>{try{await api("exceptions",{method:"POST",body:{exception_date:$("exceptionDate").value,specialist_id:$("exceptionSpecialist").value||null,all_specialists:!$("exceptionSpecialist").value,is_day_off:$("exceptionDayOff").checked,start_time:$("exceptionStart").value,end_time:$("exceptionEnd").value,reason:$("exceptionReason").value}});$("exceptionReason").value="";await load()}catch(e){alert(e.message)}};
$("exceptionDayOff").onchange=()=>{$("exceptionStart").disabled=$("exceptionDayOff").checked;$("exceptionEnd").disabled=$("exceptionDayOff").checked};$("exceptionDayOff").onchange();
$("addService").onclick=async()=>{try{await api("services",{method:"POST",body:{name:$("serviceName").value.trim(),duration_minutes:Number($("serviceDuration").value),price_minor:Math.round(Number($("servicePrice").value)*100)}});$("serviceName").value="";await load()}catch(e){alert(e.message)}};
$("addSpecialist").onclick=async()=>{try{await api("specialists",{method:"POST",body:{name:$("specialistName").value.trim(),bio:$("specialistBio").value.trim()}});$("specialistName").value="";$("specialistBio").value="";await load()}catch(e){alert(e.message)}};
</script></body></html>`;
}
function appHtml(slug) {
return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#111315"><title>KYRO BOOKING</title><script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{color-scheme:dark;--bg:#111315;--panel:#1b1e21;--line:#30363b;--muted:#9ba3a9;--text:#f5f6f6;--accent:#c4f36b;--danger:#ff7777}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 Inter,system-ui,sans-serif}main{width:min(100%,560px);margin:auto;padding:28px 18px calc(36px + env(safe-area-inset-bottom))}.brand{font-size:12px;letter-spacing:.22em;color:var(--accent);font-weight:800}.hero{margin:12px 0 26px}.hero h1{font-size:29px;line-height:1.1;margin:0 0 9px;letter-spacing:-.04em}.hero p{color:var(--muted);margin:0}.section{margin:22px 0}.label{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.12em;margin-bottom:10px}.choices{display:grid;gap:9px}.choice{width:100%;text-align:left;border:1px solid var(--line);background:var(--panel);color:var(--text);padding:14px;border-radius:13px;display:flex;align-items:center;justify-content:space-between;gap:12px;cursor:pointer}.choice.active{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}.choice small{display:block;color:var(--muted);margin-top:3px}.choice .price{white-space:nowrap;color:var(--accent);font-weight:700}.select{width:100%;background:var(--panel);border:1px solid var(--line);color:var(--text);padding:14px;border-radius:12px;font:inherit}.slots{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.slot{background:var(--panel);border:1px solid var(--line);border-radius:10px;color:var(--text);padding:12px 4px;font:inherit}.slot.active{background:var(--accent);color:#111;border-color:var(--accent);font-weight:800}.primary{width:100%;border:0;background:var(--accent);color:#111;font:inherit;font-weight:800;padding:16px;border-radius:13px;cursor:pointer;margin-top:18px}.primary:disabled{opacity:.4;cursor:not-allowed}.secondary{width:100%;background:transparent;border:1px solid var(--line);color:var(--text);padding:13px;border-radius:12px;margin-top:10px;font:inherit}.notice{padding:13px;border:1px solid var(--line);background:var(--panel);border-radius:12px;color:var(--muted);font-size:13px}.notice.error{color:var(--danger)}.hidden{display:none!important}.booking{padding:14px;background:var(--panel);border:1px solid var(--line);border-radius:12px;margin:8px 0}.booking strong{display:block}.footer{color:#687178;text-align:center;font-size:11px;margin-top:30px;letter-spacing:.08em}@media(min-width:480px){main{padding-top:38px}.slots{grid-template-columns:repeat(4,1fr)}}
</style></head><body><main><div class="brand">KYRO / BOOKING</div><header class="hero"><h1 id="orgName">Онлайн-запись</h1><p>Выберите услугу, специалиста и удобное время.</p></header><div id="message" class="notice hidden"></div>
<section class="section"><div class="label">01 / Услуга</div><div id="services" class="choices"></div></section>
<section class="section"><div class="label">02 / Специалист</div><div id="specialists" class="choices"></div></section>
<section class="section"><div class="label">03 / Дата</div><input id="date" class="select" type="date"></section>
<section class="section"><div class="label">04 / Свободное время</div><div id="slots" class="slots"><div class="notice">Сначала выберите услугу и специалиста.</div></div></section>
<button id="book" class="primary" disabled>Подтвердить запись</button><button id="myBookings" class="secondary">Мои записи</button>
<section id="myList" class="section hidden"><div class="label">Ваши записи</div><div id="bookings"></div></section><div class="footer">POWERED BY KYRO DIGITAL DEVELOPMENT</div></main>
<script>
(function(){
const ORG=${JSON.stringify(slug)},tg=window.Telegram&&window.Telegram.WebApp,initData=tg?tg.initData:"";
if(tg){tg.ready();tg.expand();try{tg.setHeaderColor("#111315");tg.setBackgroundColor("#111315")}catch(e){}}
const $=id=>document.getElementById(id),state={service:null,specialist:null,slot:null};
const now=new Date(),pad=n=>String(n).padStart(2,"0"),today=now.getFullYear()+"-"+pad(now.getMonth()+1)+"-"+pad(now.getDate());
$("date").min=today;$("date").value=today;
function message(text,error){$("message").textContent=text;$("message").classList.remove("hidden","error");if(error)$("message").classList.add("error")}
async function api(path,options){const res=await fetch("/api/"+ORG+"/"+path,Object.assign({headers:{"content-type":"application/json","x-telegram-init-data":initData}},options||{}));const data=await res.json();if(!res.ok||!data.ok)throw new Error(data.error||"Не удалось выполнить запрос");return data}
function render(root,items,type){root.innerHTML="";items.forEach(item=>{const b=document.createElement("button");b.className="choice"+(state[type]&&state[type].id===item.id?" active":"");const left=document.createElement("span"),title=document.createElement("strong"),sub=document.createElement("small");title.textContent=item.name;sub.textContent=type==="service"?item.duration_minutes+" мин":(item.bio||"Специалист");left.append(title,sub);b.append(left);if(type==="service"){const price=document.createElement("span");price.className="price";price.textContent=(item.price_minor/100).toLocaleString("ru-RU")+" ₽";b.append(price)}b.onclick=()=>{state[type]=item;state.slot=null;render(root,items,type);$("book").disabled=true;loadSlots()};root.append(b)})}
async function loadSlots(){if(!state.service||!state.specialist)return;$("slots").textContent="Загружаем время…";try{const d=await api("slots?service_id="+encodeURIComponent(state.service.id)+"&specialist_id="+encodeURIComponent(state.specialist.id)+"&date="+$("date").value);$("slots").innerHTML="";if(!d.slots.length){$("slots").textContent="На эту дату свободного времени нет.";return}d.slots.forEach(slot=>{const b=document.createElement("button");b.className="slot";b.textContent=slot.start;b.onclick=()=>{state.slot=slot;document.querySelectorAll(".slot").forEach(x=>x.classList.remove("active"));b.classList.add("active");$("book").disabled=false};$("slots").append(b)})}catch(e){$("slots").textContent=e.message}}
$("date").onchange=()=>{state.slot=null;$("book").disabled=true;loadSlots()};
$("book").onclick=async()=>{if(!state.slot)return;if(!initData){message("Откройте мини-приложение через Telegram, чтобы подтвердить запись.",true);return}$("book").disabled=true;$("book").textContent="Сохраняем…";try{const r=await api("bookings",{method:"POST",body:JSON.stringify({service_id:state.service.id,specialist_id:state.specialist.id,date:$("date").value,time:state.slot.start,idempotency_key:crypto.randomUUID()})});message("Запись подтверждена: "+r.booking.starts_at.replace("T"," ").slice(0,16));if(tg&&tg.HapticFeedback)tg.HapticFeedback.notificationOccurred("success");state.slot=null;loadSlots()}catch(e){message(e.message,true);loadSlots()}finally{$("book").textContent="Подтвердить запись"}};
async function showMyBookings(){if(!initData){message("Список записей доступен после открытия через Telegram.",true);return}try{const r=await api("my-bookings");$("bookings").innerHTML="";if(!r.bookings.length)$("bookings").textContent="Пока нет записей.";r.bookings.forEach(x=>{const el=document.createElement("div");el.className="booking";const strong=document.createElement("strong"),p=document.createElement("p");strong.textContent=x.service_name+" · "+x.specialist_name;p.textContent=x.starts_at.replace("T"," ").slice(0,16)+" · "+x.status;el.append(strong,p);if(x.status==="confirmed"||x.status==="pending"){const move=document.createElement("button");move.className="secondary";move.textContent="Перенести";move.onclick=async()=>{const date=prompt("Новая дата (ГГГГ-ММ-ДД)",x.starts_at.slice(0,10));if(!date)return;const time=prompt("Новое время (ЧЧ:ММ)",x.starts_at.slice(11,16));if(!time)return;try{await api("bookings/"+encodeURIComponent(x.id)+"/reschedule",{method:"POST",body:JSON.stringify({date,time})});message("Запись перенесена.");await showMyBookings()}catch(e){message(e.message,true)}};const cancel=document.createElement("button");cancel.className="secondary";cancel.textContent="Отменить запись";cancel.onclick=async()=>{cancel.disabled=true;try{await api("bookings/"+encodeURIComponent(x.id)+"/cancel",{method:"POST"});message("Запись отменена.");await showMyBookings()}catch(e){message(e.message,true);cancel.disabled=false}};el.append(move,cancel)}$("bookings").append(el)});$("myList").classList.remove("hidden")}catch(e){message(e.message,true)}}
$("myBookings").onclick=showMyBookings;
async function init(){try{const [s,p]=await Promise.all([api("services"),api("specialists")]);$("orgName").textContent=s.organization.name;render($("services"),s.services,"service");render($("specialists"),p.specialists,"specialist");if(!s.services.length||!p.specialists.length)message("Организация пока не настроила услуги или специалистов.",true)}catch(e){message(e.message,true)}}
init();if(new URLSearchParams(location.search).get("view")==="bookings")showMyBookings();
})();
</script></body></html>`;
}
async function handleApi(request, env, url, slug) {
  const org = await orgBySlug(env.DB, slug);
  if (!org) return bad("Организация не найдена", 404);
  const path = url.pathname.split("/").slice(3).join("/");
  if (request.method === "GET" && path === "services") {
    const rows = await env.DB.prepare("SELECT id,name,description,duration_minutes,price_minor FROM services WHERE organization_id=? AND is_active=1 ORDER BY sort_order,name").bind(org.id).all();
    return json({ ok:true, organization:{name:org.name,currency:org.currency}, services:rows.results });
  }
  if (request.method === "GET" && path === "specialists") {
    const rows = await env.DB.prepare("SELECT id,name,bio FROM specialists WHERE organization_id=? AND is_active=1 ORDER BY sort_order,name").bind(org.id).all();
    return json({ ok:true, specialists:rows.results });
  }
  if (request.method === "GET" && path === "slots") {
    const serviceId=url.searchParams.get("service_id"), specialistId=url.searchParams.get("specialist_id"), date=url.searchParams.get("date");
    if (!serviceId || !specialistId || !validDate(date)) return bad("Укажите услугу, специалиста и корректную дату");
    const slots=await slotsFor(env.DB,org,serviceId,specialistId,date);
    return json({ok:true,date,slots});
  }
  if (request.method === "POST" && path === "bookings") {
    const user=await telegramUser(request,env);
    if (!user?.id) return bad("Откройте запись из Telegram",401);
    const body=await request.json().catch(()=>null);
    if (!body || !body.service_id || !body.specialist_id || !validDate(body.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time || "")) return bad("Проверьте данные записи");
    const available=await slotsFor(env.DB,org,body.service_id,body.specialist_id,body.date);
    if (!available.some(x=>x.start===body.time)) return bad("Это время уже занято. Выберите другое.",409);
    const service=await env.DB.prepare("SELECT * FROM services WHERE id=? AND organization_id=?").bind(body.service_id,org.id).first();
    const startInstant=localDateTimeToUtc(body.date,body.time,org.timezone || "Europe/Moscow");
    const endLocal=instantToLocalTime(new Date(startInstant.getTime()+service.duration_minutes*60000),org.timezone || "Europe/Moscow");
    const starts=body.date+"T"+body.time+":00";
    const ends=endLocal.date+"T"+endLocal.time+":00";
    const customerId=id(), bookingId=id(), idem=String(body.idempotency_key || id()).slice(0,100);
    await env.DB.prepare("INSERT INTO customers (id,organization_id,telegram_id,username,first_name,last_name) VALUES (?,?,?,?,?,?) ON CONFLICT(organization_id,telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,last_name=excluded.last_name,updated_at=datetime('now')").bind(customerId,org.id,String(user.id),user.username||null,user.first_name||null,user.last_name||null).run();
    const customer=await env.DB.prepare("SELECT id FROM customers WHERE organization_id=? AND telegram_id=?").bind(org.id,String(user.id)).first();
    await env.DB.prepare("INSERT OR IGNORE INTO bookings (id,organization_id,customer_id,service_id,specialist_id,starts_at,ends_at,status,price_minor,idempotency_key) SELECT ?,?,?,?,?,?,?,'confirmed',?,? WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE organization_id=? AND specialist_id=? AND status IN ('pending','confirmed') AND starts_at < ? AND ends_at > ?)").bind(bookingId,org.id,customer.id,body.service_id,body.specialist_id,starts,ends,service.price_minor,idem,org.id,body.specialist_id,ends,starts).run();
    const saved=await env.DB.prepare("SELECT b.id,b.starts_at,b.ends_at,b.status,s.name service_name,sp.name specialist_name FROM bookings b JOIN services s ON s.id=b.service_id JOIN specialists sp ON sp.id=b.specialist_id WHERE b.organization_id=? AND b.idempotency_key=? AND b.customer_id=?").bind(org.id,idem,customer.id).first();
    if (!saved) return bad("Время только что заняли. Выберите другой слот.",409);
    const reminder24=new Date(startInstant.getTime()-24*60*60*1000);
    const reminder2=new Date(startInstant.getTime()-2*60*60*1000);
    const sqlDate=d=>d.toISOString().slice(0,19).replace("T"," ");
    const jobs=[
      env.DB.prepare("INSERT OR IGNORE INTO notification_jobs (id,organization_id,booking_id,kind,scheduled_at) VALUES (?,?,?,'confirmation',datetime('now'))").bind(id(),org.id,saved.id)
    ];
    if (reminder24.getTime()>Date.now()) jobs.push(env.DB.prepare("INSERT OR IGNORE INTO notification_jobs (id,organization_id,booking_id,kind,scheduled_at) VALUES (?,?,?,'reminder_24h',?)").bind(id(),org.id,saved.id,sqlDate(reminder24)));
    if (reminder2.getTime()>Date.now()) jobs.push(env.DB.prepare("INSERT OR IGNORE INTO notification_jobs (id,organization_id,booking_id,kind,scheduled_at) VALUES (?,?,?,'reminder_2h',?)").bind(id(),org.id,saved.id,sqlDate(reminder2)));
    await env.DB.batch(jobs);
    const owners=await env.DB.prepare("SELECT telegram_id FROM admins WHERE organization_id=? AND role='owner'").bind(org.id).all();
    if (owners.results.length) await env.DB.batch(owners.results.map(owner=>env.DB.prepare("INSERT INTO owner_notification_jobs (id,organization_id,booking_id,recipient_telegram_id,scheduled_at) VALUES (?,?,?,?,datetime('now'))").bind(id(),org.id,saved.id,owner.telegram_id)));
    return json({ok:true,booking:saved});
  }
  if (request.method === "POST" && /^bookings\/[a-zA-Z0-9_-]+\/reschedule$/.test(path)) {
    const bookingId=path.split("/")[1], user=await telegramUser(request,env);
    if(!user?.id)return bad("Откройте запись из Telegram",401);
    const body=await request.json().catch(()=>null);
    if(!body||!validDate(body.date)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time||""))return bad("Проверьте новую дату и время");
    const booking=await env.DB.prepare("SELECT * FROM bookings WHERE id=? AND organization_id=? AND customer_id IN (SELECT id FROM customers WHERE organization_id=? AND telegram_id=?) AND status IN ('pending','confirmed')").bind(bookingId,org.id,org.id,String(user.id)).first();
    if(!booking)return bad("Запись не найдена или её нельзя перенести",404);
    const available=await slotsFor(env.DB,org,booking.service_id,booking.specialist_id,body.date);
    if(!available.some(x=>x.start===body.time))return bad("Это время уже занято или недоступно",409);
    const service=await env.DB.prepare("SELECT duration_minutes FROM services WHERE id=? AND organization_id=? AND is_active=1").bind(booking.service_id,org.id).first();
    if(!service)return bad("Услуга больше недоступна",409);
    const startInstant=localDateTimeToUtc(body.date,body.time,org.timezone||"Europe/Moscow");
    const endLocal=instantToLocalTime(new Date(startInstant.getTime()+service.duration_minutes*60000),org.timezone||"Europe/Moscow");
    const starts=body.date+"T"+body.time+":00",ends=endLocal.date+"T"+endLocal.time+":00";
    const changed=await env.DB.prepare("UPDATE bookings SET starts_at=?,ends_at=?,updated_at=datetime('now') WHERE id=? AND organization_id=? AND status IN ('pending','confirmed') AND NOT EXISTS (SELECT 1 FROM bookings other WHERE other.organization_id=? AND other.specialist_id=? AND other.id<>? AND other.status IN ('pending','confirmed') AND other.starts_at<? AND other.ends_at>?)").bind(starts,ends,bookingId,org.id,org.id,booking.specialist_id,bookingId,ends,starts).run();
    if(!changed.meta.changes)return bad("Это время только что заняли. Выберите другое.",409);
    const reminder24=new Date(startInstant.getTime()-86400000),reminder2=new Date(startInstant.getTime()-7200000),sqlDate=d=>d.toISOString().slice(0,19).replace("T"," ");
    const jobs=[];
    for(const [kind,when] of [["reminder_24h",reminder24],["reminder_2h",reminder2]]) {
      if(when.getTime()>Date.now()) {
        jobs.push(env.DB.prepare("UPDATE notification_jobs SET scheduled_at=?,status='pending',sent_at=NULL,attempts=0,last_error=NULL WHERE booking_id=? AND kind=?").bind(sqlDate(when),bookingId,kind));
        jobs.push(env.DB.prepare("INSERT OR IGNORE INTO notification_jobs (id,organization_id,booking_id,kind,scheduled_at) VALUES (?,?,?,?,?)").bind(id(),org.id,bookingId,kind,sqlDate(when)));
      } else {
        jobs.push(env.DB.prepare("UPDATE notification_jobs SET status='cancelled' WHERE booking_id=? AND kind=? AND status='pending'").bind(bookingId,kind));
      }
    }
    await env.DB.batch(jobs);
    await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id,details_json) VALUES (?,'reschedule','booking',?,?)").bind(org.id,bookingId,JSON.stringify({starts_at:starts,ends_at:ends,actor:String(user.id)})).run();
    return json({ok:true,starts_at:starts,ends_at:ends});
  }
  if (request.method === "GET" && path === "my-bookings") {
    const user=await telegramUser(request,env);
    if (!user?.id) return bad("Откройте запись из Telegram",401);
    const rows=await env.DB.prepare("SELECT b.id,b.starts_at,b.ends_at,b.status,s.name service_name,sp.name specialist_name FROM bookings b JOIN customers c ON c.id=b.customer_id JOIN services s ON s.id=b.service_id JOIN specialists sp ON sp.id=b.specialist_id WHERE b.organization_id=? AND c.telegram_id=? ORDER BY b.starts_at DESC LIMIT 50").bind(org.id,String(user.id)).all();
    return json({ok:true,bookings:rows.results});
  }
  if (request.method === "POST" && path.endsWith("/cancel")) {
    const bookingId=path.split("/")[1];
    const user=await telegramUser(request,env);
    if (!user?.id || !bookingId) return bad("Не удалось подтвердить пользователя",401);
    const result=await env.DB.prepare("UPDATE bookings SET status='cancelled',updated_at=datetime('now') WHERE id=? AND organization_id=? AND status IN ('pending','confirmed') AND customer_id IN (SELECT id FROM customers WHERE organization_id=? AND telegram_id=?)").bind(bookingId,org.id,org.id,String(user.id)).run();
    if (!result.meta.changes) return bad("Запись не найдена или уже отменена",404);
    await env.DB.prepare("UPDATE notification_jobs SET status='cancelled' WHERE booking_id=? AND kind LIKE 'reminder_%' AND status='pending'").bind(bookingId).run();
    return json({ok:true});
  }
  if (path.startsWith("admin/")) {
    const token=request.headers.get("authorization") || "";
    let allowed=!!env.ADMIN_API_TOKEN && token === "Bearer "+env.ADMIN_API_TOKEN && org.slug === (env.DEFAULT_ORGANIZATION || "demo");
    if (!allowed) {
      const actor=await telegramUser(request,env);
      if (actor?.id) {
        const member=await env.DB.prepare("SELECT role FROM admins WHERE organization_id=? AND telegram_id=?").bind(org.id,String(actor.id)).first();
        allowed=!!member;
      }
    }
    if (!allowed) return bad("Доступ запрещён: подключите Telegram владельца",403);
    const adminPath=path.slice(6);
    if (request.method==="POST" && adminPath==="telegram-connect") {
      const raw=[...crypto.getRandomValues(new Uint8Array(24))].map(b=>b.toString(16).padStart(2,"0")).join("");
      const tokenHash=await sha256Hex(raw);
      await env.DB.prepare("INSERT INTO owner_connect_tokens (token_hash,organization_id,expires_at) VALUES (?,?,datetime('now','+15 minutes'))").bind(tokenHash,org.id).run();
      const me=await telegramCall(env,"getMe",{});
      return json({ok:true,link:"https://t.me/"+me.result.username+"?start=owner_"+raw});
    }
    if (request.method==="GET" && adminPath==="telegram-check") {
      try {
        const me=await telegramCall(env,"getMe",{});
        const hook=await telegramCall(env,"getWebhookInfo",{});
        return json({ok:true,bot:{id:me.result.id,username:me.result.username},webhook:{url:hook.result.url||"",has_custom_certificate:!!hook.result.has_custom_certificate,pending_update_count:hook.result.pending_update_count||0,last_error_date:hook.result.last_error_date||null,last_error_message:hook.result.last_error_message||null}});
      } catch (error) {
        return json({ok:false,error:"Telegram API rejected BOT_TOKEN or is unavailable",detail:String(error).slice(0,240)},502);
      }
    }
    if (request.method==="GET" && adminPath==="customers") {
      const rows=await env.DB.prepare("SELECT c.id,c.first_name,c.last_name,c.username,c.phone,c.telegram_id,c.created_at,COUNT(b.id) booking_count,MAX(b.starts_at) last_booking FROM customers c LEFT JOIN bookings b ON b.customer_id=c.id AND b.organization_id=c.organization_id WHERE c.organization_id=? GROUP BY c.id ORDER BY last_booking DESC LIMIT 300").bind(org.id).all();
      return json({ok:true,customers:rows.results});
    }
    if (request.method==="GET" && adminPath==="breaks") {
      const rows=await env.DB.prepare("SELECT b.id,b.specialist_id,b.weekday,b.break_date,b.start_time,b.end_time,sp.name specialist_name FROM schedule_breaks b LEFT JOIN specialists sp ON sp.id=b.specialist_id WHERE b.organization_id=? ORDER BY b.weekday,b.break_date,b.start_time LIMIT 300").bind(org.id).all();
      return json({ok:true,breaks:rows.results});
    }
    if (request.method==="POST" && adminPath==="breaks") {
      const body=await request.json().catch(()=>null);
      if(!body||!Number.isInteger(Number(body.weekday))||Number(body.weekday)<0||Number(body.weekday)>6||!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.start_time||"")||!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.end_time||"")||body.start_time>=body.end_time)return bad("Проверьте день и время перерыва");
      const specialistId=body.specialist_id||null;
      if(specialistId){const sp=await env.DB.prepare("SELECT id FROM specialists WHERE id=? AND organization_id=?").bind(specialistId,org.id).first();if(!sp)return bad("Специалист не найден",404);}
      const breakId=id();
      await env.DB.prepare("INSERT INTO schedule_breaks (id,organization_id,specialist_id,weekday,start_time,end_time) VALUES (?,?,?,?,?,?)").bind(breakId,org.id,specialistId,Number(body.weekday),body.start_time,body.end_time).run();
      await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id,details_json) VALUES (?,'create','schedule_break',?,?)").bind(org.id,breakId,JSON.stringify(body)).run();
      return json({ok:true,id:breakId},201);
    }
    if (request.method==="DELETE" && /^breaks\/[a-zA-Z0-9_-]+$/.test(adminPath)) {
      const breakId=adminPath.split("/")[1];
      const result=await env.DB.prepare("DELETE FROM schedule_breaks WHERE id=? AND organization_id=?").bind(breakId,org.id).run();
      if(!result.meta.changes)return bad("Перерыв не найден",404);
      return json({ok:true});
    }
    if (request.method==="GET" && adminPath==="exceptions") {
      const rows=await env.DB.prepare("SELECT e.id,e.specialist_id,e.exception_date,e.start_time,e.end_time,e.is_day_off,e.reason,sp.name specialist_name FROM schedule_exceptions e LEFT JOIN specialists sp ON sp.id=e.specialist_id WHERE e.organization_id=? AND e.exception_date>=date('now','-1 day') ORDER BY e.exception_date LIMIT 180").bind(org.id).all();
      return json({ok:true,exceptions:rows.results});
    }
    if (request.method==="POST" && adminPath==="exceptions") {
      const body=await request.json().catch(()=>null);
      if(!body||!validDate(body.exception_date)||(!body.specialist_id&&!body.all_specialists))return bad("Укажите дату и специалиста");
      const specialistId=body.all_specialists?null:body.specialist_id;
      if(specialistId){const sp=await env.DB.prepare("SELECT id FROM specialists WHERE id=? AND organization_id=?").bind(specialistId,org.id).first();if(!sp)return bad("Специалист не найден",404);}
      const dayOff=body.is_day_off?1:0;
      if(!dayOff&&(!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.start_time||"")||!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.end_time||"")||body.start_time>=body.end_time))return bad("Проверьте время исключения");
      const exceptionId=id();
      await env.DB.prepare("INSERT INTO schedule_exceptions (id,organization_id,specialist_id,exception_date,start_time,end_time,is_day_off,reason) VALUES (?,?,?,?,?,?,?,?)").bind(exceptionId,org.id,specialistId,body.exception_date,dayOff?null:body.start_time,dayOff?null:body.end_time,dayOff,String(body.reason||"").slice(0,160)).run();
      await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id,details_json) VALUES (?,'create','schedule_exception',?,?)").bind(org.id,exceptionId,JSON.stringify(body)).run();
      return json({ok:true,id:exceptionId},201);
    }
    if (request.method==="DELETE" && /^exceptions\/[a-zA-Z0-9_-]+$/.test(adminPath)) {
      const exceptionId=adminPath.split("/")[1];
      const result=await env.DB.prepare("DELETE FROM schedule_exceptions WHERE id=? AND organization_id=?").bind(exceptionId,org.id).run();
      if(!result.meta.changes)return bad("Исключение не найдено",404);
      return json({ok:true});
    }
    if (request.method==="GET" && adminPath==="schedule") {
      const specialistId=url.searchParams.get("specialist_id");
      if(!specialistId)return bad("Выберите специалиста");
      const specialist=await env.DB.prepare("SELECT id FROM specialists WHERE id=? AND organization_id=?").bind(specialistId,org.id).first();
      if(!specialist)return bad("Специалист не найден",404);
      const rows=await env.DB.prepare("SELECT weekday,start_time,end_time,is_day_off FROM working_hours WHERE organization_id=? AND specialist_id=? ORDER BY weekday").bind(org.id,specialistId).all();
      return json({ok:true,schedule:rows.results});
    }
    if (request.method==="PUT" && adminPath==="schedule") {
      const body=await request.json().catch(()=>null), specialistId=body?.specialist_id, days=body?.days;
      if(!specialistId||!Array.isArray(days)||days.length!==7)return bad("Передайте график на все 7 дней");
      const specialist=await env.DB.prepare("SELECT id FROM specialists WHERE id=? AND organization_id=?").bind(specialistId,org.id).first();
      if(!specialist)return bad("Специалист не найден",404);
      const seen=new Set();
      for(const day of days){if(!Number.isInteger(day.weekday)||day.weekday<0||day.weekday>6||seen.has(day.weekday)||![0,1].includes(Number(day.is_day_off)))return bad("Проверьте дни графика");seen.add(day.weekday);if(!day.is_day_off&&(!/^([01]\d|2[0-3]):[0-5]\d$/.test(day.start_time||"")||!/^([01]\d|2[0-3]):[0-5]\d$/.test(day.end_time||"")||day.start_time>=day.end_time))return bad("Проверьте время работы");}
      const statements=[env.DB.prepare("DELETE FROM working_hours WHERE organization_id=? AND specialist_id=?").bind(org.id,specialistId)];
      for(const day of days)statements.push(env.DB.prepare("INSERT INTO working_hours (organization_id,specialist_id,weekday,start_time,end_time,is_day_off) VALUES (?,?,?,?,?,?)").bind(org.id,specialistId,day.weekday,day.start_time||"10:00",day.end_time||"19:00",Number(day.is_day_off)));
      statements.push(env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id,details_json) VALUES (?,'update','schedule',?,?)").bind(org.id,specialistId,JSON.stringify({days})));
      await env.DB.batch(statements);
      return json({ok:true});
    }
    if (request.method==="GET" && adminPath==="bookings") {
      const rows=await env.DB.prepare("SELECT b.id,b.starts_at,b.ends_at,b.status,b.price_minor,c.first_name,c.last_name,c.username,c.phone,s.name service_name,sp.name specialist_name FROM bookings b JOIN customers c ON c.id=b.customer_id JOIN services s ON s.id=b.service_id JOIN specialists sp ON sp.id=b.specialist_id WHERE b.organization_id=? ORDER BY b.starts_at DESC LIMIT 200").bind(org.id).all();
      return json({ok:true,bookings:rows.results});
    }
    if (request.method==="GET" && adminPath==="services") {
      const rows=await env.DB.prepare("SELECT id,name,description,duration_minutes,price_minor,is_active FROM services WHERE organization_id=? ORDER BY sort_order,name").bind(org.id).all();
      return json({ok:true,services:rows.results});
    }
    if (request.method==="GET" && adminPath==="specialists") {
      const rows=await env.DB.prepare("SELECT id,name,bio,is_active FROM specialists WHERE organization_id=? ORDER BY sort_order,name").bind(org.id).all();
      return json({ok:true,specialists:rows.results});
    }
    if (request.method==="PATCH" && /^services\/[a-zA-Z0-9_-]+$/.test(adminPath)) {
      const serviceId=adminPath.split("/")[1],body=await request.json().catch(()=>null);
      if(!body)return bad("Передайте данные услуги");
      const current=await env.DB.prepare("SELECT id FROM services WHERE id=? AND organization_id=?").bind(serviceId,org.id).first();
      if(!current)return bad("Услуга не найдена",404);
      if(body.name!==undefined&&(!String(body.name).trim()||String(body.name).length>100))return bad("Проверьте название");
      if(body.duration_minutes!==undefined&&(!Number.isInteger(body.duration_minutes)||body.duration_minutes<5||body.duration_minutes>1440))return bad("Проверьте длительность");
      if(body.price_minor!==undefined&&(!Number.isInteger(body.price_minor)||body.price_minor<0||body.price_minor>100000000))return bad("Проверьте цену");
      await env.DB.prepare("UPDATE services SET name=COALESCE(?,name),duration_minutes=COALESCE(?,duration_minutes),price_minor=COALESCE(?,price_minor),is_active=COALESCE(?,is_active),description=COALESCE(?,description) WHERE id=? AND organization_id=?").bind(body.name===undefined?null:String(body.name).trim(),body.duration_minutes??null,body.price_minor??null,body.is_active===undefined?null:(body.is_active?1:0),body.description===undefined?null:body.description,serviceId,org.id).run();
      await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id,details_json) VALUES (?,'update','service',?,?)").bind(org.id,serviceId,JSON.stringify(body)).run();
      return json({ok:true});
    }
    if (request.method==="PATCH" && /^specialists\/[a-zA-Z0-9_-]+$/.test(adminPath)) {
      const specialistId=adminPath.split("/")[1],body=await request.json().catch(()=>null);
      if(!body)return bad("Передайте данные специалиста");
      const current=await env.DB.prepare("SELECT id FROM specialists WHERE id=? AND organization_id=?").bind(specialistId,org.id).first();
      if(!current)return bad("Специалист не найден",404);
      if(body.name!==undefined&&(!String(body.name).trim()||String(body.name).length>100))return bad("Проверьте имя");
      if(body.bio!==undefined&&String(body.bio).length>300)return bad("Описание слишком длинное");
      await env.DB.prepare("UPDATE specialists SET name=COALESCE(?,name),bio=COALESCE(?,bio),is_active=COALESCE(?,is_active) WHERE id=? AND organization_id=?").bind(body.name===undefined?null:String(body.name).trim(),body.bio===undefined?null:body.bio,body.is_active===undefined?null:(body.is_active?1:0),specialistId,org.id).run();
      await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id,details_json) VALUES (?,'update','specialist',?,?)").bind(org.id,specialistId,JSON.stringify(body)).run();
      return json({ok:true});
    }
    if (request.method==="POST" && adminPath==="services") {
      const body=await request.json().catch(()=>null);
      if (!body || typeof body.name!=="string" || !body.name.trim() || body.name.length>100 || !Number.isInteger(body.duration_minutes) || body.duration_minutes<5 || body.duration_minutes>1440 || !Number.isInteger(body.price_minor) || body.price_minor<0 || body.price_minor>100000000) return bad("Проверьте название, длительность и цену");
      const serviceId=id();
      await env.DB.prepare("INSERT INTO services (id,organization_id,name,duration_minutes,price_minor) VALUES (?,?,?,?,?)").bind(serviceId,org.id,body.name.trim(),body.duration_minutes,body.price_minor).run();
      const active=await env.DB.prepare("SELECT id FROM specialists WHERE organization_id=? AND is_active=1").bind(org.id).all();
      if (active.results.length) await env.DB.batch(active.results.map(x=>env.DB.prepare("INSERT OR IGNORE INTO specialist_services (specialist_id,service_id) VALUES (?,?)").bind(x.id,serviceId)));
      await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id) VALUES (?,'create','service',?)").bind(org.id,serviceId).run();
      return json({ok:true,id:serviceId},201);
    }
    if (request.method==="POST" && adminPath==="specialists") {
      const body=await request.json().catch(()=>null);
      if (!body || typeof body.name!=="string" || !body.name.trim() || body.name.length>100 || (body.bio && body.bio.length>300)) return bad("Проверьте имя и описание специалиста");
      const specialistId=id();
      await env.DB.prepare("INSERT INTO specialists (id,organization_id,name,bio) VALUES (?,?,?,?)").bind(specialistId,org.id,body.name.trim(),body.bio||null).run();
      const active=await env.DB.prepare("SELECT id FROM services WHERE organization_id=? AND is_active=1").bind(org.id).all();
      if (active.results.length) await env.DB.batch(active.results.map(x=>env.DB.prepare("INSERT OR IGNORE INTO specialist_services (specialist_id,service_id) VALUES (?,?)").bind(specialistId,x.id)));
      const hours=[];
      for (let weekday=1;weekday<=6;weekday++) hours.push(env.DB.prepare("INSERT INTO working_hours (organization_id,specialist_id,weekday,start_time,end_time,is_day_off) VALUES (?,?,?,'10:00','19:00',0)").bind(org.id,specialistId,weekday));
      hours.push(env.DB.prepare("INSERT INTO working_hours (organization_id,specialist_id,weekday,start_time,end_time,is_day_off) VALUES (?,?,0,'10:00','19:00',1)").bind(org.id,specialistId));
      await env.DB.batch(hours);
      await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id) VALUES (?,'create','specialist',?)").bind(org.id,specialistId).run();
      return json({ok:true,id:specialistId},201);
    }
    if (request.method==="PATCH" && /^bookings\/[a-zA-Z0-9_-]+\/status$/.test(adminPath)) {
      const bookingId=adminPath.split("/")[1], body=await request.json().catch(()=>null);
      if (!body || !["confirmed","completed","cancelled","no_show"].includes(body.status)) return bad("Недопустимый статус");
      const result=await env.DB.prepare("UPDATE bookings SET status=?,updated_at=datetime('now') WHERE id=? AND organization_id=?").bind(body.status,bookingId,org.id).run();
      if (!result.meta.changes) return bad("Запись не найдена",404);
      if (body.status==="cancelled") await env.DB.prepare("UPDATE notification_jobs SET status='cancelled' WHERE booking_id=? AND kind LIKE 'reminder_%' AND status='pending'").bind(bookingId).run();
      await env.DB.prepare("INSERT INTO audit_log (organization_id,action,entity_type,entity_id,details_json) VALUES (?,'status','booking',?,?)").bind(org.id,bookingId,JSON.stringify({status:body.status})).run();
      return json({ok:true});
    }
    return bad("Неизвестный административный метод",404);
  }
  return bad("Маршрут не найден",404);
}
async function telegramCall(env, method, body) {
  if (!env.BOT_TOKEN) return;
  const response=await fetch("https://api.telegram.org/bot"+env.BOT_TOKEN+"/"+method,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  const result=await response.json().catch(()=>({ok:false,description:"Invalid Telegram response"}));
  if (!response.ok || !result.ok) throw new Error(result.description || "Telegram API request failed");
  return result;
}
async function webhook(request, env) {
  if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) return json({ok:false,error:"Bot secrets are not configured"},503);
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return bad("Forbidden",403);
  const update=await request.json().catch(()=>null);
  const message=update?.message;
  if (!message?.chat?.id) return json({ok:true});
  const chatId=message.chat.id;
  const text=message.text || "";
  const appUrl=(env.PUBLIC_APP_URL || "https://kyro-booking.diniabariev.workers.dev")+"/"+(env.DEFAULT_ORGANIZATION || "demo");
  if (text.startsWith("/start owner_")) {
    const raw=text.split(/\s+/)[1]?.replace(/^owner_/,"") || "";
    if (!/^[a-f0-9]{48}$/.test(raw)) {
      await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Ссылка подключения некорректна или устарела. Попросите администратора создать новую."});
      return json({ok:true});
    }
    const tokenHash=await sha256Hex(raw);
    const link=await env.DB.prepare("SELECT organization_id FROM owner_connect_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>datetime('now')").bind(tokenHash).first();
    if (!link) {
      await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Ссылка подключения уже использована или истекла. Создайте новую в панели KYRO."});
      return json({ok:true});
    }
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO admins (organization_id,telegram_id,role) VALUES (?,?,'owner')").bind(link.organization_id,String(chatId)),
      env.DB.prepare("UPDATE owner_connect_tokens SET used_at=datetime('now') WHERE token_hash=? AND used_at IS NULL").bind(tokenHash)
    ]);
    const orgRow=await env.DB.prepare("SELECT slug,name FROM organizations WHERE id=?").bind(link.organization_id).first();
    const adminUrl=(env.PUBLIC_APP_URL || "https://kyro-booking.diniabariev.workers.dev")+"/"+orgRow.slug+"/admin";
    await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Telegram подключён к "+orgRow.name+". Теперь сюда будут приходить уведомления о новых записях.",reply_markup:{inline_keyboard:[[{text:"Открыть панель бизнеса",web_app:{url:adminUrl}}]]}});
    return json({ok:true});
  }
  if (text.startsWith("/admin")) {
    if (message.chat.type !== "private" || !message.from?.id) {
      await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Откройте личный чат с ботом и отправьте /admin."});
      return json({ok:true});
    }
    const owned=await env.DB.prepare("SELECT o.slug,o.name FROM admins a JOIN organizations o ON o.id=a.organization_id WHERE a.telegram_id=? AND a.role IN ('owner','admin') AND o.is_active=1 ORDER BY o.name").bind(String(message.from.id)).all();
    if (!owned.results.length) {
      await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Ваш Telegram ещё не подключён к панели бизнеса. Откройте ссылку подключения, созданную в панели KYRO BOOKING, и нажмите Start."});
      return json({ok:true});
    }
    for (const organization of owned.results) {
      const adminUrl=(env.PUBLIC_APP_URL || "https://kyro-booking.diniabariev.workers.dev")+"/"+organization.slug+"/admin";
      await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Панель управления · "+organization.name,reply_markup:{inline_keyboard:[[{text:"Открыть панель бизнеса",web_app:{url:adminUrl}}]]}});
    }
  } else if (text.trim().split(/\s+/)[0].split("@")[0] === "/bookings") {
    await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Ваши записи находятся в личном кабинете. Откройте список ниже — там можно посмотреть детали и отменить будущую запись.",reply_markup:{inline_keyboard:[[{text:"Мои записи",web_app:{url:appUrl+"?view=bookings"}}]]}});
  } else if (text.startsWith("/start")) {
    await telegramCall(env,"sendMessage",{chat_id:chatId,text:"KYRO BOOKING\\n\\nЗаписывайтесь онлайн — выберите услугу, специалиста и удобное время. Все свободные слоты актуальны.",reply_markup:{inline_keyboard:[[{text:"Открыть запись",web_app:{url:appUrl}}]]}});
  } else {
    await telegramCall(env,"sendMessage",{chat_id:chatId,text:"Чтобы записаться или посмотреть свои визиты, нажмите кнопку ниже.",reply_markup:{inline_keyboard:[[{text:"Открыть запись",web_app:{url:appUrl}}]]}});
  }
  return json({ok:true});
}
export default {
  async fetch(request, env) {
    try {
      if (request.method==="OPTIONS") return cors(new Response(null,{status:204}),request);
      const url=new URL(request.url);
      const pathParts=url.pathname.split("/").filter(Boolean);
      let response;
      if (url.pathname==="/telegram/status" && request.method==="GET") {
        try {
          if (!env.BOT_TOKEN) return json({ok:false,stage:"config",message:"BOT_TOKEN отсутствует в Worker"},503);
          if (!env.WEBHOOK_SECRET) return json({ok:false,stage:"config",message:"WEBHOOK_SECRET отсутствует в Worker"},503);
          const me=await telegramCall(env,"getMe",{});
          const hook=await telegramCall(env,"getWebhookInfo",{});
          const expected="https://kyro-booking.diniabariev.workers.dev/telegram/webhook";
          return json({ok:true,bot_username:me.result?.username||null,bot_id:me.result?.id||null,webhook_configured:hook.result?.url===expected,pending_updates:hook.result?.pending_update_count||0,last_error:hook.result?.last_error_message||null,last_error_date:hook.result?.last_error_date||null});
        } catch(error) {
          return json({ok:false,stage:"telegram_auth_or_api",message:String(error).slice(0,300)},502);
        }
      }
      if (url.pathname==="/" && request.method==="GET") response=new Response(portfolioHtml(),{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
      else if (url.pathname==="/health") response=json({ok:true,service:"KYRO BOOKING",version:"0.1.0"});
      else if (pathParts.length === 2 && pathParts[1] === "admin" && /^[a-z0-9-]+$/.test(pathParts[0])) response=new Response(adminHtml(pathParts[0]),{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
      else if (pathParts.length === 1 && /^[a-z0-9-]+$/.test(pathParts[0])) response=new Response(appHtml(pathParts[0]),{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
      else if (url.pathname==="/telegram/webhook" && request.method==="POST") response=await webhook(request,env);
      else if (url.pathname.startsWith("/api/")) {
        const parts=url.pathname.split("/");
        const slug=parts[2];
        response=await handleApi(request,env,url,slug);
      } else response=bad("Not found",404);
      return cors(response,request);
    } catch (error) {
      console.error("KYRO BOOKING request failed",error);
      return json({ok:false,error:"Внутренняя ошибка сервера"},500);
    }
  },
  async scheduled(event,env,ctx) {
    if (env.BOT_TOKEN && env.WEBHOOK_SECRET) {
      try {
        const target="https://kyro-booking.diniabariev.workers.dev/telegram/webhook";
        const info=await telegramCall(env,"getWebhookInfo",{});
        if (info.result?.url !== target) await telegramCall(env,"setWebhook",{url:target,secret_token:env.WEBHOOK_SECRET,allowed_updates:["message"]});
        await telegramCall(env,"setChatMenuButton",{menu_button:{type:"web_app",text:"Записаться",web_app:{url:(env.PUBLIC_APP_URL || "https://kyro-booking.diniabariev.workers.dev")+"/"+(env.DEFAULT_ORGANIZATION || "demo")}}});
        await telegramCall(env,"setMyCommands",{commands:[{command:"start",description:"Открыть онлайн-запись"},{command:"bookings",description:"Мои записи"}]});
      } catch (error) {
        console.error("Telegram webhook registration failed",error);
      }
    }
    const ownerDue=await env.DB.prepare("SELECT n.id,n.recipient_telegram_id,b.starts_at,b.price_minor,c.first_name,c.last_name,c.username,s.name service_name,sp.name specialist_name,o.name organization_name,o.slug FROM owner_notification_jobs n JOIN bookings b ON b.id=n.booking_id JOIN customers c ON c.id=b.customer_id JOIN services s ON s.id=b.service_id JOIN specialists sp ON sp.id=b.specialist_id JOIN organizations o ON o.id=n.organization_id WHERE n.status='pending' AND n.scheduled_at<=datetime('now') ORDER BY n.scheduled_at LIMIT 100").all();
    for (const job of ownerDue.results || []) {
      try {
        const client=[job.first_name,job.last_name].filter(Boolean).join(" ") || job.username || "Клиент";
        const message="НОВАЯ ЗАПИСЬ · "+job.organization_name+"\n\n"+job.service_name+"\nСпециалист: "+job.specialist_name+"\nДата и время: "+job.starts_at.replace("T"," ").slice(0,16)+"\nКлиент: "+client+"\nСтоимость: "+(job.price_minor/100).toLocaleString("ru-RU")+" ₽";
        const adminUrl=(env.PUBLIC_APP_URL || "https://kyro-booking.diniabariev.workers.dev")+"/"+job.slug+"/admin";
        await telegramCall(env,"sendMessage",{chat_id:job.recipient_telegram_id,text:message,reply_markup:{inline_keyboard:[[{text:"Открыть панель бизнеса",web_app:{url:adminUrl}}]]}});
        await env.DB.prepare("UPDATE owner_notification_jobs SET status='sent',sent_at=datetime('now'),attempts=attempts+1 WHERE id=?").bind(job.id).run();
      } catch(e) {
        await env.DB.prepare("UPDATE owner_notification_jobs SET attempts=attempts+1,last_error=? WHERE id=?").bind(String(e).slice(0,500),job.id).run();
      }
    }
    const due=await env.DB.prepare("SELECT n.id,n.kind,b.starts_at,b.ends_at,b.status AS booking_status,c.telegram_id,o.slug FROM notification_jobs n JOIN bookings b ON b.id=n.booking_id JOIN customers c ON c.id=b.customer_id JOIN organizations o ON o.id=n.organization_id WHERE n.status='pending' AND n.scheduled_at<=datetime('now') ORDER BY n.scheduled_at LIMIT 100").all();
    for (const job of due.results || []) {
      if (job.booking_status!=="confirmed" && job.kind!=="cancellation") {
        await env.DB.prepare("UPDATE notification_jobs SET status='cancelled' WHERE id=?").bind(job.id).run();
        continue;
      }
      const text=job.kind==="reminder_24h"?"Напоминаем: ваша запись уже завтра.":job.kind==="reminder_2h"?"Напоминаем: до вашей записи осталось 2 часа.":job.kind==="cancellation"?"Ваша запись отменена.":"Ваша запись подтверждена.";
      try {
        await telegramCall(env,"sendMessage",{chat_id:job.telegram_id,text:text+"\nВремя: "+job.starts_at.replace("T"," ").slice(0,16)});
        await env.DB.prepare("UPDATE notification_jobs SET status='sent',sent_at=datetime('now'),attempts=attempts+1 WHERE id=?").bind(job.id).run();
      } catch (e) {
        await env.DB.prepare("UPDATE notification_jobs SET attempts=attempts+1,last_error=? WHERE id=?").bind(String(e).slice(0,500),job.id).run();
      }
    }
  }
};
