/**
 * Little Party Studio — Cloudflare Worker.
 *
 * 1. Приймає заявки з сайту і пересилає їх у Telegram.
 *    Кожна заявка спершу зберігається в KV. Якщо Telegram не відповів,
 *    заявка лишається в черзі й дошлеться кроном (кожні 5 хвилин).
 * 2. Telegram-бот для власниці: надсилаєш фото з ціною — набір або фігура
 *    з'являється на сайті. Сайт бере їх з GET /items, фото — з GET /img/<id>.
 *
 * Секрети (Cloudflare → Worker → Settings → Variables and Secrets):
 *   TELEGRAM_TOKEN   — токен бота від @BotFather                 (Secret)
 *   CHAT_ID          — куди слати заявки, якщо групу не підключено (Secret)
 *                      Групу підключає адмін командою /orders_here у самій групі
 *   WEBHOOK_SECRET   — випадковий рядок для вебхука Telegram       (Secret)
 *   ADMIN_CODE       — код, за яким новий адмін підключається до бота (Secret)
 *   ALLOWED_ORIGINS  — домени сайту через кому                     (Text, у wrangler.toml)
 * Сховище KV з назвою SHOP (binding у wrangler.toml).
 * У коді й у репозиторії токенів, chat id і кодів немає і бути не повинно.
 */

const MAX_BODY = 8 * 1024; // байт
const DELIVERY = ["Доставка по Троєщині", "Доставка за межі Троєщини", "Самовивіз"];
const CONTACT = ["Подзвонити", "Написати в Telegram", "Написати у Viber"];
const ORDER_TTL = 60 * 60 * 24 * 90; // резервні копії заявок зберігаємо 90 днів

