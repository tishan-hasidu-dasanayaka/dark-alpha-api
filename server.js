const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { execSync, spawn } = require("child_process");
const multer = require("multer");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
require("dotenv").config();

const { pool, initDB } = require("./db");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "dark_alpha_secret";
const ADMIN_WHATSAPP = process.env.ADMIN_WHATSAPP || "94770000000";
const UPLOADS_DIR = path.join(__dirname, "uploads");

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

const runningModules = new Map();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 150 * 1024 * 1024 }, // Up to 150MB for binaries like yt-dlp.exe
});

// ==========================================
// HELPERS
// ==========================================
function generateApiKey() {
  return "da_" + crypto.randomBytes(24).toString("hex");
}

function categorizeRoute(routePath) {
  const lower = routePath.toLowerCase();
  if (lower.includes("search")) return "Search";
  if (lower.includes("detail") || lower.includes("info")) return "Details";
  if (lower.includes("download") || lower.includes("dl") || lower.includes("watch") || lower.includes("stream")) {
    return "Download";
  }
  return "General";
}

function extractQueryParams(handlerBody) {
  const found = new Set();
  // Matches req.query.paramName
  const dotRegex = /req\.query\.([a-zA-Z0-9_]+)/g;
  let m;
  while ((m = dotRegex.exec(handlerBody)) !== null) {
    found.add(m[1]);
  }
  // Matches req.query["paramName"] or req.query['paramName']
  const bracketRegex = /req\.query\[["'`]([a-zA-Z0-9_]+)["'`]\]/g;
  while ((m = bracketRegex.exec(handlerBody)) !== null) {
    found.add(m[1]);
  }
  // Exclude apikey if user code happened to mention it
  found.delete("apikey");
  return Array.from(found);
}

function parseRoutesFromCode(code) {
  const routeRegex = /app\.(get|post|put|delete)\s*\(\s*["'`]([^"'`]+)["'`]/gi;
  const matches = [];
  let match;
  while ((match = routeRegex.exec(code)) !== null) {
    matches.push({
      method: match[1].toUpperCase(),
      path: match[2].trim(),
      index: match.index,
    });
  }

  const routes = [];
  const seen = new Set();

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i];
    if (current.path === "/" || current.path.startsWith("/:")) continue;
    const key = `${current.method}:${current.path}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // Slice the code belonging to this route handler up to the next route definition
    const nextIndex = i + 1 < matches.length ? matches[i + 1].index : code.length;
    const handlerSlice = code.slice(current.index, nextIndex);
    const queryParams = extractQueryParams(handlerSlice);

    routes.push({
      method: current.method,
      path: current.path,
      category: categorizeRoute(current.path),
      queryParams,
      sampleQuery: "",
    });
  }

  return routes;
}

function startModuleProcess(moduleFolder, entryFile, internalPort) {
  const modPath = path.join(UPLOADS_DIR, moduleFolder);
  const fullEntry = path.join(modPath, entryFile);
  if (!fs.existsSync(fullEntry)) {
    console.error(`⚠️ Module entry not found: ${fullEntry}`);
    return;
  }

  if (runningModules.has(moduleFolder)) {
    try {
      runningModules.get(moduleFolder).kill();
    } catch {}
  }

  // Add module folder to PATH so uploaded binaries like yt-dlp.exe can be called directly
  const customPath = `${modPath}${path.delimiter}${process.env.PATH || ""}`;

  const child = spawn(process.execPath, [fullEntry], {
    cwd: modPath,
    env: {
      ...process.env,
      PORT: String(internalPort),
      PATH: customPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (d) =>
    console.log(`[MOD:${moduleFolder}:${internalPort}] ${d.toString().trim()}`)
  );
  child.stderr.on("data", (d) =>
    console.error(`[MOD:${moduleFolder}:ERR] ${d.toString().trim()}`)
  );
  child.on("exit", (code) => {
    console.log(`[MOD:${moduleFolder}] exited with code ${code}`);
    runningModules.delete(moduleFolder);
  });

  runningModules.set(moduleFolder, child);
  console.log(`🚀 Started module ${moduleFolder} on internal port ${internalPort}`);
}

async function restartAllStoredModules() {
  const res = await pool.query(
    `SELECT DISTINCT module_folder, internal_port FROM apis WHERE is_active = TRUE`
  );
  for (const row of res.rows) {
    const modDir = path.join(UPLOADS_DIR, row.module_folder);
    if (!fs.existsSync(modDir)) continue;
    const files = fs.readdirSync(modDir).filter((f) => f.endsWith(".js"));
    if (files.length > 0) {
      startModuleProcess(row.module_folder, files[0], row.internal_port);
    }
  }
}

// ==========================================
// AUTH MIDDLEWARE
// ==========================================
function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Authentication required" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    next();
  });
}

// ==========================================
// PUBLIC CONFIG
// ==========================================
app.get("/api/config", (req, res) => {
  res.json({
    site_name: "DARK-ALPHA-API",
    admin_whatsapp: ADMIN_WHATSAPP,
    signup_bonus_coins: 50,
  });
});

// ==========================================
// USER AUTH ROUTES
// ==========================================
app.post("/api/auth/register", async (req, res) => {
  try {
    const { username, email, password } = req.body || {};
    if (!username || !email || !password) {
      return res.status(400).json({ error: "All fields are required." });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters." });
    }
    const hash = await bcrypt.hash(password, 10);
    const apiKey = generateApiKey();
    const result = await pool.query(
      `INSERT INTO users (username, email, password_hash, role, coins, api_key)
       VALUES ($1, $2, $3, 'user', 50, $4)
       RETURNING id, username, email, role, coins, api_key, created_at`,
      [username.trim(), email.trim().toLowerCase(), hash, apiKey]
    );
    const user = result.rows[0];
    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" }
    );
    res.status(201).json({ user, token });
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "Username or email already exists." });
    }
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required." });
    }
    const result = await pool.query(`SELECT * FROM users WHERE email = $1`, [
      email.trim().toLowerCase(),
    ]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: "Invalid credentials." });
    }
    const user = result.rows[0];
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: "Invalid credentials." });

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" }
    );
    delete user.password_hash;
    res.json({ user, token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, username, email, role, coins, api_key, created_at FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }
    res.json({ user: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/regenerate-key", requireAuth, async (req, res) => {
  try {
    const newKey = generateApiKey();
    const result = await pool.query(
      `UPDATE users SET api_key = $1 WHERE id = $2 RETURNING api_key`,
      [newKey, req.user.id]
    );
    res.json({ api_key: result.rows[0].api_key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// PUBLIC API CATALOG
// ==========================================
app.get("/api/catalog", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, slug, category, method, endpoint_path, target_route, version, coin_cost, description, sample_query, query_params, is_active, created_at
       FROM apis WHERE is_active = TRUE ORDER BY category, id DESC`
    );
    res.json({ apis: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ADMIN ROUTES
// ==========================================
app.get("/api/admin/apis", requireAdmin, async (req, res) => {
  const result = await pool.query(`SELECT * FROM apis ORDER BY id DESC`);
  res.json({ apis: result.rows });
});

app.get("/api/admin/users", requireAdmin, async (req, res) => {
  const result = await pool.query(
    `SELECT id, username, email, role, coins, api_key, created_at FROM users ORDER BY id ASC`
  );
  res.json({ users: result.rows });
});

app.post("/api/admin/users/:id/topup", requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id, 10);
    const amount = parseInt(req.body.amount, 10);
    if (Number.isNaN(userId) || Number.isNaN(amount)) {
      return res.status(400).json({ error: "Invalid user ID or coin amount." });
    }
    const result = await pool.query(
      `UPDATE users SET coins = GREATEST(0, coins + $1) WHERE id = $2
       RETURNING id, username, email, coins`,
      [amount, userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }
    res.json({ user: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/admin/apis/:id", requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { name, category, version, coin_cost, description, is_active } = req.body || {};
    const result = await pool.query(
      `UPDATE apis
       SET name = COALESCE($1, name),
           category = COALESCE($2, category),
           version = COALESCE($3, version),
           coin_cost = COALESCE($4, coin_cost),
           description = COALESCE($5, description),
           is_active = COALESCE($6, is_active),
           updated_at = NOW()
       WHERE id = $7
       RETURNING *`,
      [name, category, version, coin_cost, description, is_active, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "API not found." });
    }
    res.json({ api: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/admin/apis/:id", requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await pool.query(`DELETE FROM apis WHERE id = $1`, [id]);
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload JS + package.json + optional binaries (e.g. yt-dlp.exe)
app.post(
  "/api/admin/upload",
  requireAdmin,
  upload.fields([
    { name: "api_file", maxCount: 1 },
    { name: "package_json", maxCount: 1 },
    { name: "binary_files", maxCount: 10 },
  ]),
  async (req, res) => {
    try {
      const apiFile = req.files?.api_file?.[0];
      const pkgFile = req.files?.package_json?.[0];
      const binaryFiles = req.files?.binary_files || [];
      const baseName = (req.body.name || "Uploaded API").trim();
      const version = (req.body.version || "1.0.0").trim();
      const defaultCoinCost = Math.max(0, parseInt(req.body.coin_cost, 10) || 1);

      if (!apiFile) {
        return res.status(400).json({ error: "Please upload a .js API file." });
      }

      const timestamp = Date.now();
      const safeName =
        baseName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "api";
      const moduleFolder = `mod_${safeName}_${timestamp}`;
      const modDir = path.join(UPLOADS_DIR, moduleFolder);
      fs.mkdirSync(modDir, { recursive: true });

      const jsFileName = apiFile.originalname.endsWith(".js")
        ? apiFile.originalname
        : `${safeName}.js`;
      fs.writeFileSync(path.join(modDir, jsFileName), apiFile.buffer);

      // Save any uploaded binary/helper files (e.g. yt-dlp.exe, ffmpeg.exe, cookies.txt)
      const savedBinaries = [];
      for (const bf of binaryFiles) {
        const cleanBinName = path.basename(bf.originalname);
        const destPath = path.join(modDir, cleanBinName);
        fs.writeFileSync(destPath, bf.buffer);
        try {
          if (process.platform !== "win32") fs.chmodSync(destPath, 0o755);
        } catch {}
        savedBinaries.push(cleanBinName);
      }

      let installLog = "No package.json provided; skipped npm install.";
      if (pkgFile) {
        fs.writeFileSync(path.join(modDir, "package.json"), pkgFile.buffer);
        try {
          installLog = execSync("npm install --omit=dev", {
            cwd: modDir,
            timeout: 120000,
            encoding: "utf8",
          });
        } catch (installErr) {
          installLog = `npm install warning: ${installErr.message}`;
        }
      }

      const portRes = await pool.query(
        `SELECT COALESCE(MAX(internal_port), 9000) AS max_port FROM apis`
      );
      const internalPort = Number(portRes.rows[0].max_port) + 1;

      const codeText = apiFile.buffer.toString("utf8");
      const routes = parseRoutesFromCode(codeText);

      if (routes.length === 0) {
        return res.status(400).json({
          error: "No Express routes (e.g., app.get('/endpoint', ...)) detected in uploaded JS file.",
        });
      }

      const published = [];
      for (const r of routes) {
        const cleanRouteSlug = r.path
          .replace(/[:/]+/g, "-")
          .replace(/^-|-$/g, "")
          .toLowerCase();
        const slug = `${safeName}-${cleanRouteSlug}-${timestamp}`;
        const endpointPath = `/api/v1/proxy/${slug}`;
        const displayName = `${baseName} - ${r.category} (${r.path})`;
        const description = `Auto-published ${r.method} endpoint from ${jsFileName}`;

        const insertRes = await pool.query(
          `INSERT INTO apis (name, slug, category, method, endpoint_path, target_route, version, coin_cost, description, sample_query, query_params, module_folder, internal_port)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
           RETURNING *`,
          [
            displayName,
            slug,
            r.category,
            r.method,
            endpointPath,
            r.path,
            version,
            defaultCoinCost,
            description,
            "",
            JSON.stringify(r.queryParams),
            moduleFolder,
            internalPort,
          ]
        );
        published.push(insertRes.rows[0]);
      }

      startModuleProcess(moduleFolder, jsFileName, internalPort);

      res.status(201).json({
        message: `Published ${published.length} endpoints on port ${internalPort}.`,
        saved_binaries: savedBinaries,
        install_log: installLog.slice(0, 600),
        published,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ==========================================
// API GATEWAY PROXY
// ==========================================
app.all("/api/v1/proxy/:slug*", async (req, res) => {
  try {
    const slug = req.params.slug;
    const apiKey = req.headers["x-api-key"] || req.query.apikey;
    if (!apiKey) {
      return res.status(401).json({ error: "Missing API key. Pass ?apikey=YOUR_KEY or x-api-key header." });
    }

    const userRes = await pool.query(`SELECT * FROM users WHERE api_key = $1`, [
      String(apiKey),
    ]);
    if (userRes.rows.length === 0) {
      return res.status(401).json({ error: "Invalid API key." });
    }
    const user = userRes.rows[0];

    const apiRes = await pool.query(
      `SELECT * FROM apis WHERE slug = $1 AND is_active = TRUE`,
      [slug]
    );
    if (apiRes.rows.length === 0) {
      return res.status(404).json({ error: "API endpoint not found or disabled." });
    }
    const apiDoc = apiRes.rows[0];

    if (user.role !== "admin" && user.coins < apiDoc.coin_cost) {
      return res.status(402).json({
        error: "Insufficient coins.",
        required_coins: apiDoc.coin_cost,
        your_coins: user.coins,
      });
    }

    const queryCopy = { ...req.query };
    delete queryCopy.apikey;
    const qs = new URLSearchParams(queryCopy).toString();
    const extraPath = req.params[0] || "";
    let resolvedTargetRoute = apiDoc.target_route;
    if (resolvedTargetRoute.includes(":selector") && extraPath) {
      resolvedTargetRoute = resolvedTargetRoute.replace(
        ":selector",
        extraPath.replace(/^\//, "")
      );
    }
    const targetUrl = `http://127.0.0.1:${apiDoc.internal_port}${resolvedTargetRoute}${qs ? "?" + qs : ""}`;

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: { "Content-Type": "application/json" },
      body: ["POST", "PUT"].includes(req.method) ? JSON.stringify(req.body) : undefined,
    });

    const dataText = await upstream.text();

    if (user.role !== "admin" && upstream.status < 500 && apiDoc.coin_cost > 0) {
      await pool.query(`UPDATE users SET coins = coins - $1 WHERE id = $2`, [
        apiDoc.coin_cost,
        user.id,
      ]);
      await pool.query(
        `INSERT INTO usage_logs (user_id, api_id, coins_deducted, status_code) VALUES ($1, $2, $3, $4)`,
        [user.id, apiDoc.id, apiDoc.coin_cost, upstream.status]
      );
    }

    res.status(upstream.status);
    try {
      return res.json(JSON.parse(dataText));
    } catch {
      return res.send(dataText);
    }
  } catch (err) {
    return res.status(502).json({ error: "Upstream API module unavailable", detail: err.message });
  }
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

(async () => {
  await initDB();
  await restartAllStoredModules();
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🔥 DARK-ALPHA-API running on http://localhost:${PORT}`);
  });
})();