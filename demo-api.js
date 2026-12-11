/*
 * YelaPay+ — API de demonstração (corre 100% no browser)
 *
 * Usada quando a app está em modo demo (?demo=1). Imita o contrato e as regras
 * de segurança da API real (lib/api-spec/openapi.yaml): autenticação por token,
 * carteiras com saldo, pagamento por matrícula com comissão calculada aqui,
 * idempotência por `reference`, só ver os próprios dados, etc.
 *
 * Os dados ficam no localStorage deste dispositivo. NÃO é segurança real:
 * serve apenas para testar o fluxo no telemóvel sem servidor.
 */
(function () {
  'use strict';

  var KEY = 'yp_demo_db_v2'; // v2: PINs de 6 dígitos, tipos taxi/moto
  var COMMISSION_RATE = 0.015;
  var DEMO_START_BALANCE = 5000; // saldo de demonstração para novos passageiros
  var MAX_AMOUNT = 10000000;

  function seed() {
    var now = Date.now();
    var db = {
      seq: { user: 1, wallet: 1, vehicle: 1, txn: 1 },
      users: [], wallets: [], vehicles: [], txns: [],
    };
    function addUser(phone, name, role, pin, balance) {
      var u = { id: db.seq.user++, phone: phone, name: name, role: role, status: 'active', pin: pin,
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
      db.users.push(u);
      db.wallets.push({ id: db.seq.wallet++, userId: u.id, balance: balance * 100,
        createdAt: u.createdAt, updatedAt: u.createdAt });
      return u;
    }
    var d1 = addUser('+244923000001', 'Manuel João', 'driver', '123456', 0);
    var d2 = addUser('+244923000002', 'Carlos Silva', 'driver', '123456', 0);
    var d3 = addUser('+244923000003', 'Pedro Neto', 'driver', '123456', 0);
    addUser('+244900000000', 'Administrador Demo', 'admin', '000000', 0);
    addUser('+244911111111', 'Passageiro Demo', 'passenger', '123456', 100000);
    [[d1, 'LDA-23-45-HA', 'taxi', 15], [d2, 'LD-88-12-BA', 'taxi', 4], [d3, 'MT-04-73-LD', 'moto', 1]]
      .forEach(function (v) {
        db.vehicles.push({ id: db.seq.vehicle++, driverId: v[0].id, plate: v[1], type: v[2], capacity: v[3],
          status: 'active', routeId: null, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() });
      });
    return db;
  }

  // Se o browser bloquear o localStorage, os dados ficam em memória (perdem-se ao recarregar).
  var memory = null;
  function load() {
    var db = null;
    try { localStorage.removeItem('yp_demo_db_v1'); } catch (e) {} // dados antigos (PIN de 4 dígitos)
    try { db = JSON.parse(localStorage.getItem(KEY)); } catch (e) { db = null; }
    if (!db && memory) db = memory;
    if (!db || !db.seq) { db = seed(); save(db); }
    memory = db;
    return db;
  }
  function save(db) { memory = db; try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (e) {} }

  function json(status, body) {
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status: status, headers: { 'Content-Type': 'application/json' },
    });
  }
  function err(status, message) { return json(status, { error: message }); }
  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function publicUser(u) {
    var o = {}; Object.keys(u).forEach(function (k) { if (k !== 'pin') o[k] = u[k]; }); return o;
  }
  function publicWallet(w) {
    return { id: w.id, userId: w.userId, balance: w.balance / 100, createdAt: w.createdAt, updatedAt: w.updatedAt };
  }
  function publicTxn(t) {
    return {
      id: t.id, reference: t.reference, driver_id: t.driverId, driver_name: t.driverName, driver_plate: t.driverPlate,
      passenger_id: t.passengerId, amount: t.amount / 100, commission: t.commission / 100,
      commission_rate: COMMISSION_RATE, channel: t.channel, model: 'b2c', status: t.status,
      pax: t.pax, val_per_pax: t.valPerPax / 100, created_at: t.createdAt,
    };
  }

  function toCents(amount) {
    if (typeof amount !== 'number' || !isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) return null;
    var c = Math.round(amount * 100);
    return Math.abs(c - amount * 100) > 1e-6 ? null : c;
  }
  var normPlate = function (p) { return String(p || '').toUpperCase().replace(/[\s-]/g, ''); };
  var PIN_RE = /^[0-9]{6}$/;

  function userFromToken(db, headers) {
    var h = headers && (headers.Authorization || headers.authorization);
    if (!h || h.indexOf('Bearer demo-') !== 0) return null;
    var id = Number(h.slice('Bearer demo-'.length));
    var u = db.users.find(function (x) { return x.id === id; });
    return u && u.status === 'active' ? u : null;
  }
  function walletOf(db, userId) { return db.wallets.find(function (w) { return w.userId === userId; }); }

  function createUser(db, phone, name, role, pin, balance) {
    var ts = new Date().toISOString();
    var u = { id: db.seq.user++, phone: phone, name: name, role: role, status: 'active', pin: pin, createdAt: ts, updatedAt: ts };
    db.users.push(u);
    db.wallets.push({ id: db.seq.wallet++, userId: u.id, balance: balance * 100, createdAt: ts, updatedAt: ts });
    return u;
  }

  // Mesmas regras que POST /api/transactions no servidor.
  function pay(db, payer, body) {
    if (!body || typeof body.reference !== 'string' || body.reference.length < 8 || body.reference.length > 64) {
      return [400, { error: 'reference inválida' }];
    }
    if (typeof body.driver_plate !== 'string' || !body.driver_plate) return [400, { error: 'driver_plate em falta' }];
    var cents = toCents(body.amount);
    if (cents == null) return [400, { error: 'Amount must be positive with at most 2 decimal places' }];
    var pax = body.pax == null ? 1 : body.pax;
    if (!Number.isInteger(pax) || pax < 1 || pax > 50) return [400, { error: 'pax must be an integer' }];
    var vpp = null;
    if (body.val_per_pax != null) {
      vpp = toCents(body.val_per_pax);
      if (vpp == null || vpp * pax !== cents) return [400, { error: 'amount must equal pax × val_per_pax' }];
    }

    var existing = db.txns.find(function (t) { return t.reference === body.reference; });
    if (existing) {
      return existing.passengerId === payer.id ? [200, publicTxn(existing)] : [409, { error: 'Reference already used by another payment' }];
    }

    var vehicle = db.vehicles.find(function (v) { return normPlate(v.plate) === normPlate(body.driver_plate); });
    if (!vehicle || vehicle.status !== 'active') return [404, { error: 'Vehicle not found or inactive' }];
    if (vehicle.driverId === payer.id) return [400, { error: 'You cannot pay your own vehicle' }];
    var driver = db.users.find(function (u) { return u.id === vehicle.driverId; });
    if (!driver || driver.status !== 'active') return [404, { error: 'Driver not available' }];

    var from = walletOf(db, payer.id), to = walletOf(db, driver.id);
    if (from.balance < cents) return [400, { error: 'Insufficient wallet balance' }];
    from.balance -= cents; to.balance += cents;
    var ts = new Date().toISOString();
    from.updatedAt = ts; to.updatedAt = ts;

    var txn = {
      id: db.seq.txn++, reference: body.reference, driverId: driver.id, driverName: driver.name,
      driverPlate: vehicle.plate, passengerId: payer.id, amount: cents,
      commission: Math.ceil((cents * COMMISSION_RATE) / 100) * 100,
      channel: body.channel === 'qr' ? 'qr' : 'manual', status: 'completed', pax: pax,
      valPerPax: vpp != null ? vpp : Math.round(cents / pax), createdAt: ts,
    };
    db.txns.push(txn);
    return [201, publicTxn(txn)];
  }

  async function handle(path, init) {
    init = init || {};
    var method = (init.method || 'GET').toUpperCase();
    var url = new URL(path, 'http://demo.local');
    var p = url.pathname.replace(/^\/api/, '');
    var q = url.searchParams;
    var body = null;
    if (init.body) { try { body = JSON.parse(init.body); } catch (e) { return err(400, 'Invalid request'); } }

    await delay(180 + Math.random() * 220); // simular rede
    var db = load();
    var m;

    // ── Públicos ──
    if (p === '/healthz') return json(200, { status: 'ok' });

    if (p === '/auth/register' && method === 'POST') {
      if (!body || typeof body.phone !== 'string' || body.phone.length < 9) return err(400, 'phone inválido');
      if (typeof body.name !== 'string' || !body.name.trim()) return err(400, 'name em falta');
      if (!PIN_RE.test(body.pin || '')) return err(400, 'pin inválido');
      if (body.role !== 'passenger' && body.role !== 'driver') return err(400, 'role inválido');
      if (db.users.some(function (u) { return u.phone === body.phone; })) return err(409, 'Phone number already registered');
      var nu = createUser(db, body.phone, body.name.trim(), body.role, body.pin,
        body.role === 'passenger' ? DEMO_START_BALANCE : 0);
      save(db);
      return json(201, { token: 'demo-' + nu.id, user: publicUser(nu) });
    }

    if (p === '/auth/login' && method === 'POST') {
      if (!body || !PIN_RE.test(body.pin || '')) return err(400, 'Invalid request');
      var lu = body && db.users.find(function (u) { return u.phone === body.phone; });
      if (!lu || lu.pin !== (body && body.pin)) return err(401, 'Invalid phone or PIN');
      if (lu.status !== 'active') return err(401, 'Account is suspended');
      return json(200, { token: 'demo-' + lu.id, user: publicUser(lu) });
    }

    // ── Autenticados ──
    var me = userFromToken(db, init.headers);
    if (!me) return err(401, 'Missing or invalid Authorization header');
    var isAdmin = me.role === 'admin';

    if (p === '/auth/me' && method === 'GET') return json(200, publicUser(me));

    if (p === '/auth/set-pin' && method === 'POST') {
      if (!body || body.currentPin !== me.pin) return err(400, 'currentPin is incorrect');
      if (!PIN_RE.test(body.pin || '')) return err(400, 'pin inválido');
      me.pin = body.pin; me.updatedAt = new Date().toISOString(); save(db);
      return json(200, publicUser(me));
    }

    if ((m = p.match(/^\/users\/(\d+)\/wallet$/)) && method === 'GET') {
      var wid = Number(m[1]);
      if (!isAdmin && wid !== me.id) return err(403, 'Insufficient permissions');
      var w = walletOf(db, wid);
      return w ? json(200, publicWallet(w)) : err(404, 'Wallet not found for user');
    }

    if (p === '/users' && method === 'GET') {
      if (!isAdmin) return err(403, 'Insufficient permissions');
      return json(200, db.users.map(publicUser));
    }

    if ((m = p.match(/^\/users\/(\d+)$/)) && method === 'PATCH') {
      var target = db.users.find(function (u) { return u.id === Number(m[1]); });
      if (!isAdmin && Number(m[1]) !== me.id) return err(403, 'Insufficient permissions');
      if (!target) return err(404, 'User not found');
      if (!isAdmin && body && (body.status !== undefined || body.pin !== undefined)) return err(403, 'Only admins can change status or PIN');
      if (body && body.pin !== undefined && !PIN_RE.test(body.pin)) return err(400, 'pin inválido');
      ['name', 'status', 'pin'].forEach(function (k) { if (body && body[k] !== undefined) target[k] = body[k]; });
      target.updatedAt = new Date().toISOString(); save(db);
      return json(200, publicUser(target));
    }

    if (p === '/vehicles' && method === 'GET') {
      return json(200, db.vehicles.filter(function (v) { return isAdmin || v.driverId === me.id; }));
    }

    if (p === '/vehicles' && method === 'POST') {
      if (me.role !== 'driver') return err(403, 'Only drivers can register vehicles');
      if (!body || !body.plate || ['taxi', 'moto'].indexOf(body.type) < 0 || !(body.capacity >= 1)) {
        return err(400, 'Dados do veículo inválidos');
      }
      var plate = String(body.plate).trim().toUpperCase();
      if (db.vehicles.some(function (v) { return normPlate(v.plate) === normPlate(plate); })) {
        return err(409, 'License plate already registered');
      }
      var ts = new Date().toISOString();
      var nv = { id: db.seq.vehicle++, driverId: me.id, plate: plate, type: body.type, capacity: body.capacity,
        status: 'active', routeId: null, createdAt: ts, updatedAt: ts };
      db.vehicles.push(nv); save(db);
      return json(201, nv);
    }

    if ((m = p.match(/^\/vehicles\/(\d+)$/)) && method === 'PATCH') {
      var veh = db.vehicles.find(function (v) { return v.id === Number(m[1]); });
      if (!veh) return err(404, 'Vehicle not found');
      if (!isAdmin && veh.driverId !== me.id) return err(403, 'Insufficient permissions');
      ['type', 'capacity', 'status'].forEach(function (k) { if (body && body[k] !== undefined) veh[k] = body[k]; });
      veh.updatedAt = new Date().toISOString(); save(db);
      return json(200, veh);
    }

    if (p === '/routes' && method === 'GET') return json(200, []);

    if (p === '/stats' && method === 'GET') {
      if (!isAdmin) return err(403, 'Insufficient permissions');
      var vol = db.txns.reduce(function (s, t) { return s + t.amount; }, 0);
      return json(200, {
        totalUsers: db.users.length,
        totalDrivers: db.users.filter(function (u) { return u.role === 'driver'; }).length,
        totalPassengers: db.users.filter(function (u) { return u.role === 'passenger'; }).length,
        totalVehicles: db.vehicles.length, totalRoutes: 0, activeTrips: 0, completedTrips: 0,
        totalTransactions: db.txns.length, totalVolume: vol / 100,
        totalWalletBalance: db.wallets.reduce(function (s, w) { return s + w.balance; }, 0) / 100,
      });
    }

    if (p === '/transactions' && method === 'GET') {
      var list = db.txns.filter(function (t) {
        if (isAdmin) return true;
        return me.role === 'driver' ? t.driverId === me.id : t.passengerId === me.id;
      }).sort(function (a, b) { return b.id - a.id; });
      var limit = Math.min(Number(q.get('limit')) || 50, 500);
      return json(200, list.slice(0, limit).map(publicTxn));
    }

    if (p === '/transactions' && method === 'POST') {
      var r = pay(db, me, body);
      if (r[0] < 300) save(db);
      return json(r[0], r[1]);
    }

    return err(404, 'Not found (demo)');
  }

  // Um "passageiro" simulado paga a cobrança que o motorista está a mostrar,
  // para se poder testar o lado do motorista com um só telemóvel.
  async function simulatePassengerPayment(charge) {
    await delay(3500);
    var db = load();
    var payer = db.users.find(function (u) { return u.phone === '+244911111111'; });
    if (!payer) payer = createUser(db, '+244911111111', 'Passageiro Demo', 'passenger', '123456', 100000);
    var w = walletOf(db, payer.id);
    if (w.balance < charge.amount * 100) w.balance += 100000 * 100; // nunca deixar o simulador sem saldo
    var r = pay(db, payer, {
      reference: charge.reference, driver_plate: charge.plate, amount: charge.amount,
      pax: charge.pax, val_per_pax: charge.valPerPax, channel: 'qr',
    });
    save(db);
    return r[0] < 300;
  }

  // O que a câmara "leria" num QR de um motorista demo com cobrança activa.
  function demoCharge() {
    var db = load();
    var demoPlates = ['LDA-23-45-HA', 'LD-88-12-BA', 'MT-04-73-LD'];
    var plate = demoPlates[Math.floor(Math.random() * demoPlates.length)];
    var v = db.vehicles.find(function (x) { return x.plate === plate; });
    var d = v && db.users.find(function (u) { return u.id === v.driverId; });
    var pax = v && v.type === 'moto' ? 1 : 1 + Math.floor(Math.random() * 3);
    var vpp = [200, 250, 300, 350][Math.floor(Math.random() * 4)];
    return { plate: plate, name: d ? d.name : 'Motorista', vehicleType: v ? v.type : 'taxi',
      pax: pax, valPerPax: vpp, total: pax * vpp };
  }

  function reset() { memory = null; try { localStorage.removeItem(KEY); } catch (e) {} }

  window.YelaDemoApi = {
    fetch: handle,
    simulatePassengerPayment: simulatePassengerPayment,
    demoCharge: demoCharge,
    reset: reset,
    accounts: [
      'Motorista: +244 923 000 001 · PIN 123456 (LDA-23-45-HA)',
      'Passageiro: +244 911 111 111 · PIN 123456',
      'Admin (dashboard): +244 900 000 000 · PIN 000000',
    ],
  };
})();
