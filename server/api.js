// Semua endpoint API. Publik (tanpa data pribadi pelanggan) dan admin (wajib login).
import express from 'express';
import crypto from 'node:crypto';
import { db, transaction, getSettings, setSetting } from './db.js';
import { todayStr, nowIso, isValidDate, isValidTime, addDays, diffDays, eachDay, formatTanggal, jamIndo } from './dates.js';
import { carById, carBySlug, activeUnits, freeUnitsForRange, carAvailability, carsStatusForRange, calendarForCar, blockingBookings } from './availability.js';
import { buildQuote, activeSeasons, seasonPriceFor } from './pricing.js';
import { hashPassword, verifyPassword, createSession, destroySession, currentAdmin, requireAdmin, SESSION_COOKIE, loginAllowed, recordLoginFailure, clearLoginFailures, audit } from './auth.js';
import { seedDemo } from './seed.js';

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const api = express.Router();
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// ---------- util ----------
const clean = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const str = (v) => (typeof v === 'string' ? v.trim() : '');
function normalizePhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  if (!/^62\d{8,13}$/.test(d)) return null;
  return d;
}
const publicCar = (c) => ({
  id: c.id, slug: c.slug, name: c.name, brand: c.brand, transmission: c.transmission, seats: c.seats, fuel: c.fuel,
  price_weekday: c.price_weekday, price_weekend: c.price_weekend, price_24h: c.price_24h,
  photo: c.photo, photos: JSON.parse(c.photos || '[]'), description: c.description, highlights: JSON.parse(c.highlights || '[]'),
});
const rupiah = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
const formatDate = (s) => formatTanggal(s);

function parseRange(body) {
  const pkg = body.package === '24h' ? '24h' : 'daily';
  const start = str(body.start);
  const today = todayStr();
  if (!isValidDate(start)) throw new ApiError(400, 'VALIDATION', 'Tanggal mulai tidak valid.');
  if (start < today) throw new ApiError(400, 'VALIDATION', 'Tanggal mulai tidak boleh sebelum hari ini.');
  let end = str(body.end);
  let time = str(body.pickup_time) || '00:00';
  if (pkg === '24h') {
    end = addDays(start, 1);
    if (!isValidTime(time)) throw new ApiError(400, 'VALIDATION', 'Pilih jam ambil yang valid.');
  } else {
    if (!isValidDate(end)) throw new ApiError(400, 'VALIDATION', 'Tanggal selesai tidak valid.');
    if (end < start) throw new ApiError(400, 'VALIDATION', 'Tanggal selesai sebelum tanggal mulai.');
    if (diffDays(start, end) > 60) throw new ApiError(400, 'VALIDATION', 'Maksimal sewa 60 hari dalam satu booking.');
    time = isValidTime(time) ? time : '00:00';
  }
  return { pkg, start, end, time };
}

function genCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let s = 'ARC-';
    const b = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) s += A[b[i] % A.length];
    if (!db.prepare('SELECT 1 FROM bookings WHERE code = ?').get(s)) return s;
  }
}

function waLink(number, text) {
  const n = String(number || '').replace(/\D/g, '');
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}
function totalLabel(q) {
  if (q.negotiable) {
    if (!q.known_total) return 'Harga menyesuaikan (konfirmasi admin)';
    return `${rupiah(q.known_total)} + harga menyesuaikan untuk ${q.negotiable_days} hari musim liburan`;
  }
  return rupiah(q.total);
}
function waMessage(b, car, q) {
  const daily = b.package === 'daily';
  const lines = [
    'Halo Arjuna Rent Car, saya sudah mengirim booking dari website.',
    '',
    `Kode booking : ${b.code}`,
    `Nama         : ${b.customer_name}`,
    `Mobil        : ${car.name}`,
    `Paket        : ${daily ? `Harian (${b.days} hari)` : '24 Jam Bebas'}`,
    `Tanggal      : ${daily ? `${formatDate(b.start_date)} – ${formatDate(b.end_date)}` : `${formatDate(b.start_date)} ${jamIndo(b.pickup_time)} – ${formatDate(b.end_date)} ${jamIndo(b.pickup_time)}`}`,
    `Jam ambil    : ${jamIndo(b.pickup_time)}`,
    `Total        : ${totalLabel(q)}`,
  ];
  if (b.pickup_location) lines.push(`Lokasi ambil  : ${b.pickup_location}`);
  if (b.return_location) lines.push(`Lokasi antar  : ${b.return_location}`);
  lines.push('', 'Status: Menunggu Konfirmasi. Mohon dibantu dicek, terima kasih.');
  return lines.join('\n');
}

const fullBooking = (b) => ({
  ...b,
  breakdown: JSON.parse(b.breakdown_json || '[]'),
  car_name: b.car_name,
  unit_code: b.unit_code,
});

function getBooking(id) {
  return db.prepare(`
    SELECT b.*, c.name AS car_name, c.slug AS car_slug, u.code AS unit_code
    FROM bookings b JOIN cars c ON c.id = b.car_id LEFT JOIN units u ON u.id = b.unit_id
    WHERE b.id = ?`).get(id);
}