// Вкладки готових наборів — ті самі id, що й у data.js (SHOP.categories)
const SET_TABS = [
  ["first", "На 1 рік"],
  ["boys", "Для хлопчиків"],
  ["girls", "Для дівчаток"],
  ["newborn", "На виписку"],
  ["her", "Для неї"],
  ["him", "Для нього"],
  ["age3", "На 3 роки"],
  ["age9", "На 9 років"],
  ["age10", "На 10 років"],
  ["football", "Футбол"],
  ["box", "Коробка-сюрприз"],
  ["gender", "Гендер-паті"],
];
// Розділи фігур — ті самі id, що й у data.js (SHOP.colors.figures.groups)
const FIG_GROUPS = [
  ["transport", "Транспорт"],
  ["animals", "Тварини"],
  ["cartoons", "Мультики та ігри"],
  ["newborn", "На виписку"],
  ["bows", "Банти й метелики"],
  ["party", "Свято"],
  ["adult", "Для дорослих 18+"],
];
const label = (list, id) => (list.find((x) => x[0] === id) || [, id])[1];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    const json = (status, body, extra = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...cors.headers, ...extra },
      });

    if (request.method === "OPTIONS") return new Response(null, { status: cors.ok ? 204 : 403, headers: cors.headers });

    // Telegram → бот
    if (url.pathname === "/tg") {
      if (request.method !== "POST" || !env.WEBHOOK_SECRET) return new Response("no", { status: 404 });
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("no", { status: 403 });
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("ok");
      }
      try {
        await handleUpdate(update, env);
      } catch (err) {
        console.error("bot error", err && err.stack);
      }
      return new Response("ok"); // Telegram має отримати 200, інакше повторюватиме
    }

    // Один раз після деплою: підключити вебхук і меню команд
    if (url.pathname === "/setup") {
      if (!env.WEBHOOK_SECRET || url.searchParams.get("key") !== env.WEBHOOK_SECRET) return new Response("no", { status: 403 });
      const hook = await tg(env, "setWebhook", {
        url: `${url.origin}/tg`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
      });
      await tg(env, "setMyCommands", {
        commands: [
          { command: "list", description: "Що додано через бота" },
          { command: "orders", description: "Останні заявки з сайту" },
          { command: "cancel", description: "Скасувати поточне додавання" },
          { command: "help", description: "Як користуватися" },
        ],
      });
      const me = await tg(env, "getMe", {});
      return json(200, { webhook: hook, bot: me && me.result && me.result.username });
    }

    // Сайт → список доданого через бота
    if (url.pathname === "/items" && request.method === "GET") {
      const items = (await env.SHOP.get("items", "json")) || [];
      const base = url.origin;
      const sets = [];
      const figures = [];
      for (const it of items) {
        const src = `${base}/img/${it.id}.jpg`;
        if (it.type === "set") sets.push({ id: it.id, title: it.name, image: src, categories: it.cats || [], price: it.price });
        else figures.push({ id: it.id, name: it.name, group: it.group, price: it.price, src });
      }
      return json(200, { sets, figures }, { "Cache-Control": "public, max-age=60" });
    }

    // Фото, додані через бота
    const img = url.pathname.match(/^\/img\/([a-z0-9]+)\.jpg$/);
    if (img && request.method === "GET") {
      const cache = caches.default;
      const hit = await cache.match(request);
      if (hit) return hit;
      const data = await env.SHOP.get(`img:${img[1]}`, "arrayBuffer");
      if (!data) return new Response("not found", { status: 404 });
      const res = new Response(data, {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable", "Access-Control-Allow-Origin": "*" },
      });
      ctx.waitUntil(cache.put(request, res.clone()));
      return res;
    }

    // Сайт → заявка
    if (request.method !== "POST") return json(405, { ok: false, error: "method" });
    if (!cors.ok) return json(403, { ok: false, error: "origin" });
    if (!env.TELEGRAM_TOKEN || !env.CHAT_ID) return json(500, { ok: false, error: "config" });

    // Обмеження розміру: і за заголовком, і за фактичним тілом
    const declared = Number(request.headers.get("Content-Length") || 0);
    if (declared > MAX_BODY) return json(413, { ok: false, error: "too_large" });
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY) return json(413, { ok: false, error: "too_large" });

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return json(400, { ok: false, error: "json" });
    }

    // Пастка для ботів: людина це поле не бачить і не заповнює
    if (data && typeof data.website === "string" && data.website.trim()) return json(200, { ok: true });

    const order = validate(data);
    if (!order.ok) return json(422, { ok: false, error: order.error });

    const id = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const text = format(order.value);
    // Спершу резервна копія: навіть якщо Telegram зараз недоступний, заявка не загубиться
    let saved = false;
    try {
      await env.SHOP.put(`order:${id}`, JSON.stringify({ at: Date.now(), text, order: order.value }), { expirationTtl: ORDER_TTL });
      saved = true;
    } catch (err) {
      console.error("kv save failed", err && err.message);
    }

    const sent = (await sendOrder(env, text)) || (await sendOrder(env, text));
    if (sent) return json(200, { ok: true });
    if (saved) {
      // Telegram не відповів — кладемо в чергу, крон дошле пізніше. Клієнту кажемо, що все гаразд
      await env.SHOP.put(`pending:${id}`, text, { expirationTtl: ORDER_TTL });
      return json(200, { ok: true, queued: true });
    }
    return json(502, { ok: false, error: "telegram" });
  },

  // Кожні 5 хвилин: дослати заявки, які не пішли одразу
  async scheduled(event, env) {
    const list = await env.SHOP.list({ prefix: "pending:" });
    for (const k of list.keys) {
      const text = await env.SHOP.get(k.name);
      if (!text) continue;
      if (await sendOrder(env, `⚠️ <i>Заявка надійшла із затримкою</i>\n\n${text}`)) await env.SHOP.delete(k.name);
    }
  },
};

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  const ok = allowed.includes(origin);
  return {
    ok,
    headers: ok
      ? {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
          Vary: "Origin",
        }
      : { Vary: "Origin" },
  };
}

async function tg(env, method, body) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return await res.json();
  } catch (err) {
    console.error("telegram", method, err && err.message);
    return null;
  }
}

// Куди слати заявки: група, підключена командою /orders_here, інакше CHAT_ID
async function sendOrder(env, text) {
  const send = (chat_id) => tg(env, "sendMessage", { chat_id, text, parse_mode: "HTML", disable_web_page_preview: true });
  let group = null;
  try {
    group = await env.SHOP.get("orderChat");
  } catch {}
  if (group) {
    let r = await send(group);
    const moved = r && r.parameters && r.parameters.migrate_to_chat_id;
    if (moved) {
      // Група стала супергрупою і отримала новий id
      await env.SHOP.put("orderChat", String(moved));
      r = await send(moved);
    }
    if (r && r.ok) return true;
    console.error("order group send failed", r && r.description);
  }
  // Запасний варіант: якщо група недоступна, заявка йде на CHAT_ID, щоб не загубитися
  const r = await send(env.CHAT_ID);
  return !!(r && r.ok);
}

