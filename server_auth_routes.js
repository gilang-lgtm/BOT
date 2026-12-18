/**
 * Add-on Auth & Manajemen Akun untuk server.js website kamu (tanpa dependency npm tambahan).
 * Cara pakai di server.js (Express atau HTTP router):
 *   const { registerAuthRoutes } = require("./server_auth_routes");
 *   registerAuthRoutes(app); // atau panggil di router HTTP kamu
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const USERS_FILE = path.join(__dirname, "users.json");
const TOKEN_SECRET = process.env.AUTH_SECRET || "GANTI_DENGAN_SECRET_ACAK_YANG_PANJANG";

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = String(stored || "").split(":");
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  return crypto.timingSafeEqual(Buffer.from(key, "hex"), derived);
}

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(body).digest("base64url");
  if (sig !== expected) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function loadUsers() {
  if (!fs.existsSync(USERS_FILE)) {
    const seed = [
      {
        id: "u_admin_seed",
        username: "admin",
        passwordHash: hashPassword("admin123"),
        role: "trader", // "viewer" | "trader"
        vpsUrl: "http://IP_VPS_KAMU:3000",
        createdAt: new Date().toISOString(),
      },
    ];
    fs.writeFileSync(USERS_FILE, JSON.stringify(seed, null, 2));
    return seed;
  }
  return JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
}

function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function registerAuthRoutes(app) {
  // 1. Login dari Aplikasi Flutter
  app.post("/api/auth/login", (req, res) => {
    const { username, password } = req.body || {};
    const users = loadUsers();
    const user = users.find((u) => u.username.toLowerCase() === String(username || "").trim().toLowerCase());
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ ok: false, message: "Username atau password salah." });
    }
    const token = signToken({ id: user.id, username: user.username, role: user.role });
    return res.json({
      ok: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role, // "viewer" atau "trader"
        canTrade: user.role === "trader",
        vpsUrl: user.vpsUrl,
      },
    });
  });

  // 2. Cek sesi & sinkron izin/VPS terbaru saat app dibuka
  app.get("/api/auth/me", (req, res) => {
    const auth = String(req.headers.authorization || "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const decoded = verifyToken(token);
    if (!decoded) return res.status(401).json({ ok: false, message: "Token tidak valid" });

    const users = loadUsers();
    const user = users.find((u) => u.id === decoded.id);
    if (!user) return res.status(401).json({ ok: false, message: "Akun tidak ditemukan" });

    return res.json({
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        canTrade: user.role === "trader",
        vpsUrl: user.vpsUrl,
      },
    });
  });

  // 3. List akun untuk halaman Admin Web
  app.get("/api/admin/users", (_req, res) => {
    const users = loadUsers().map(({ passwordHash, ...safe }) => safe);
    return res.json({ ok: true, users });
  });

  // 4. Tambah akun baru dari Web Admin (pilih role + isi link VPS)
  app.post("/api/admin/users", (req, res) => {
    const { username, password, role, vpsUrl } = req.body || {};
    const cleanUser = String(username || "").trim();
    const cleanVps = String(vpsUrl || "").trim().replace(/\/+$/, "");
    const cleanRole = role === "trader" ? "trader" : "viewer";

    if (!cleanUser || !password || !cleanVps) {
      return res.status(400).json({ ok: false, message: "Username, password, dan link VPS wajib diisi." });
    }
    const users = loadUsers();
    if (users.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
      return res.status(409).json({ ok: false, message: "Username sudah terdaftar." });
    }
    const newUser = {
      id: `u_${Date.now()}`,
      username: cleanUser,
      passwordHash: hashPassword(password),
      role: cleanRole,
      vpsUrl: cleanVps,
      createdAt: new Date().toISOString(),
    };
    users.push(newUser);
    saveUsers(users);
    const { passwordHash, ...safe } = newUser;
    return res.json({ ok: true, user: safe });
  });

  // 5. Ubah role (viewer <-> trader) atau link VPS
  app.patch("/api/admin/users/:id", (req, res) => {
    const users = loadUsers();
    const idx = users.findIndex((u) => u.id === req.params.id);
    if (idx === -1) return res.status(404).json({ ok: false, message: "Akun tidak ditemukan" });

    if (req.body.role) users[idx].role = req.body.role === "trader" ? "trader" : "viewer";
    if (req.body.vpsUrl) users[idx].vpsUrl = String(req.body.vpsUrl).trim().replace(/\/+$/, "");
    if (req.body.password) users[idx].passwordHash = hashPassword(req.body.password);

    saveUsers(users);
    const { passwordHash, ...safe } = users[idx];
    return res.json({ ok: true, user: safe });
  });

  // 6. Hapus akun
  app.delete("/api/admin/users/:id", (req, res) => {
    const users = loadUsers();
    const next = users.filter((u) => u.id !== req.params.id);
    if (next.length === users.length) {
      return res.status(404).json({ ok: false, message: "Akun tidak ditemukan" });
    }
    saveUsers(next);
    return res.json({ ok: true });
  });
}

module.exports = { registerAuthRoutes, verifyToken };