/** Konfirmasi di dalam transaksi: cek ulang bentrok, lalu kunci satu unit. Dipakai endpoint konfirmasi & input manual. */
function confirmInTx(b, { unitId = null, finalTotal = null, adminId = null }) {
  if (b.status !== 'pending') throw new ApiError(409, 'NOT_PENDING', 'Booking ini sudah bukan berstatus menunggu konfirmasi.');
  const free = freeUnitsForRange(b.car_id, b.start_date, b.end_date);
  if (free.length === 0) {
    const av = carAvailability(b.car_id, b.start_date, b.end_date);
    const blockers = blockingBookings(b.car_id, b.start_date, b.end_date).map((x) => ({
      booking_code: x.code, unit_code: db.prepare('SELECT code FROM units WHERE id = ?').get(x.unit_id)?.code,
      start_date: x.start_date, end_date: x.end_date, customer_name: x.customer_name,
    }));
    const perDay = eachDay(b.start_date, b.end_date).map((d) => ({ date: d, free: freeUnitsForRange(b.car_id, d, d).length }));
    const fullDays = perDay.filter((d) => d.free === 0).map((d) => formatDate(d.date));
    const message = av.fragmented
      ? 'Konfirmasi ditolak: tidak ada satu unit pun yang kosong di seluruh rentang, walaupun tiap tanggal masih ada sisa unit.'
      : `Konfirmasi ditolak: bentrok booking. Semua unit sudah terisi pada ${fullDays.join(', ')}.`;
    throw new ApiError(409, av.fragmented ? 'FRAGMENTED' : 'SOLD', message, { blockers, full_days: fullDays, per_day: perDay, suggestion: av.suggestion });
  }
  const unit = unitId ? free.find((u) => u.id === Number(unitId)) : free[0];
  if (!unit) throw new ApiError(409, 'UNIT_BUSY', 'Unit yang dipilih tidak bebas pada rentang ini.');
  db.prepare(`UPDATE bookings SET status = 'confirmed', unit_id = ?, final_total = ?, confirmed_at = ?, updated_at = ? WHERE id = ?`)
    .run(unit.id, finalTotal !== null && finalTotal !== undefined && finalTotal !== '' ? Number(finalTotal) : null, nowIso(), nowIso(), b.id);
  audit(adminId, b.id, 'confirm', { unit: unit.code, booking_code: b.code, range: `${b.start_date}..${b.end_date}` });
  return getBooking(b.id);
}

// ---------- publik ----------
api.get('/health', (req, res) => {
  const counts = {};
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM bookings GROUP BY status').all()) counts[r.status] = r.n;
  res.json({ ok: true, now: nowIso(), today: todayStr(), database: 'SQLite (file)', tables: { cars: db.prepare('SELECT COUNT(*) n FROM cars').get().n, units: db.prepare('SELECT COUNT(*) n FROM units').get().n, bookings: db.prepare('SELECT COUNT(*) n FROM bookings').get().n, admins: db.prepare('SELECT COUNT(*) n FROM admins').get().n }, bookings_by_status: counts });
});

api.get('/settings', (req, res) => {
  const s = getSettings();
  res.json({ whatsapp: s.whatsapp, company: s.company, brand: s.brand, tagline: s.tagline, area: s.area, address: s.address, hours: s.hours, maps_query: s.maps_query, today: todayStr() });
});

api.get('/seasons', (req, res) => {
  res.json({ seasons: activeSeasons().map((s) => ({ id: s.id, name: s.name, start: s.start_date, end: s.end_date })) });
});

api.get('/cars', (req, res) => {
  const cars = db.prepare('SELECT * FROM cars WHERE is_active = 1 ORDER BY sort_order, id').all();
  const start = str(req.query.start), end = str(req.query.end);
  const useRange = isValidDate(start) && isValidDate(end) && end >= start;
  const status = useRange ? carsStatusForRange(cars, start, end) : carsStatusForRange(cars, null, null);
  res.json({
    start: useRange ? start : null, end: useRange ? end : null,
    cars: cars.map((c) => {
      const out = { ...publicCar(c), ...status[c.id] };
      if (useRange) {
        const q = buildQuote(c, 'daily', start, end, '00:00');
        out.quote = { total: q.total, negotiable: q.negotiable, known_total: q.known_total, has_holiday: q.has_holiday, days: q.days.length };
      }
      out.units = activeUnits(c.id).length;
      return out;
    }),
  });
});

api.get('/cars/:slug', (req, res) => {
  const car = carBySlug(req.params.slug);
  if (!car || !car.is_active) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const units = activeUnits(car.id);
  const seasons = activeSeasons().map((s) => ({ id: s.id, name: s.name, start: s.start_date, end: s.end_date, price: seasonPriceFor(s.id, car.id) }));
  res.json({ car: publicCar(car), units: { total: units.length, codes: units.map((u) => u.code) }, seasons });
});