/* ---------------- Заявки ---------------- */

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function validate(d) {
  if (!d || typeof d !== "object") return { ok: false, error: "body" };
  const name = str(d.name, 60);
  const phone = str(d.phone, 30);
  const digits = phone.replace(/\D/g, "");
  const date = str(d.date, 10);
  const time = str(d.time, 20);
  const delivery = str(d.delivery, 40);
  const contact = str(d.contact, 40);
  const tgNick = str(d.tg, 40).replace(/^@/, "");
  const address = str(d.address, 200);
  const comment = str(d.comment, 1000);
  const total = str(d.total, 40);
  const items = Array.isArray(d.items) ? d.items.slice(0, 40).map((i) => str(i, 300)).filter(Boolean) : [];

  if (name.length < 2) return { ok: false, error: "name" };
  if (digits.length < 10 || digits.length > 13) return { ok: false, error: "phone" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: "date" };
  if (time && !/^(\d{2}:\d{2}|будь-який)$/.test(time)) return { ok: false, error: "time" };
  if (!DELIVERY.includes(delivery)) return { ok: false, error: "delivery" };
  if (contact && !CONTACT.includes(contact)) return { ok: false, error: "contact" };
  if (tgNick && !/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(tgNick)) return { ok: false, error: "tg" };
  if (delivery !== "Самовивіз" && address.length < 3) return { ok: false, error: "address" };
  if (!items.length) return { ok: false, error: "items" };

  return { ok: true, value: { name, phone, contact, tg: tgNick, date, time, delivery, address, comment, total, items } };
}

const h = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

// Посилання, щоб одразу відкрити чат з клієнтом
function contactLine(o) {
  const c = h(o.contact || "—");
  if (o.contact !== "Написати в Telegram") return c;
  const byPhone = `<a href="https://t.me/+${o.phone.replace(/\D/g, "")}">за номером</a>`;
  return o.tg
    ? `${c} — <a href="https://t.me/${o.tg}">@${h(o.tg)}</a> (або ${byPhone})`
    : `${c} — ${byPhone}, ніку не вказано; якщо не знайдеться — зателефонуйте`;
}

function format(o) {
  const [y, m, d] = o.date.split("-");
  const lines = [
    "🎈 <b>Нова заявка з сайту</b>",
    "",
    "<b>Склад:</b>",
    ...o.items.map((i) => `• ${h(i)}`),
    `<b>Сума:</b> ${h(o.total || "—")}`,
    "",
    `<b>Ім'я:</b> ${h(o.name)}`,
    `<b>Телефон:</b> ${h(o.phone)}`,
    `<b>Зв'язок:</b> ${contactLine(o)}`,
    `<b>Дата:</b> ${d}.${m}.${y}`,
    `<b>Час:</b> ${h(o.time || "будь-який")}`,
    `<b>Отримання:</b> ${h(o.delivery)}`,
    `<b>Адреса:</b> ${h(o.address || "—")}`,
  ];
  if (o.comment) lines.push(`<b>Коментар:</b> ${h(o.comment)}`);
  const text = lines.join("\n");
  return text.length > 3900 ? `${text.slice(0, 3890)}…` : text; // ліміт Telegram — 4096 символів
}

/* ---------------- Бот для власниці ---------------- */

const HELP = [
  "Як додати на сайт новий набір або фігуру:",
  "",
  "1. Надішліть фото (саме як фото, не файлом). У підписі можна одразу написати ціну, наприклад «1200».",
  "2. Оберіть, це набір чи фігура.",
  "3. Оберіть вкладку (для набору можна кілька) і натисніть «Готово».",
  "4. Напишіть ціну, якщо її не було в підписі, і коротку назву.",
  "",
  "Через хвилину набір з'явиться на сайті. Під кожним доданим є кнопки «Змінити ціну» і «Прибрати».",
  "",
  "/list — що додано через бота",
  "/orders — останні заявки з сайту",
  "/orders_here — написати в групі, щоб заявки приходили туди",
  "/cancel — скасувати додавання",
].join("\n");