api.get('/cars/:slug/calendar', (req, res) => {
  const car = carBySlug(req.params.slug);
  if (!car || !car.is_active) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const ym = str(req.query.month);
  if (!/^\d{4}-\d{2}$/.test(ym)) throw new ApiError(400, 'VALIDATION', 'Format bulan: YYYY-MM.');
  res.json(calendarForCar(car.id, ym, req.query.package === '24h' ? '24h' : 'daily'));
});

api.get('/quote', (req, res) => {
  const car = carById(Number(req.query.car_id));
  if (!car || !car.is_active) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const r = parseRange({ package: req.query.package, start: req.query.start, end: req.query.end, pickup_time: req.query.pickup_time });
  const q = buildQuote(car, r.pkg, r.start, r.end, r.time);
  res.json({ ...q, package: r.pkg, start: r.start, end: r.end, pickup_time: r.time, label: totalLabel(q) });
});

api.get('/availability', (req, res) => {
  const car = carById(Number(req.query.car_id));
  if (!car || !car.is_active) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const r = parseRange({ package: req.query.package, start: req.query.start, end: req.query.end, pickup_time: req.query.pickup_time });
  const av = carAvailability(car.id, r.start, r.end);
  res.json({ ...av, car_id: car.id, car_name: car.name, start: r.start, end: r.end, message: statusMessage(av, car.name, r.start, r.end) });
});

function statusMessage(av, carName, start, end) {
  if (av.fragmented) return `Tiap tanggal masih ada unit bebas, tetapi tidak ada satu unit ${carName} yang kosong sepanjang ${formatDate(start, { hari: false })} – ${formatDate(end, { hari: false })}. Coba tanggal lain atau pilih mobil lain.`;
  if (!av.available && av.total_units > 0) return `${carName} sudah habis untuk tanggal ${formatDate(start, { hari: false })} – ${formatDate(end, { hari: false })}. Silakan pilih tanggal lain.`;
  return null;
}

api.post('/bookings', (req, res) => {
  const body = req.body || {};
  const car = carBySlug(str(body.slug)) || carById(Number(body.car_id));
  if (!car || !car.is_active) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const r = parseRange(body);
  const name = clean(body.customer_name, 80);
  const phone = normalizePhone(body.customer_phone);
  const pickup = clean(body.pickup_location, 200);
  const ret = clean(body.return_location, 200);
  const notes = clean(body.notes, 500);
  if (name.length < 2) throw new ApiError(400, 'VALIDATION', 'Nama minimal 2 huruf.');
  if (!phone) throw new ApiError(400, 'VALIDATION', 'Nomor WhatsApp tidak valid (contoh: 081238667624).');
  if (!pickup) throw new ApiError(400, 'VALIDATION', 'Isi lokasi pengambilan mobil.');

  const av = carAvailability(car.id, r.start, r.end);
  if (!av.available) throw new ApiError(409, av.fragmented ? 'FRAGMENTED' : 'SOLD', statusMessage(av, car.name, r.start, r.end), { suggestion: av.suggestion });

  const q = buildQuote(car, r.pkg, r.start, r.end, r.time);
  const code = genCode();
  const created = transaction(() => {
    const now = nowIso();
    const days = r.pkg === '24h' ? 2 : diffDays(r.start, r.end) + 1;
    const info = db.prepare(`INSERT INTO bookings (code, car_id, unit_id, package, start_date, end_date, days, pickup_time, breakdown_json, total, price_negotiable, final_total,
      customer_name, customer_phone, pickup_location, return_location, notes, status, source, admin_note, created_at, updated_at, confirmed_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'pending', 'web', NULL, ?, ?, NULL)`)
      .run(code, car.id, r.pkg, r.start, r.end, days, r.time, JSON.stringify(q), q.total, q.negotiable ? 1 : 0, name, phone, pickup, ret, notes || null, now, now);
    audit(null, Number(info.lastInsertRowid), 'create_web', { code, car: car.name, range: `${r.start}..${r.end}`, package: r.pkg });
    return { id: Number(info.lastInsertRowid), now };
  });
  const booking = { code, package: r.pkg, days: r.pkg === '24h' ? 2 : diffDays(r.start, r.end) + 1, start_date: r.start, end_date: r.end, pickup_time: r.time, customer_name: name, pickup_location: pickup, return_location: ret };
  const settings = getSettings();
  res.status(201).json({
    code, id: created.id, status: 'pending', created_at: created.now,
    summary: { car_name: car.name, slug: car.slug, package: r.pkg, start: r.start, end: r.end, pickup_time: r.time, days: booking.days, total_label: totalLabel(q), total: q.total, negotiable: q.negotiable, customer_name: name, pickup_location: pickup, return_location: ret },
    whatsapp_url: waLink(settings.whatsapp, waMessage(booking, car, q)),
  });
});

// ---------- admin: login ----------
api.post('/admin/login', (req, res) => {
  const ip = req.ip || 'local';
  if (!loginAllowed(ip)) throw new ApiError(429, 'RATE_LIMIT', 'Terlalu banyak percobaan masuk. Coba lagi dalam 5 menit.');
  const username = str(req.body?.username).toLowerCase();
  const password = String(req.body?.password || '');
  const admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(username);
  if (!admin || !verifyPassword(password, admin.password_salt, admin.password_hash)) {
    recordLoginFailure(ip);
    throw new ApiError(401, 'INVALID_LOGIN', 'Username atau password salah.');
  }
  clearLoginFailures(ip);
  const s = createSession(admin.id, req.headers['user-agent']);
  res.cookie(SESSION_COOKIE, s.token, { httpOnly: true, sameSite: 'lax', path: '/', secure: req.get('x-forwarded-proto') === 'https', maxAge: 12 * 3600 * 1000 });
  audit(admin.id, null, 'login', { username: admin.username });
  res.json({ admin: { id: admin.id, username: admin.username, name: admin.name }, expires_at: s.expires.toISOString() });
});
api.post('/admin/logout', (req, res) => {
  destroySession(currentAdmin(req)?.token);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});
api.get('/admin/me', (req, res) => {
  const admin = currentAdmin(req);
  if (!admin) throw new ApiError(401, 'UNAUTHORIZED', 'Belum login.');
  res.json({ admin: { id: admin.id, username: admin.username, name: admin.name } });
});

// ---------- admin: semua di bawah ini wajib login ----------
api.use('/admin', requireAdmin);

api.get('/admin/bookings', (req, res) => {
  const statuses = str(req.query.status).split(',').filter((s) => ['pending', 'confirmed', 'rejected', 'cancelled', 'done'].includes(s));
  const q = str(req.query.q);
  const where = [];
  const params = [];
  if (statuses.length) { where.push(`b.status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
  if (q) { where.push('(b.code LIKE ? OR b.customer_name LIKE ? OR b.customer_phone LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q.replace(/\D/g, '')}%`); }
  const rows = db.prepare(`SELECT b.*, c.name AS car_name, c.slug AS car_slug, u.code AS unit_code
    FROM bookings b JOIN cars c ON c.id = b.car_id LEFT JOIN units u ON u.id = b.unit_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY b.created_at DESC LIMIT 300`).all(...params);
  const counts = {};
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM bookings GROUP BY status').all()) counts[r.status] = r.n;
  res.json({ bookings: rows.map(fullBooking), counts });
});

api.get('/admin/bookings/:id', (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking tidak ditemukan.');
  res.json({ booking: fullBooking(b) });
});

api.post('/admin/bookings', (req, res) => {
  const body = req.body || {};
  const car = carBySlug(str(body.slug)) || carById(Number(body.car_id));
  if (!car || !car.is_active) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const r = parseRange(body);
  const name = clean(body.customer_name, 80);
  const phone = normalizePhone(body.customer_phone);
  if (name.length < 2) throw new ApiError(400, 'VALIDATION', 'Nama minimal 2 huruf.');
  if (!phone) throw new ApiError(400, 'VALIDATION', 'Nomor WhatsApp pelanggan tidak valid.');
  const q = buildQuote(car, r.pkg, r.start, r.end, r.time);
  const nowNow = nowIso();
  const code = genCode();
  const days = r.pkg === '24h' ? 2 : diffDays(r.start, r.end) + 1;
  const created = transaction(() => {
    const info = db.prepare(`INSERT INTO bookings (code, car_id, unit_id, package, start_date, end_date, days, pickup_time, breakdown_json, total, price_negotiable, final_total,
      customer_name, customer_phone, pickup_location, return_location, notes, status, source, admin_note, created_at, updated_at, confirmed_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'manual', ?, ?, ?, NULL)`)
      .run(code, car.id, r.pkg, r.start, r.end, days, r.time, JSON.stringify(q), q.total, q.negotiable ? 1 : 0,
        body.final_total !== undefined && body.final_total !== null && body.final_total !== '' ? Number(body.final_total) : null,
        name, phone, clean(body.pickup_location, 200) || 'Kantor Arjuna', clean(body.return_location, 200) || 'Kantor Arjuna', clean(body.notes, 500) || null,
        clean(body.admin_note, 300) || 'Input manual oleh admin.', nowNow, nowNow);
    audit(req.admin.id, Number(info.lastInsertRowid), 'create_manual', { code, car: car.name, range: `${r.start}..${r.end}`, package: r.pkg });
    return Number(info.lastInsertRowid);
  });
  let booking = getBooking(created);
  if (body.confirm_now) booking = transaction(() => confirmInTx(booking, { unitId: body.unit_id || null, finalTotal: body.final_total ?? null, adminId: req.admin.id }));
  res.status(201).json({ booking: fullBooking(booking) });
});