async function isAdmin(env, chatId) {
  if (String(chatId) === String(env.CHAT_ID)) return true;
  const admins = (await env.SHOP.get("admins", "json")) || [];
  return admins.includes(String(chatId));
}

const say = (env, chatId, text, keyboard) =>
  tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });

const priceOf = (s) => {
  const m = String(s || "").replace(/\s/g, "").match(/\d{2,6}/);
  return m ? Number(m[0]) : null;
};

// Група для заявок: адмін пише в групі /orders_here — і заявки з сайту йдуть туди
async function handleGroup(msg, env) {
  const groupId = String(msg.chat.id);
  if (msg.migrate_to_chat_id) {
    if ((await env.SHOP.get("orderChat")) === groupId) await env.SHOP.put("orderChat", String(msg.migrate_to_chat_id));
    return;
  }
  const cmd = (msg.text || "").trim().split(/\s+/)[0].split("@")[0];
  if (cmd !== "/orders_here" && cmd !== "/orders_stop") return;
  if (!msg.from || !(await isAdmin(env, msg.from.id))) return; // тільки адміни бота
  if (cmd === "/orders_here") {
    await env.SHOP.put("orderChat", groupId);
    return say(env, groupId, "Готово ✅ Тепер заявки з сайту приходитимуть у цю групу.");
  }
  if ((await env.SHOP.get("orderChat")) === groupId) await env.SHOP.delete("orderChat");
  return say(env, groupId, "Заявки більше не надсилаються в цю групу.");
}

async function handleUpdate(u, env) {
  if (u.callback_query) return handleButton(u.callback_query, env);
  const msg = u.message;
  if (!msg || !msg.chat) return;
  if (msg.chat.type === "group" || msg.chat.type === "supergroup") return handleGroup(msg, env);
  if (msg.chat.type !== "private") return;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  // Підключення нового адміна: /start <код>
  if (text.startsWith("/start")) {
    const code = text.split(/\s+/)[1] || "";
    if (env.ADMIN_CODE && code === env.ADMIN_CODE) {
      const admins = (await env.SHOP.get("admins", "json")) || [];
      if (!admins.includes(String(chatId))) admins.push(String(chatId));
      await env.SHOP.put("admins", JSON.stringify(admins));
      return say(env, chatId, `Вітаю! Тепер ви можете додавати набори і фігури на сайт 🎈\n\n${HELP}`);
    }
    if (await isAdmin(env, chatId)) return say(env, chatId, HELP);
    return say(env, chatId, "Це службовий бот студії Little Party. Замовити кульки можна на сайті 🎈");
  }
  if (!(await isAdmin(env, chatId))) return; // чужим не відповідаємо

  const dKey = `draft:${chatId}`;
  const draft = (await env.SHOP.get(dKey, "json")) || null;

  if (text === "/help") return say(env, chatId, HELP);
  if (text === "/cancel") {
    await env.SHOP.delete(dKey);
    return say(env, chatId, "Скасовано.");
  }
  if (text === "/list") return sendList(env, chatId);
  if (text === "/orders") return sendOrders(env, chatId);

  // Нове фото — починаємо додавання
  if (msg.photo && msg.photo.length) {
    const sizes = msg.photo.slice().sort((a, b) => a.width * a.height - b.width * b.height);
    const best = sizes.filter((p) => Math.max(p.width, p.height) <= 1280).pop() || sizes[sizes.length - 1];
    const caption = (msg.caption || "").trim();
    const price = priceOf(caption);
    const name = caption.replace(/\d[\d\s]*(грн|₴)?/gi, "").replace(/\s+/g, " ").trim();
    const d = { step: "type", file: best.file_id, price, name: name.length >= 3 ? name.slice(0, 80) : "", cats: [] };
    await env.SHOP.put(dKey, JSON.stringify(d), { expirationTtl: 86400 });
    return say(env, chatId, "Що це?", [
      [
        { text: "🎈 Набір", callback_data: "t:set" },
        { text: "🦄 Фігура", callback_data: "t:figure" },
      ],
    ]);
  }
  if (msg.document && /^image\//.test(msg.document.mime_type || "")) {
    return say(env, chatId, "Надішліть, будь ласка, як фото, а не файлом (у Telegram при відправці зніміть галочку «Без стиснення»).");
  }

  // Зміна ціни вже доданого
  if (draft && draft.step === "edit") {
    const p = priceOf(text);
    if (!p) return say(env, chatId, "Напишіть ціну цифрами, наприклад 1200.");
    const items = (await env.SHOP.get("items", "json")) || [];
    const it = items.find((x) => x.id === draft.id);
    await env.SHOP.delete(dKey);
    if (!it) return say(env, chatId, "Цю позицію вже прибрано.");
    it.price = p;
    await env.SHOP.put("items", JSON.stringify(items));
    return say(env, chatId, `Готово: «${h(it.name)}» тепер ${p} грн. На сайті оновиться за хвилину.`);
  }

  if (draft && draft.step === "price") {
    const p = priceOf(text);
    if (!p) return say(env, chatId, "Напишіть ціну цифрами, наприклад 1200.");
    draft.price = p;
    return next(env, chatId, dKey, draft);
  }
  if (draft && draft.step === "name") {
    if (text.length < 3) return say(env, chatId, "Напишіть коротку назву, хоча б кілька слів.");
    draft.name = text.slice(0, 80);
    return next(env, chatId, dKey, draft);
  }

  return say(env, chatId, "Щоб додати набір чи фігуру, надішліть фото 📷\n\n/help — як користуватися");
}