api.get('/admin/bookings/:id/free-units', (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking tidak ditemukan.');
  const free = freeUnitsForRange(b.car_id, b.start_date, b.end_date);
  const busy = blockingBookings(b.car_id, b.start_date, b.end_date);
  res.json({ units: free.map((u) => ({ id: u.id, code: u.code })), total: activeUnits(b.car_id).length,
    blockers: busy.map((x) => ({ booking_code: x.code, unit_code: db.prepare('SELECT code FROM units WHERE id = ?').get(x.unit_id)?.code, start_date: x.start_date, end_date: x.end_date, customer_name: x.customer_name })) });
});
api.post('/admin/bookings/:id/confirm', (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking tidak ditemukan.');
  const updated = transaction(() => confirmInTx(b, { unitId: req.body?.unit_id || null, finalTotal: req.body?.final_total ?? null, adminId: req.admin.id }));
  res.json({ booking: fullBooking(updated), message: `DP dikonfirmasi. Unit ${updated.unit_code} terkunci untuk ${formatDate(updated.start_date, { hari: false })} – ${formatDate(updated.end_date, { hari: false })}.` });
});
api.post('/admin/bookings/:id/reject', (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking tidak ditemukan.');
  if (b.status !== 'pending') throw new ApiError(409, 'NOT_PENDING', 'Hanya booking menunggu konfirmasi yang bisa ditolak.');
  transaction(() => {
    db.prepare("UPDATE bookings SET status = 'rejected', admin_note = ?, updated_at = ? WHERE id = ?").run(clean(req.body?.note, 300) || b.admin_note, nowIso(), b.id);
    audit(req.admin.id, b.id, 'reject', { note: clean(req.body?.note, 300) });
  });
  res.json({ booking: fullBooking(getBooking(b.id)) });
});
api.post('/admin/bookings/:id/cancel', (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking tidak ditemukan.');
  if (!['pending', 'confirmed'].includes(b.status)) throw new ApiError(409, 'NOT_CANCELLABLE', 'Booking yang sudah selesai atau ditolak tidak bisa dibatalkan.');
  transaction(() => {
    db.prepare("UPDATE bookings SET status = 'cancelled', admin_note = ?, updated_at = ? WHERE id = ?").run(clean(req.body?.note, 300) || b.admin_note, nowIso(), b.id);
    audit(req.admin.id, b.id, 'cancel', { from: b.status, unit: b.unit_code, note: clean(req.body?.note, 300) });
  });
  res.json({ booking: fullBooking(getBooking(b.id)), message: 'Booking dibatalkan. Unit kembali tersedia.' });
});
api.post('/admin/bookings/:id/done', (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking tidak ditemukan.');
  if (b.status !== 'confirmed') throw new ApiError(409, 'NOT_CONFIRMED', 'Hanya booking terkonfirmasi yang bisa ditandai selesai.');
  transaction(() => {
    db.prepare("UPDATE bookings SET status = 'done', updated_at = ? WHERE id = ?").run(nowIso(), b.id);
    audit(req.admin.id, b.id, 'done', { unit: b.unit_code });
  });
  res.json({ booking: fullBooking(getBooking(b.id)) });
});
api.delete('/admin/bookings/:id', (req, res) => {
  const b = getBooking(Number(req.params.id));
  if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking tidak ditemukan.');
  if (['pending', 'confirmed'].includes(b.status)) throw new ApiError(409, 'ACTIVE', 'Batalkan booking ini sebelum menghapusnya.');
  transaction(() => {
    db.prepare('DELETE FROM bookings WHERE id = ?').run(b.id);
    audit(req.admin.id, b.id, 'delete', { code: b.code, status: b.status });
  });
  res.json({ ok: true });
});

// Kalender stok: baris = unit, kolom = tanggal
api.get('/admin/stock-calendar', (req, res) => {
  const start = isValidDate(str(req.query.start)) ? str(req.query.start) : todayStr();
  const days = Math.min(31, Math.max(7, Number(req.query.days) || 14));
  const end = addDays(start, days - 1);
  const units = db.prepare(`SELECT u.*, c.name AS car_name, c.sort_order FROM units u JOIN cars c ON c.id = u.car_id WHERE u.is_active = 1 ORDER BY c.sort_order, u.code`).all();
  const bookings = db.prepare(`SELECT b.id, b.code, b.status, b.start_date, b.end_date, b.customer_name, b.unit_id FROM bookings b
    WHERE b.unit_id IS NOT NULL AND b.status IN ('pending','confirmed','done') AND b.start_date <= ? AND b.end_date >= ?`).all(end, start);
  const cells = {};
  for (const b of bookings) {
    cells[b.unit_id] = cells[b.unit_id] || {};
    for (const d of eachDay(b.start_date, b.end_date)) if (d >= start && d <= end) cells[b.unit_id][d] = { id: b.id, code: b.code, status: b.status, customer_name: b.customer_name };
  }
  // ringkasan per mobil per tanggal (jumlah unit bebas)
  const summary = {};
  for (const u of units) {
    const row = cells[u.id] || {};
    for (const d of eachDay(start, end)) {
      summary[d] = summary[d] || {};
      summary[d][u.car_id] = summary[d][u.car_id] ?? 0;
      if (!(row[d] && row[d].status === 'confirmed')) summary[d][u.car_id] += 1;
    }
  }
  res.json({ start, end, dates: eachDay(start, end), units: units.map((u) => ({ id: u.id, code: u.code, plate: u.plate, note: u.note, car_id: u.car_id, car_name: u.car_name })), cells, summary, today: todayStr() });
});