// Наступний крок додавання: ціна → назва → збереження
async function next(env, chatId, dKey, d) {
  if (!d.price) {
    d.step = "price";
    await env.SHOP.put(dKey, JSON.stringify(d), { expirationTtl: 86400 });
    return say(env, chatId, "Яка ціна? Напишіть цифрами, наприклад 1200.");
  }
  if (!d.name) {
    d.step = "name";
    await env.SHOP.put(dKey, JSON.stringify(d), { expirationTtl: 86400 });
    return say(
      env,
      chatId,
      d.type === "set" ? "Напишіть коротку назву, наприклад «Рожеві кульки з цифрою 5»." : "Напишіть назву фігури, наприклад «Лисичка»."
    );
  }
  await env.SHOP.delete(dKey);
  return save(env, chatId, d);
}

async function save(env, chatId, d) {
  // Забираємо фото з Telegram і кладемо в KV
  const f = await tg(env, "getFile", { file_id: d.file });
  if (!f || !f.ok) return say(env, chatId, "Не вдалося отримати фото. Надішліть його ще раз.");
  const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_TOKEN}/${f.result.file_path}`);
  if (!res.ok) return say(env, chatId, "Не вдалося отримати фото. Надішліть його ще раз.");
  const bytes = await res.arrayBuffer();

  const id = `b${Date.now().toString(36)}`;
  await env.SHOP.put(`img:${id}`, bytes);
  const items = (await env.SHOP.get("items", "json")) || [];
  const it = { id, type: d.type, name: d.name, price: d.price, at: Date.now() };
  if (d.type === "set") it.cats = d.cats;
  else it.group = d.group;
  items.unshift(it);
  await env.SHOP.put("items", JSON.stringify(items));

  const where = d.type === "set" ? d.cats.map((c) => label(SET_TABS, c)).join(", ") || "Всі" : label(FIG_GROUPS, d.group);
  return say(env, chatId, `Додано ✅\n<b>${h(d.name)}</b> — ${d.price} грн\n${d.type === "set" ? "Вкладки" : "Розділ"}: ${h(where)}\n\nНа сайті з'явиться за хвилину.`, itemButtons(id));
}

const itemButtons = (id) => [
  [
    { text: "✏️ Змінити ціну", callback_data: `e:${id}` },
    { text: "🗑 Прибрати", callback_data: `d:${id}` },
  ],
];

function catKeyboard(d) {
  if (d.type === "figure") {
    const rows = [];
    for (let i = 0; i < FIG_GROUPS.length; i += 2)
      rows.push(FIG_GROUPS.slice(i, i + 2).map(([id, t]) => ({ text: t, callback_data: `g:${id}` })));
    return rows;
  }
  const rows = [];
  for (let i = 0; i < SET_TABS.length; i += 2)
    rows.push(SET_TABS.slice(i, i + 2).map(([id, t]) => ({ text: `${d.cats.includes(id) ? "✅ " : ""}${t}`, callback_data: `c:${id}` })));
  rows.push([{ text: "Готово ➡️", callback_data: "c:done" }]);
  return rows;
}

async function handleButton(q, env) {
  const chatId = q.message && q.message.chat && q.message.chat.id;
  const done = (text) => tg(env, "answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text } : {}) });
  if (!chatId || !(await isAdmin(env, chatId))) return done();
  const [kind, val] = String(q.data || "").split(":");
  const dKey = `draft:${chatId}`;
  const d = await env.SHOP.get(dKey, "json");
  const edit = (text, keyboard) =>
    tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: q.message.message_id,
      text,
      parse_mode: "HTML",
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });

  if (kind === "t") {
    if (!d) return done("Надішліть фото ще раз");
    d.type = val === "figure" ? "figure" : "set";
    d.step = "cat";
    await env.SHOP.put(dKey, JSON.stringify(d), { expirationTtl: 86400 });
    await done();
    return edit(d.type === "set" ? "Для якої вкладки? Можна кілька, потім «Готово»." : "Який розділ?", catKeyboard(d));
  }
  if (kind === "c") {
    if (!d || d.type !== "set") return done("Надішліть фото ще раз");
    if (val === "done") {
      await done();
      await edit(`Вкладки: ${h(d.cats.map((c) => label(SET_TABS, c)).join(", ") || "Всі")}`);
      return next(env, chatId, dKey, d);
    }
    d.cats = d.cats.includes(val) ? d.cats.filter((c) => c !== val) : [...d.cats, val];
    await env.SHOP.put(dKey, JSON.stringify(d), { expirationTtl: 86400 });
    await done();
    return tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: catKeyboard(d) } });
  }
  if (kind === "g") {
    if (!d || d.type !== "figure") return done("Надішліть фото ще раз");
    d.group = val;
    await done();
    await edit(`Розділ: ${h(label(FIG_GROUPS, val))}`);
    return next(env, chatId, dKey, d);
  }
  if (kind === "e") {
    await env.SHOP.put(dKey, JSON.stringify({ step: "edit", id: val }), { expirationTtl: 86400 });
    await done();
    return say(env, chatId, "Напишіть нову ціну цифрами.");
  }
  if (kind === "d") {
    await done();
    return say(env, chatId, "Точно прибрати з сайту?", [
      [
        { text: "Так, прибрати", callback_data: `x:${val}` },
        { text: "Ні", callback_data: "n:0" },
      ],
    ]);
  }
  if (kind === "x") {
    const items = (await env.SHOP.get("items", "json")) || [];
    const it = items.find((x) => x.id === val);
    if (it) {
      await env.SHOP.put("items", JSON.stringify(items.filter((x) => x.id !== val)));
      await env.SHOP.delete(`img:${val}`);
    }
    await done();
    return edit(it ? `Прибрано: «${h(it.name)}». З сайту зникне за хвилину.` : "Вже прибрано.");
  }
  if (kind === "n") {
    await done();
    return edit("Добре, залишаємо.");
  }
  return done();
}

async function sendList(env, chatId) {
  const items = (await env.SHOP.get("items", "json")) || [];
  if (!items.length) return say(env, chatId, "Через бота ще нічого не додано. Надішліть фото, щоб додати 📷");
  const shown = items.slice(0, 15);
  const lines = shown.map((it, i) => `${i + 1}. ${it.type === "set" ? "🎈" : "🦄"} ${h(it.name)} — ${it.price} грн`);
  const kb = shown.map((it, i) => [
    { text: `✏️ ${i + 1}`, callback_data: `e:${it.id}` },
    { text: `🗑 ${i + 1}`, callback_data: `d:${it.id}` },
  ]);
  const more = items.length > shown.length ? `\n\n…і ще ${items.length - shown.length}` : "";
  return say(env, chatId, `Додано через бота (нові зверху):\n\n${lines.join("\n")}${more}`, kb);
}

async function sendOrders(env, chatId) {
  const list = await env.SHOP.list({ prefix: "order:" });
  const keys = list.keys.map((k) => k.name).sort().reverse().slice(0, 5);
  if (!keys.length) return say(env, chatId, "Заявок поки немає.");
  for (const k of keys.reverse()) {
    const o = await env.SHOP.get(k, "json");
    if (o) await say(env, chatId, `🗂 <i>${new Date(o.at).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })}</i>\n\n${o.text}`);
  }
}