// Mobil & unit
api.get('/admin/cars', (req, res) => {
  const cars = db.prepare('SELECT * FROM cars ORDER BY sort_order, id').all();
  const unitStmt = db.prepare('SELECT * FROM units WHERE car_id = ? ORDER BY code');
  res.json({ cars: cars.map((c) => ({ ...publicCar(c), is_active: !!c.is_active, sort_order: c.sort_order, units: unitStmt.all(c.id).map((u) => ({ ...u, is_active: !!u.is_active })) })) });
});

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
function validateCarBody(body) {
  const prices = {};
  for (const k of ['price_weekday', 'price_weekend', 'price_24h']) {
    const v = Math.round(Number(body[k]));
    if (!Number.isFinite(v) || v < 0 || v > 100000000) throw new ApiError(400, 'VALIDATION', 'Harga tidak valid.');
    prices[k] = v;
  }
  const name = clean(body.name, 80);
  if (name.length < 2) throw new ApiError(400, 'VALIDATION', 'Nama mobil minimal 2 huruf.');
  const seats = Math.round(Number(body.seats));
  if (!Number.isFinite(seats) || seats < 2 || seats > 20) throw new ApiError(400, 'VALIDATION', 'Jumlah kursi tidak valid.');
  const transmission = body.transmission === 'manual' ? 'manual' : 'matic';
  return {
    name, brand: clean(body.brand, 60) || 'Toyota', seats, transmission,
    price_weekday: prices.price_weekday, price_weekend: prices.price_weekend, price_24h: prices.price_24h,
    photo: clean(body.photo, 200) || '/img/mobil-avanza.jpg', photos: JSON.stringify(Array.isArray(body.photos) ? body.photos.map((p) => clean(p, 200)).filter(Boolean).slice(0, 8) : []),
    description: clean(body.description, 500), highlights: JSON.stringify(Array.isArray(body.highlights) ? body.highlights.map((h) => clean(h, 80)).filter(Boolean).slice(0, 6) : []),
    is_active: body.is_active === false ? 0 : 1, sort_order: Math.round(Number(body.sort_order)) || 0,
  };
}

api.post('/admin/cars', (req, res) => {
  const d = validateCarBody(req.body || {});
  const base = slugify(d.name);
  let slug = base; let n = 2;
  while (db.prepare('SELECT 1 FROM cars WHERE slug = ?').get(slug)) slug = `${base}-${n++}`;
  const id = transaction(() => {
    const r = db.prepare(`INSERT INTO cars (slug, name, brand, transmission, seats, fuel, price_weekday, price_weekend, price_24h, photo, photos, description, highlights, is_active, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, 'Bensin', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(slug, d.name, d.brand, d.transmission, d.seats, d.price_weekday, d.price_weekend, d.price_24h, d.photo, d.photos, d.description, d.highlights, d.is_active, d.sort_order, nowIso());
    audit(req.admin.id, null, 'car_create', { slug, name: d.name });
    return Number(r.lastInsertRowid);
  });
  res.status(201).json({ id });
});
api.put('/admin/cars/:id', (req, res) => {
  const car = carById(Number(req.params.id));
  if (!car) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const d = validateCarBody(req.body || {});
  transaction(() => {
    db.prepare(`UPDATE cars SET name=?, brand=?, transmission=?, seats=?, price_weekday=?, price_weekend=?, price_24h=?, photo=?, photos=?, description=?, highlights=?, is_active=?, sort_order=? WHERE id=?`)
      .run(d.name, d.brand, d.transmission, d.seats, d.price_weekday, d.price_weekend, d.price_24h, d.photo, d.photos, d.description, d.highlights, d.is_active, d.sort_order, car.id);
    audit(req.admin.id, null, 'car_update', { id: car.id, name: d.name, prices: [d.price_weekday, d.price_weekend, d.price_24h] });
  });
  res.json({ ok: true });
});

/** Selaraskan jumlah unit: tambah unit baru atau nonaktifkan unit paling akhir (yang tidak punya booking aktif). */
api.post('/admin/cars/:id/units', (req, res) => {
  const car = carById(Number(req.params.id));
  if (!car) throw new ApiError(404, 'NOT_FOUND', 'Mobil tidak ditemukan.');
  const count = Math.round(Number(req.body?.count));
  if (!Number.isFinite(count) || count < 0 || count > 50) throw new ApiError(400, 'VALIDATION', 'Jumlah unit 0–50.');
  const result = transaction(() => {
    const units = db.prepare('SELECT * FROM units WHERE car_id = ? AND is_active = 1 ORDER BY code').all(car.id);
    if (count > units.length) {
      const prefix = (units[0]?.code || car.slug.slice(0, 2).toUpperCase()).split('-')[0];
      const all = db.prepare('SELECT code FROM units WHERE car_id = ?').all(car.id).map((u) => u.code);
      let n = 1;
      for (let i = units.length; i < count; i++) {
        let code;
        do { code = `${prefix}-${String(n++).padStart(2, '0')}`; } while (all.includes(code));
        all.push(code);
        db.prepare('INSERT INTO units (car_id, code, plate, note, is_active, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(car.id, code, '', '', nowIso());
      }
      return { added: count - units.length, deactivated: 0 };
    }
    if (count < units.length) {
      const today = todayStr();
      // coba aktifkan kembali unit nonaktif dulu
      const inactive = db.prepare('SELECT * FROM units WHERE car_id = ? AND is_active = 0 ORDER BY code').all(car.id);
      for (const u of inactive) if (units.length < count) { db.prepare('UPDATE units SET is_active = 1 WHERE id = ?').run(u.id); units.push(u); }
      const toRemove = [];
      for (let i = units.length - 1; i >= count; i--) toRemove.push(units[i]);
      const busy = db.prepare(`SELECT 1 FROM bookings WHERE unit_id = ? AND status IN ('pending','confirmed') AND end_date >= ?`);
      const removable = toRemove.filter((u) => !busy.get(u.id, today));
      if (removable.length < toRemove.length) throw new ApiError(409, 'UNIT_BUSY', 'Ada unit yang masih punya booking aktif dan tidak bisa dikurangi sekarang. Batalkan/Selesaikan bookingnya dulu.');
      for (const u of removable) db.prepare('UPDATE units SET is_active = 0 WHERE id = ?').run(u.id);
      return { added: 0, deactivated: removable.length };
    }
    return { added: 0, deactivated: 0 };
  });
  audit(req.admin.id, null, 'units_sync', { car: car.name, count, ...result });
  res.json({ ok: true, ...result, units: db.prepare('SELECT * FROM units WHERE car_id = ? AND is_active = 1 ORDER BY code').all(car.id) });
});

api.patch('/admin/units/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM units WHERE id = ?').get(Number(req.params.id));
  if (!u) throw new ApiError(404, 'NOT_FOUND', 'Unit tidak ditemukan.');
  const b = req.body || {};
  const isActive = b.is_active === undefined ? u.is_active : (b.is_active ? 1 : 0);
  if (!isActive && db.prepare("SELECT 1 FROM bookings WHERE unit_id = ? AND status IN ('pending','confirmed') AND end_date >= ?").get(u.id, todayStr()))
    throw new ApiError(409, 'UNIT_BUSY', 'Unit ini masih punya booking aktif dan tidak bisa dinonaktifkan.');
  db.prepare('UPDATE units SET plate = ?, note = ?, is_active = ? WHERE id = ?').run(clean(b.plate ?? u.plate, 20), clean(b.note ?? u.note, 100), isActive, u.id);
  audit(req.admin.id, null, 'unit_update', { code: u.code, is_active: !!isActive });
  res.json({ ok: true, unit: { ...u, plate: clean(b.plate ?? u.plate, 20), note: clean(b.note ?? u.note, 100), is_active: !!isActive } });
});
api.delete('/admin/units/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM units WHERE id = ?').get(Number(req.params.id));
  if (!u) throw new ApiError(404, 'NOT_FOUND', 'Unit tidak ditemukan.');
  if (db.prepare('SELECT 1 FROM bookings WHERE unit_id = ?').get(u.id)) throw new ApiError(409, 'HAS_BOOKINGS', 'Unit ini sudah pernah dipakai booking dan tidak bisa dihapus. Nonaktifkan saja.');
  db.prepare('DELETE FROM units WHERE id = ?').run(u.id);
  audit(req.admin.id, null, 'unit_delete', { code: u.code });
  res.json({ ok: true });
});

// Musim liburan
api.get('/admin/seasons', (req, res) => {
  const seasons = db.prepare('SELECT * FROM seasons ORDER BY start_date').all();
  const prices = db.prepare('SELECT * FROM season_prices').all();
  res.json({ seasons: seasons.map((s) => ({ ...s, is_active: !!s.is_active, prices: Object.fromEntries(prices.filter((p) => p.season_id === s.id).map((p) => [p.car_id, p.price])) })) });
});
function validateSeason(body) {
  const name = clean(body.name, 60);
  const start = str(body.start), end = str(body.end);
  if (name.length < 2) throw new ApiError(400, 'VALIDATION', 'Nama musim minimal 2 huruf.');
  if (!isValidDate(start) || !isValidDate(end) || end < start) throw new ApiError(400, 'VALIDATION', 'Rentang tanggal musim tidak valid.');
  const overlap = db.prepare('SELECT * FROM seasons WHERE is_active = 1 AND id != ? AND start_date <= ? AND end_date >= ?').all(Number(body.id) || 0, end, start);
  if (overlap.length && body.is_active !== false) throw new ApiError(409, 'OVERLAP', `Tanggal berbatasan dengan musim "${overlap[0].name}". Satu tanggal hanya boleh masuk satu musim.`);
  return { name, start, end, is_active: body.is_active === false ? 0 : 1 };
}
api.post('/admin/seasons', (req, res) => {
  const d = validateSeason(req.body || {});
  const id = Number(db.prepare('INSERT INTO seasons (name, start_date, end_date, is_active) VALUES (?, ?, ?, ?)').run(d.name, d.start, d.end, d.is_active).lastInsertRowid);
  audit(req.admin.id, null, 'season_create', d);
  res.status(201).json({ id });
});
api.put('/admin/seasons/:id', (req, res) => {
  const s = db.prepare('SELECT * FROM seasons WHERE id = ?').get(Number(req.params.id));
  if (!s) throw new ApiError(404, 'NOT_FOUND', 'Musim tidak ditemukan.');
  const d = validateSeason({ ...req.body, id: s.id });
  db.prepare('UPDATE seasons SET name = ?, start_date = ?, end_date = ?, is_active = ? WHERE id = ?').run(d.name, d.start, d.end, d.is_active, s.id);
  audit(req.admin.id, null, 'season_update', { id: s.id, ...d });
  res.json({ ok: true });
});
api.delete('/admin/seasons/:id', (req, res) => {
  const s = db.prepare('SELECT * FROM seasons WHERE id = ?').get(Number(req.params.id));
  if (!s) throw new ApiError(404, 'NOT_FOUND', 'Musim tidak ditemukan.');
  transaction(() => { db.prepare('DELETE FROM seasons WHERE id = ?').run(s.id); });
  audit(req.admin.id, null, 'season_delete', { id: s.id, name: s.name });
  res.json({ ok: true });
});
/** Harga per mobil pada musim: { car_id: angka_rupiah | null } (null = Harga menyesuaikan). */
api.put('/admin/seasons/:id/prices', (req, res) => {
  const s = db.prepare('SELECT * FROM seasons WHERE id = ?').get(Number(req.params.id));
  if (!s) throw new ApiError(404, 'NOT_FOUND', 'Musim tidak ditemukan.');
  const prices = req.body?.prices || {};
  transaction(() => {
    for (const [carId, price] of Object.entries(prices)) {
      if (!carById(Number(carId))) continue;
      if (price === null || price === '' || price === undefined) db.prepare('UPDATE season_prices SET price = NULL WHERE season_id = ? AND car_id = ?').run(s.id, Number(carId));
      else {
        const v = Math.round(Number(price));
        if (!Number.isFinite(v) || v < 0) throw new ApiError(400, 'VALIDATION', 'Harga musim tidak valid.');
        db.prepare('INSERT INTO season_prices (season_id, car_id, price) VALUES (?, ?, ?) ON CONFLICT(season_id, car_id) DO UPDATE SET price = excluded.price').run(s.id, Number(carId), v);
      }
    }
  });
  audit(req.admin.id, null, 'season_prices', { id: s.id, name: s.name });
  res.json({ ok: true });
});

// Pengaturan & akun
const EDITABLE_SETTINGS = ['whatsapp', 'company', 'brand', 'tagline', 'area', 'address', 'hours', 'maps_query'];
api.get('/admin/settings', (req, res) => {
  const s = getSettings();
  res.json({ settings: Object.fromEntries(EDITABLE_SETTINGS.map((k) => [k, s[k] ?? ''])), seeded_at: s.seeded_at || null });
});
api.put('/admin/settings', (req, res) => {
  const body = req.body || {};
  const next = {};
  for (const k of EDITABLE_SETTINGS) next[k] = clean(body[k] ?? getSettings()[k] ?? '', 300);
  if (next.whatsapp && !/^\d{8,15}$/.test(next.whatsapp)) throw new ApiError(400, 'VALIDATION', 'Nomor WhatsApp: angka saja, format 62… (contoh 6281238667624).');
  transaction(() => { for (const [k, v] of Object.entries(next)) setSetting(k, v); });
  audit(req.admin.id, null, 'settings_update', { keys: Object.keys(body) });
  res.json({ settings: next });
});
api.post('/admin/change-password', (req, res) => {
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  if (!verifyPassword(String(req.body?.current || ''), admin.password_salt, admin.password_hash)) throw new ApiError(400, 'INVALID_CURRENT', 'Password lama salah.');
  const pw = String(req.body?.next || '');
  if (pw.length < 8) throw new ApiError(400, 'VALIDATION', 'Password baru minimal 8 karakter.');
  const { hash, salt } = hashPassword(pw);
  db.prepare('UPDATE admins SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, admin.id);
  db.prepare('DELETE FROM sessions WHERE admin_id = ? AND token != ?').run(admin.id, req.admin.token);
  audit(admin.id, null, 'password_change', {});
  res.json({ ok: true });
});
api.post('/admin/reset-demo', (req, res) => {
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  if (!verifyPassword(String(req.body?.password || ''), admin.password_salt, admin.password_hash)) throw new ApiError(400, 'INVALID_PASSWORD', 'Password salah.');
  const r = seedDemo({ reset: true });
  audit(admin.id, null, 'reset_demo', {});
  res.json({ ok: true, ...r, message: 'Data demo di-reset: mobil, unit, musim liburan, dan booking contoh dikembalikan seperti awal.' });
});
api.get('/admin/audit', (req, res) => {
  res.json({ logs: db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200').all() });
});
