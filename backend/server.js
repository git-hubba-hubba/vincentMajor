import { postVideoSource } from "./post-video.js";
import http from "node:http";
import { readFileSync } from "node:fs";
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { db, hashPassword } from "./db.js";
import { persistImage, persistVideo } from "./storage.js";
import { scheduleBackups } from "./backup.js";
import { parseAllowedOrigins } from "./cors.js";
import { incentives } from "./incentives.js";
import { handleRewardVideo } from "./reward-video.js";
import { handlePasswordReset } from "./password-reset.js";
import { handleStore } from "./store.js";

const PORT = Number(process.env.PORT || 4000);
const siteTextKeys = new Set(
  JSON.parse(
    readFileSync(new URL("./siteText.json", import.meta.url), "utf8"),
  ).map((entry) => entry.key),
);
const allowedOrigins = parseAllowedOrigins(
  process.env.CLIENT_ORIGIN || "http://localhost:5173",
);
const allowedTables = new Set([
  "events",
  "posts",
  "rewards",
  "companies",
  "users",
  "employees",
]);
const editable = {
  events: [
    "creator_id",
    "title",
    "description",
    "category",
    "image_url",
    "location",
    "starts_at",
    "ends_at",
    "capacity",
    "attendance_code",
    "points_awarded",
    "status",
    "featured",
    "admin_feedback",
  ],
  posts: [
    "author_id",
    "title",
    "body",
    "category",
    "image_url",
    "video_url",
    "status",
    "featured",
    "admin_feedback",
  ],
  rewards: [
    "name",
    "description",
    "points_cost",
    "inventory",
    "image_url",
    "sponsor_name",
    "sponsor_id",
    "status",
    "admin_feedback",
    "active",
    "expires_at",
  ],
  companies: [
    "owner_id",
    "name",
    "category",
    "description",
    "image_url",
    "website",
    "phone",
    "address",
    "status",
    "featured",
    "verified",
    "spotlight_position",
    "admin_feedback",
  ],
  users: [
    "first_name",
    "last_name",
    "email",
    "role",
    "status",
    "avatar_url",
    "bio",
    "occupation",
    "points",
    "business_tier",
  ],
  employees: ["user_id", "company_id", "title", "status", "admin_feedback"],
};
const publicUser = `id,first_name,last_name,email,role,status,avatar_url,bio,occupation,profile_theme,cover_url,profile_gallery,points,sponsor_badge,business_tier,created_at,updated_at`;
const send = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};
const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
const log = (actor, action, type, id, details = "") =>
  db
    .prepare(
      "INSERT INTO activity_log(actor_id,action,entity_type,entity_id,details) VALUES(?,?,?,?,?)",
    )
    .run(actor, action, type, id, details);
function notifyEvent(id) {
  const event = db
    .prepare("SELECT title FROM events WHERE id=? AND status='approved'")
    .get(id);
  if (event)
    db.prepare(
      "INSERT INTO notifications(user_id,type,message) SELECT id,'new-event',? FROM users WHERE status='active'",
    ).run(`New event: ${event.title}`);
}
function auth(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  if (!token) return null;
  return db
    .prepare(
      `SELECT users.id,users.first_name,users.last_name,users.email,users.role,users.status,users.avatar_url,users.bio,users.occupation,users.profile_theme,users.cover_url,users.profile_gallery,users.points,users.sponsor_badge,users.business_tier,users.created_at,users.updated_at FROM users JOIN sessions ON users.id=sessions.user_id WHERE sessions.token_hash=? AND sessions.expires_at > datetime('now')`,
    )
    .get(tokenHash(token));
}
function verify(password, encoded) {
  const [salt, saved] = encoded.split(":");
  const actual = scryptSync(password, salt, 64);
  return timingSafeEqual(actual, Buffer.from(saved, "hex"));
}
async function body(req, limit = 20e6) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new Error("Request too large");
  }
  return raw ? JSON.parse(raw) : {};
}
function fields(table, payload) {
  return Object.fromEntries(
    Object.entries(payload).filter(
      ([key, value]) => editable[table].includes(key) && value !== undefined,
    ),
  );
}

function postVideoError(data) {
  if (data.video_url === undefined || data.video_url === "") return null;
  if (typeof data.video_url !== "string") return "Post video URL must be text.";
  if (postVideoSource(data.video_url)) return null;
  if (
    process.env.NODE_ENV !== "production" &&
    /^data:video\/(mp4|webm);base64,[A-Za-z0-9+/=]+$/.test(data.video_url) &&
    data.video_url.length <= 28e6
  )
    return null;
  return "Use a YouTube, Vimeo, or direct MP4, WebM, or MOV video link.";
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  res.setHeader("Vary", "Origin");
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,PATCH,DELETE,OPTIONS",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'",
  );
  if (req.method === "OPTIONS") return send(res, 204, {});
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  const user = auth(req);
  try {
    if (await handleStore(req, res, path, user, { send, body })) return;
    if (path === "/api/site-text" && req.method === "GET") {
      return send(
        res,
        200,
        Object.fromEntries(
          db
            .prepare("SELECT key,value FROM site_text")
            .all()
            .filter((row) => siteTextKeys.has(row.key))
            .map((row) => [row.key, row.value]),
        ),
      );
    }
    if (path === "/api/site-text" && req.method === "PATCH") {
      if (!user || user.role !== "admin")
        return send(res, 403, {
          error: "Administrator access required to edit site text.",
        });
      const { changes } = await body(req);
      if (
        !changes ||
        typeof changes !== "object" ||
        Array.isArray(changes) ||
        !Object.keys(changes).length ||
        Object.keys(changes).length > 100
      )
        return send(res, 400, {
          error: "Provide between 1 and 100 text changes.",
        });
      for (const [key, value] of Object.entries(changes)) {
        if (!siteTextKeys.has(key))
          return send(res, 400, { error: "Unknown site text field." });
        if (
          value !== null &&
          (typeof value !== "string" || !value.trim() || value.length > 5000)
        )
          return send(res, 400, {
            error: "Site text must contain between 1 and 5,000 characters.",
          });
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const save = db.prepare(
          "INSERT INTO site_text(key,value,updated_by) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP",
        );
        const reset = db.prepare("DELETE FROM site_text WHERE key=?");
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) reset.run(key);
          else save.run(key, value, user.id);
        }
        log(
          user.id,
          "updated",
          "site text",
          null,
          Object.keys(changes).join(", "),
        );
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return send(res, 200, {
        message: "Site text saved.",
        overrides: Object.fromEntries(
          db
            .prepare("SELECT key,value FROM site_text")
            .all()
            .map((row) => [row.key, row.value]),
        ),
      });
    }
    if (path === "/" && (req.method === "GET" || req.method === "HEAD")) {
      const frontend = [...allowedOrigins].find((value) => {
        try {
          const target = new URL(value);
          return (
            ["http:", "https:"].includes(target.protocol) &&
            target.host !== url.host &&
            (process.env.NODE_ENV !== "production" ||
              !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))
          );
        } catch {
          return false;
        }
      });
      if (frontend) {
        res.writeHead(302, { Location: frontend, "Cache-Control": "no-store" });
        return res.end();
      }
      return send(res, 200, {
        service: "Impact Arlington API",
        health: "/api/health",
        message:
          "Open the frontend static site to use the application. Set CLIENT_ORIGIN to its URL to enable the homepage redirect.",
      });
    }
    if (path === "/api/health") return send(res, 200, { status: "ok" });
    if (await handlePasswordReset(req, res, path, { send, body })) return;
    if (path === "/api/auth/register" && req.method === "POST") {
      const data = await body(req);
      if (
        !data.firstName ||
        !data.lastName ||
        !data.email ||
        String(data.password || "").length < 8
      )
        return send(res, 400, {
          error: "Name, email, and an 8-character password are required.",
        });
      const passwordHash = hashPassword(data.password);
      let userId;
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = db
          .prepare(
            "INSERT INTO users(first_name,last_name,email,password_hash,points) VALUES(?,?,?,?,50)",
          )
          .run(
            data.firstName.trim(),
            data.lastName.trim(),
            data.email.trim().toLowerCase(),
            passwordHash,
          );
        userId = Number(result.lastInsertRowid);
        db.prepare(
          "INSERT INTO incentive_claims(user_id,incentive_id,points_awarded) VALUES(?,?,50)",
        ).run(userId, "registration");
        db.prepare(
          "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
        ).run(
          userId,
          "reward",
          "Welcome! You earned 50 points for registering on the site.",
        );
        log(userId, "registered", "user", userId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return createSession(res, userId);
    }
    if (path === "/api/auth/login" && req.method === "POST") {
      const data = await body(req);
      const record = db.prepare("SELECT * FROM users WHERE email=?").get(
        String(data.email || "")
          .trim()
          .toLowerCase(),
      );
      if (!record || !verify(String(data.password || ""), record.password_hash))
        return send(res, 401, { error: "Invalid email or password." });
      if (record.status !== "active")
        return send(res, 403, { error: "This account is not active." });
      log(record.id, "signed_in", "user", record.id);
      return createSession(res, record.id);
    }
    if (path === "/api/auth/me" && req.method === "GET")
      return user
        ? send(res, 200, { user })
        : send(res, 401, { error: "Not signed in." });
    if (path === "/api/auth/logout" && req.method === "POST") {
      const token = (req.headers.authorization || "").replace(/^Bearer /, "");
      if (token)
        db.prepare("DELETE FROM sessions WHERE token_hash=?").run(
          tokenHash(token),
        );
      return send(res, 200, { ok: true });
    }
    if (
      await handleRewardVideo(req, res, path, user, { send, body, publicUser })
    )
      return;
    if (path === "/api/incentives" && req.method === "GET") {
      const claims = user
        ? db
            .prepare(
              "SELECT incentive_id,points_awarded,created_at FROM incentive_claims WHERE user_id=?",
            )
            .all(user.id)
        : [];
      const attended = user
        ? db
            .prepare(
              "SELECT 1 FROM event_registrations WHERE user_id=? AND attended=1 LIMIT 1",
            )
            .get(user.id)
        : null;
      return send(
        res,
        200,
        incentives.map((item) => ({
          ...item,
          ...(item.id === "video"
            ? {
                points:
                  db.prepare("SELECT points FROM reward_video WHERE id=1").get()
                    ?.points || item.points,
              }
            : {}),
          claimed:
            item.id === "event"
              ? Boolean(attended)
              : claims.some((claim) => claim.incentive_id === item.id),
        })),
      );
    }
    if (path === "/api/tutorial/complete" && req.method === "POST") {
      if (!user)
        return send(res, 401, {
          error: "Sign in to claim your tutorial points.",
        });
      db.exec("BEGIN IMMEDIATE");
      let awarded = false;
      try {
        awarded = Boolean(
          db
            .prepare(
              "INSERT OR IGNORE INTO incentive_claims(user_id,incentive_id,points_awarded) VALUES(?,'tutorial',25)",
            )
            .run(user.id).changes,
        );
        if (awarded) {
          db.prepare(
            "UPDATE users SET points=points+25,updated_at=CURRENT_TIMESTAMP WHERE id=?",
          ).run(user.id);
          db.prepare(
            "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
          ).run(
            user.id,
            "reward",
            "You earned 25 points for completing the site tutorial.",
          );
          log(user.id, "earned incentive", "tutorial", null, "25 points");
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return send(res, 200, {
        awarded,
        user: db
          .prepare(`SELECT ${publicUser} FROM users WHERE id=?`)
          .get(user.id),
      });
    }
    if (path === "/api/incentives/website" && req.method === "POST") {
      if (!user)
        return send(res, 401, {
          error: "Sign in to earn website visit points.",
        });
      db.exec("BEGIN IMMEDIATE");
      let awarded = false;
      try {
        const result = db
          .prepare(
            "INSERT OR IGNORE INTO incentive_claims(user_id,incentive_id,points_awarded) VALUES(?,'website',12)",
          )
          .run(user.id);
        awarded = Boolean(result.changes);
        if (awarded) {
          db.prepare(
            "UPDATE users SET points=points+12,updated_at=CURRENT_TIMESTAMP WHERE id=?",
          ).run(user.id);
          db.prepare(
            "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
          ).run(
            user.id,
            "reward",
            "You earned 12 points for visiting the website.",
          );
          log(user.id, "earned incentive", "website", null, "12 points");
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return send(res, 200, {
        awarded,
        user: db
          .prepare(`SELECT ${publicUser} FROM users WHERE id=?`)
          .get(user.id),
      });
    }
    if (
      path === "/api/incentive-codes" &&
      ["GET", "POST", "PATCH"].includes(req.method)
    ) {
      if (user?.role !== "admin")
        return send(res, 403, { error: "Administrator access required." });
      if (req.method === "GET")
        return send(
          res,
          200,
          db
            .prepare(
              "SELECT incentive_codes.*,(SELECT COUNT(*) FROM incentive_claims WHERE code_id=incentive_codes.id) claim_count FROM incentive_codes ORDER BY id DESC",
            )
            .all(),
        );
      const data = await body(req);
      if (req.method === "PATCH") {
        if (!Number.isInteger(data.id) || typeof data.active !== "boolean")
          return send(res, 400, {
            error: "Choose a code and its active state.",
          });
        const result = db
          .prepare("UPDATE incentive_codes SET active=? WHERE id=?")
          .run(data.active ? 1 : 0, data.id);
        return result.changes
          ? send(res, 200, { message: "Code updated." })
          : send(res, 404, { error: "Code not found." });
      }
      const incentive = incentives.find(
        (item) => item.id === data.incentive_id && item.method === "code",
      );
      const label = typeof data.label === "string" ? data.label.trim() : "";
      if (!incentive || !label || label.length > 100)
        return send(res, 400, {
          error:
            "Choose an eligible incentive and enter a label of up to 100 characters.",
        });
      const code = randomBytes(12).toString("hex").toUpperCase();
      const result = db
        .prepare(
          "INSERT INTO incentive_codes(incentive_id,code,label,created_by) VALUES(?,?,?,?)",
        )
        .run(incentive.id, code, label, user.id);
      log(
        user.id,
        "created claim code",
        "incentive",
        Number(result.lastInsertRowid),
        incentive.id,
      );
      return send(res, 201, {
        id: Number(result.lastInsertRowid),
        code,
        label,
        incentive_id: incentive.id,
      });
    }
    if (path === "/api/incentives/claim" && req.method === "POST") {
      if (!user)
        return send(res, 401, { error: "Sign in to claim incentive points." });
      const data = await body(req);
      const code =
        typeof data.code === "string" ? data.code.trim().toUpperCase() : "";
      if (!code || code.length > 64)
        return send(res, 400, { error: "Enter a valid incentive code." });
      db.exec("BEGIN IMMEDIATE");
      try {
        const record = db
          .prepare("SELECT * FROM incentive_codes WHERE code=? AND active=1")
          .get(code);
        const incentive = incentives.find(
          (item) => item.id === record?.incentive_id && item.method === "code",
        );
        if (!incentive) {
          db.exec("ROLLBACK");
          return send(res, 404, {
            error: "This incentive code is invalid or inactive.",
          });
        }
        if (
          db
            .prepare(
              "SELECT 1 FROM incentive_claims WHERE user_id=? AND incentive_id=?",
            )
            .get(user.id, incentive.id)
        ) {
          db.exec("ROLLBACK");
          return send(res, 409, {
            error: "You already earned this new-user incentive.",
          });
        }
        db.prepare(
          "INSERT INTO incentive_claims(user_id,incentive_id,code_id,points_awarded) VALUES(?,?,?,?)",
        ).run(user.id, incentive.id, record.id, incentive.points);
        db.prepare(
          "UPDATE users SET points=points+?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        ).run(incentive.points, user.id);
        db.prepare(
          "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
        ).run(
          user.id,
          "reward",
          `You earned ${incentive.points} points: ${incentive.name}.`,
        );
        log(
          user.id,
          "earned incentive",
          incentive.id,
          record.id,
          `${incentive.points} points`,
        );
        db.exec("COMMIT");
        return send(res, 200, {
          message: `You earned ${incentive.points} points for ${incentive.name.toLowerCase()}.`,
          user: db
            .prepare(`SELECT ${publicUser} FROM users WHERE id=?`)
            .get(user.id),
        });
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    if (path === "/api/profile" && req.method === "PATCH") {
      if (!user) return send(res, 401, { error: "Sign in first." });
      const data = await body(req);
      const firstName = String(data.first_name || "").trim();
      const lastName = String(data.last_name || "").trim();
      const email = String(data.email || "")
        .trim()
        .toLowerCase();
      const bio = String(data.bio || "").trim();
      let avatar = data.avatar_url || null;
      if (!firstName || !lastName || !email)
        return send(res, 400, {
          error: "First name, last name, and email are required.",
        });
      if (data.occupation !== undefined && typeof data.occupation !== "string")
        return send(res, 400, { error: "Occupation must be text." });
      const occupation =
        data.occupation === undefined
          ? user.occupation
          : data.occupation.trim();
      if (occupation.length > 100)
        return send(res, 400, {
          error: "Occupation must be 100 characters or fewer.",
        });
      if (bio.length > 500)
        return send(res, 400, {
          error: "Bio must be 500 characters or fewer.",
        });
      if (
        avatar &&
        avatar !== user.avatar_url &&
        (!/^data:image\/(png|jpeg|webp|gif);base64,/.test(String(avatar)) ||
          String(avatar).length > 3e6)
      )
        return send(res, 400, {
          error: "Profile image must be a supported image under 2 MB.",
        });
      const theme = data.profile_theme ?? user.profile_theme;
      if (!["ocean", "sunset", "forest", "midnight"].includes(theme))
        return send(res, 400, { error: "Choose an available profile theme." });
      let cover = data.cover_url ?? user.cover_url;
      const oldGallery = JSON.parse(user.profile_gallery || "[]");
      let gallery = data.profile_gallery ?? oldGallery;
      if (!Array.isArray(gallery) || gallery.length > 4)
        return send(res, 400, { error: "Choose up to four profile photos." });
      const validImage = (image, existing) =>
        typeof image === "string" &&
        (existing.includes(image) ||
          (/^data:image\/(png|jpeg|webp|gif);base64,/.test(image) &&
            image.length <= 3e6));
      if (
        !validImage(cover, [user.cover_url, ""]) ||
        gallery.some((image) => !validImage(image, oldGallery))
      )
        return send(res, 400, {
          error: "Choose supported images smaller than 2 MB.",
        });
      cover = await persistImage(cover, "impact-arlington/profiles");
      gallery = await Promise.all(
        gallery.map((image) =>
          persistImage(image, "impact-arlington/profiles"),
        ),
      );
      avatar = await persistImage(avatar, "impact-arlington/profiles");
      db.prepare(
        "UPDATE users SET first_name=?,last_name=?,email=?,bio=?,occupation=?,avatar_url=?,profile_theme=?,cover_url=?,profile_gallery=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      ).run(
        firstName,
        lastName,
        email,
        bio,
        occupation,
        avatar,
        theme,
        cover,
        JSON.stringify(gallery),
        user.id,
      );
      log(user.id, "updated", "profile", user.id);
      const updated = db
        .prepare(`SELECT ${publicUser} FROM users WHERE id=?`)
        .get(user.id);
      return send(res, 200, { user: updated });
    }
    if (path === "/api/profile/business-application" && req.method === "POST") {
      if (!user) return send(res, 401, { error: "Sign in first." });
      const data = await body(req);
      if (!data.name || !data.category)
        return send(res, 400, {
          error: "Business name and category are required.",
        });
      let image = data.image_url || "/images/impDirectory.png";
      if (
        image.startsWith("data:") &&
        (!image.startsWith("data:image/") || image.length > 3e6)
      )
        return send(res, 400, {
          error: "Business image must be a supported image under 2 MB.",
        });
      image = await persistImage(image, "impact-arlington/businesses");
      const result = db
        .prepare(
          `INSERT INTO companies(owner_id,name,category,description,image_url,website,phone,address) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(
          user.id,
          data.name,
          data.category,
          data.description || "",
          image,
          data.website || "",
          data.phone || "",
          data.address || "",
        );
      db.prepare(
        "UPDATE users SET business_tier='pending',updated_at=CURRENT_TIMESTAMP WHERE id=?",
      ).run(user.id);
      log(user.id, "applied", "company", result.lastInsertRowid);
      return send(res, 201, { ok: true, id: Number(result.lastInsertRowid) });
    }
    if (path === "/api/profile/business" && req.method === "GET") {
      if (!user) return send(res, 401, { error: "Sign in first." });
      const company = db
        .prepare(
          "SELECT * FROM companies WHERE owner_id=? ORDER BY id DESC LIMIT 1",
        )
        .get(user.id);
      if (!company)
        return send(res, 404, { error: "No business profile found." });
      const images = db
        .prepare(
          "SELECT id,image_url FROM company_images WHERE company_id=? ORDER BY id",
        )
        .all(company.id);
      return send(res, 200, { ...company, images });
    }
    if (path === "/api/profile/business" && req.method === "PATCH") {
      if (!user || !["pending", "premium"].includes(user.business_tier))
        return send(res, 403, {
          error: "An approved or pending Business Account is required.",
        });
      const company = db
        .prepare(
          "SELECT * FROM companies WHERE owner_id=? ORDER BY id DESC LIMIT 1",
        )
        .get(user.id);
      if (!company)
        return send(res, 404, { error: "No business profile found." });
      const data = await body(req);
      const name = String(data.name || "").trim();
      const category = String(data.category || "").trim();
      if (!name || !category)
        return send(res, 400, {
          error: "Business name and category are required.",
        });
      let image = String(data.image_url || company.image_url || "");
      if (image.startsWith("data:"))
        image = await persistImage(image, "impact-arlington/businesses");
      const gallery = Array.isArray(data.images) ? data.images.slice(0, 5) : [];
      const stored = [];
      for (const item of gallery) {
        const value = String(item.image_url || item);
        if (!value) continue;
        if (
          value.startsWith("data:") &&
          (!value.startsWith("data:image/") || value.length > 3e6)
        )
          return send(res, 400, {
            error:
              "Each business gallery image must be a supported image under 2 MB.",
          });
        stored.push(
          value.startsWith("data:")
            ? await persistImage(value, "impact-arlington/businesses")
            : value,
        );
      }
      db.exec("BEGIN");
      try {
        db.prepare(
          `UPDATE companies SET name=?,category=?,description=?,image_url=?,website=?,phone=?,address=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(
          name,
          category,
          String(data.description || ""),
          image,
          String(data.website || ""),
          String(data.phone || ""),
          String(data.address || ""),
          company.id,
        );
        db.prepare("DELETE FROM company_images WHERE company_id=?").run(
          company.id,
        );
        const add = db.prepare(
          "INSERT INTO company_images(company_id,image_url) VALUES(?,?)",
        );
        for (const url of stored) add.run(company.id, url);
        log(user.id, "updated", "business profile", company.id);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return send(res, 200, {
        message: "Business profile updated successfully.",
      });
    }
    if (path === "/api/profile/events" && req.method === "GET") {
      if (!user) return send(res, 401, { error: "Sign in first." });
      const saved = db
        .prepare(
          `SELECT events.id,events.title,events.starts_at,events.location FROM saved_events JOIN events ON events.id=saved_events.event_id WHERE saved_events.user_id=? ORDER BY events.starts_at`,
        )
        .all(user.id);
      const attended = db
        .prepare(
          `SELECT events.id,events.title,events.starts_at,COALESCE(event_registrations.points_earned,events.points_awarded) points_awarded FROM event_registrations JOIN events ON events.id=event_registrations.event_id WHERE event_registrations.user_id=? AND event_registrations.attended=1 ORDER BY events.starts_at DESC`,
        )
        .all(user.id);
      return send(res, 200, { saved, attended });
    }
    if (path === "/api/community-events" && req.method === "GET") {
      const viewer = user?.id || 0;
      const events = db
        .prepare(
          `SELECT events.id,events.title,events.description,events.category,events.image_url,events.location,events.starts_at,events.ends_at,events.capacity,events.points_awarded,events.featured,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id=events.id) attendee_count,
        (SELECT COUNT(*) FROM event_likes WHERE event_id=events.id) like_count,
        EXISTS(SELECT 1 FROM event_registrations WHERE event_id=events.id AND user_id=?) registered,
        EXISTS(SELECT 1 FROM saved_events WHERE event_id=events.id AND user_id=?) saved,
        EXISTS(SELECT 1 FROM event_likes WHERE event_id=events.id AND user_id=?) liked,
        EXISTS(SELECT 1 FROM event_registrations WHERE event_id=events.id AND user_id=? AND attended=1) attended,
        (SELECT points_earned FROM event_registrations WHERE event_id=events.id AND user_id=? AND attended=1) earned_points
        FROM events WHERE status='approved' ORDER BY featured DESC,starts_at`,
        )
        .all(viewer, viewer, viewer, viewer, viewer);
      const comments = db.prepare(
        `SELECT event_comments.id,event_comments.user_id,event_comments.body,event_comments.created_at,users.first_name,users.last_name,users.avatar_url FROM event_comments JOIN users ON users.id=event_comments.user_id WHERE event_comments.event_id=? ORDER BY event_comments.id DESC LIMIT 6`,
      );
      return send(
        res,
        200,
        events.map((event) => ({ ...event, comments: comments.all(event.id) })),
      );
    }
    if (path === "/api/community-events" && req.method === "POST") {
      const canCreate =
        user &&
        (["admin", "board"].includes(user.role) ||
          user.business_tier === "premium");
      if (!canCreate)
        return send(res, 403, {
          error:
            "Only administrators and approved Business Accounts can create events.",
        });
      const data = await body(req);
      if (!data.title || !data.description || !data.location || !data.starts_at)
        return send(res, 400, {
          error: "Title, description, location, and start date are required.",
        });
      const status = ["admin", "board"].includes(user.role)
        ? "approved"
        : "pending";
      const code = String(
        data.attendance_code || randomBytes(4).toString("hex"),
      )
        .trim()
        .toUpperCase();
      let image = String(data.image_url || "");
      if (image.startsWith("data:"))
        image = await persistImage(image, "impact-arlington/events");
      const result = db
        .prepare(
          `INSERT INTO events(creator_id,title,description,category,image_url,location,starts_at,ends_at,capacity,attendance_code,points_awarded,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          user.id,
          data.title,
          data.description,
          data.category || "Community",
          image,
          data.location,
          data.starts_at,
          data.ends_at || null,
          data.capacity || null,
          code,
          Number(data.points_awarded) || 50,
          status,
        );
      if (status === "approved") notifyEvent(Number(result.lastInsertRowid));
      log(user.id, "created", "event", Number(result.lastInsertRowid), status);
      return send(res, 201, {
        id: Number(result.lastInsertRowid),
        status,
        attendance_code: code,
      });
    }
    if (path === "/api/member-actions" && req.method === "GET") {
      if (!user)
        return send(res, 401, { error: "Sign in to view member connections." });
      return send(res, 200, {
        connections: db
          .prepare("SELECT member_ref FROM member_connections WHERE user_id=?")
          .all(user.id)
          .map((item) => item.member_ref),
      });
    }
    if (path === "/api/community-members" && req.method === "GET") {
      const members = db
        .prepare(
          `SELECT users.id,users.first_name,users.last_name,users.avatar_url,users.bio,users.occupation,users.role,users.business_tier,companies.name company,employees.title position FROM users LEFT JOIN companies ON companies.id=(SELECT id FROM companies WHERE owner_id=users.id AND status='approved' ORDER BY id LIMIT 1) LEFT JOIN employees ON employees.user_id=users.id AND employees.status='approved' WHERE users.status='active' ORDER BY users.first_name,users.last_name,users.id`,
        )
        .all();
      return send(
        res,
        200,
        members.map((member) => ({
          ...member,
          ref: `user-${member.id}`,
          name: `${member.first_name} ${member.last_name}`,
          img:
            member.avatar_url ||
            `https://i.pravatar.cc/300?u=impact-${member.id}`,
          company: member.company || "Impact Arlington Community",
          position: member.position || `${member.role} member`,
        })),
      );
    }
    const memberProfile = path.match(/^\/api\/community-members\/(\d+)$/);
    if (memberProfile && req.method === "GET") {
      const id = Number(memberProfile[1]);
      const member = db
        .prepare(
          `SELECT id,first_name,last_name,avatar_url,bio,occupation,profile_theme,cover_url,profile_gallery,sponsor_badge,created_at,
        (SELECT name FROM companies WHERE owner_id=users.id AND status='approved' ORDER BY id LIMIT 1) company
        FROM users WHERE id=? AND status='active'`,
        )
        .get(id);
      if (!member)
        return send(res, 404, {
          error: "This member profile is no longer available.",
        });
      const connections = db
        .prepare(
          `SELECT users.id,users.first_name,users.last_name,users.avatar_url FROM member_connections JOIN users ON member_ref='user-'||users.id WHERE user_id=? AND users.status='active' ORDER BY member_connections.created_at DESC,users.id DESC LIMIT 6`,
        )
        .all(id);
      const connectionCount = db
        .prepare(
          `SELECT COUNT(*) total FROM member_connections JOIN users ON member_ref='user-'||users.id WHERE user_id=? AND users.status='active'`,
        )
        .get(id).total;
      const followerCount = db
        .prepare(
          `SELECT COUNT(*) total FROM member_connections JOIN users ON users.id=user_id WHERE member_ref=? AND users.status='active'`,
        )
        .get(`user-${id}`).total;
      const events = db
        .prepare(
          `SELECT events.id,events.title,events.starts_at,events.location,event_registrations.attended FROM event_registrations JOIN events ON events.id=event_id WHERE user_id=? AND events.status='approved' AND (attended=1 OR datetime(events.starts_at)>=datetime('now')) ORDER BY attended ASC,events.starts_at DESC LIMIT 3`,
        )
        .all(id);
      const earned = db
        .prepare(
          "SELECT COALESCE(SUM(points_awarded),0) total FROM incentive_claims WHERE user_id=?",
        )
        .get(id).total;
      const attendance = db
        .prepare(
          "SELECT COALESCE(SUM(COALESCE(event_registrations.points_earned,events.points_awarded)),0) total FROM event_registrations JOIN events ON events.id=event_id WHERE user_id=? AND attended=1",
        )
        .get(id).total;
      return send(res, 200, {
        member,
        connections,
        connectionCount,
        followerCount,
        events,
        earnedPoints: earned + attendance,
      });
    }
    const notificationRoute = path.match(/^\/api\/notifications(?:\/(\d+))?$/);
    if (notificationRoute) {
      if (!user)
        return send(res, 401, { error: "Sign in to view notifications." });
      const id = notificationRoute[1];
      if (req.method === "GET" && !id)
        return send(
          res,
          200,
          db
            .prepare(
              "SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC",
            )
            .all(user.id),
        );
      if (req.method === "DELETE") {
        if (id) {
          const result = db
            .prepare("DELETE FROM notifications WHERE id=? AND user_id=?")
            .run(Number(id), user.id);
          if (!result.changes)
            return send(res, 404, { error: "Notification not found." });
        } else
          db.prepare("DELETE FROM notifications WHERE user_id=?").run(user.id);
        return send(res, 200, { ok: true });
      }
    }
    const clearMessages = path.match(/^\/api\/messages(?:\/(\d+))?$/);
    if (clearMessages && req.method === "DELETE") {
      if (!user) return send(res, 401, { error: "Sign in to clear messages." });
      if (clearMessages[1]) {
        const result = db
          .prepare("DELETE FROM direct_messages WHERE id=? AND recipient_id=?")
          .run(Number(clearMessages[1]), user.id);
        if (!result.changes)
          return send(res, 404, { error: "Message not found in your inbox." });
      } else
        db.prepare("DELETE FROM direct_messages WHERE recipient_id=?").run(
          user.id,
        );
      return send(res, 200, { ok: true });
    }
    if (path === "/api/profile/social" && req.method === "GET") {
      if (!user)
        return send(res, 401, {
          error: "Sign in to view your community inbox.",
        });
      const invitations = db
        .prepare(
          `SELECT event_invitations.id,event_invitations.created_at,events.title,events.starts_at,users.first_name,users.last_name FROM event_invitations JOIN events ON events.id=event_invitations.event_id JOIN users ON users.id=event_invitations.sender_id WHERE event_invitations.recipient_id=? ORDER BY event_invitations.id DESC LIMIT 10`,
        )
        .all(user.id);
      const messages = db
        .prepare(
          `SELECT direct_messages.id,direct_messages.sender_id,direct_messages.body,direct_messages.created_at,users.first_name,users.last_name,users.avatar_url FROM direct_messages JOIN users ON users.id=direct_messages.sender_id WHERE direct_messages.recipient_id=? ORDER BY direct_messages.id DESC`,
        )
        .all(user.id);
      const connections = db
        .prepare(
          `SELECT users.id,users.first_name,users.last_name,users.avatar_url FROM member_connections JOIN users ON member_connections.member_ref='user-'||users.id WHERE member_connections.user_id=? AND users.status='active'`,
        )
        .all(user.id);
      const followers = db
        .prepare(
          `SELECT users.id,users.first_name,users.last_name,users.avatar_url FROM member_connections JOIN users ON users.id=member_connections.user_id WHERE member_connections.member_ref=? AND users.status='active'`,
        )
        .all(`user-${user.id}`);
      const earned = db
        .prepare(
          "SELECT COALESCE(SUM(points_awarded),0) total FROM incentive_claims WHERE user_id=?",
        )
        .get(user.id).total;
      const attendance = db
        .prepare(
          "SELECT COALESCE(SUM(COALESCE(event_registrations.points_earned,events.points_awarded)),0) total FROM event_registrations JOIN events ON events.id=event_id WHERE user_id=? AND attended=1",
        )
        .get(user.id).total;
      return send(res, 200, {
        invitations,
        messages,
        connections,
        followers,
        earnedPoints: earned + attendance,
      });
    }
    const messageReply = path.match(/^\/api\/messages\/(\d+)\/reply$/);
    if (messageReply && req.method === "POST") {
      if (!user)
        return send(res, 401, { error: "Sign in to reply to a message." });
      const original = db
        .prepare(
          `SELECT direct_messages.sender_id,users.first_name,users.last_name,users.status FROM direct_messages JOIN users ON users.id=direct_messages.sender_id WHERE direct_messages.id=? AND direct_messages.recipient_id=?`,
        )
        .get(Number(messageReply[1]), user.id);
      if (!original)
        return send(res, 404, { error: "Message not found in your inbox." });
      if (original.status !== "active")
        return send(res, 409, {
          error: "This member is no longer available to receive messages.",
        });
      const data = await body(req);
      const text = typeof data.body === "string" ? data.body.trim() : "";
      if (!text || text.length > 1000)
        return send(res, 400, {
          error: "Write a reply between 1 and 1,000 characters.",
        });
      const recipientName = `${original.first_name} ${original.last_name}`;
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = db
          .prepare(
            "INSERT INTO direct_messages(sender_id,recipient_id,member_ref,member_name,body) VALUES(?,?,?,?,?)",
          )
          .run(
            user.id,
            original.sender_id,
            `user-${original.sender_id}`,
            recipientName,
            text,
          );
        db.prepare(
          "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
        ).run(
          original.sender_id,
          "direct-message",
          `${user.first_name} ${user.last_name} replied to your message.`,
        );
        log(
          user.id,
          "replied",
          "message",
          Number(messageReply[1]),
          recipientName,
        );
        db.exec("COMMIT");
        return send(res, 201, {
          id: Number(result.lastInsertRowid),
          message: `Reply sent to ${recipientName}.`,
        });
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    const memberAction = path.match(
      /^\/api\/members\/([^/]+)\/(connect|invite|message)$/,
    );
    if (memberAction && req.method === "POST") {
      if (!user)
        return send(res, 401, { error: "Sign in to connect with members." });
      const memberRef = decodeURIComponent(memberAction[1]);
      const action = memberAction[2];
      const data = await body(req);
      const memberName = String(data.member_name || "Community member")
        .trim()
        .slice(0, 100);
      const recipientId = memberRef.startsWith("user-")
        ? Number(memberRef.slice(5))
        : null;
      if (recipientId === user.id)
        return send(res, 400, { error: "Choose another community member." });
      if (action === "connect") {
        const exists = db
          .prepare(
            "SELECT 1 FROM member_connections WHERE user_id=? AND member_ref=?",
          )
          .get(user.id, memberRef);
        if (exists)
          db.prepare(
            "DELETE FROM member_connections WHERE user_id=? AND member_ref=?",
          ).run(user.id, memberRef);
        else
          db.prepare(
            "INSERT INTO member_connections(user_id,member_ref,member_name) VALUES(?,?,?)",
          ).run(user.id, memberRef, memberName);
        log(
          user.id,
          exists ? "removed connection" : "connected",
          "member",
          null,
          memberName,
        );
        return send(res, 200, { connected: !exists });
      }
      if (action === "invite") {
        const eventId = Number(data.event_id);
        const event = db
          .prepare(
            "SELECT id,title FROM events WHERE id=? AND status='approved'",
          )
          .get(eventId);
        if (!event)
          return send(res, 404, { error: "Choose an available event." });
        db.prepare(
          "INSERT OR IGNORE INTO event_invitations(sender_id,recipient_id,member_ref,member_name,event_id) VALUES(?,?,?,?,?)",
        ).run(user.id, recipientId, memberRef, memberName, eventId);
        if (recipientId)
          db.prepare(
            "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
          ).run(
            recipientId,
            "event-invitation",
            `${user.first_name} ${user.last_name} invited you to ${event.title}.`,
          );
        log(
          user.id,
          "invited",
          "member",
          eventId,
          `${memberName} to ${event.title}`,
        );
        return send(res, 201, {
          message: `Invitation to ${event.title} sent to ${memberName}.`,
        });
      }
      const text = String(data.body || "").trim();
      if (!text || text.length > 1000)
        return send(res, 400, {
          error: "Write a message between 1 and 1,000 characters.",
        });
      db.prepare(
        "INSERT INTO direct_messages(sender_id,recipient_id,member_ref,member_name,body) VALUES(?,?,?,?,?)",
      ).run(user.id, recipientId, memberRef, memberName, text);
      if (recipientId)
        db.prepare(
          "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
        ).run(
          recipientId,
          "direct-message",
          `${user.first_name} ${user.last_name} sent you a message.`,
        );
      log(user.id, "messaged", "member", null, memberName);
      return send(res, 201, { message: `Message sent to ${memberName}.` });
    }
    if (path === "/api/directory" && req.method === "GET") {
      const businesses = db
        .prepare(
          `SELECT id,name,category,description,image_url,website,phone,address,verified,spotlight_position,created_at FROM companies WHERE status='approved' ORDER BY category,CASE WHEN spotlight_position IS NULL THEN 1 ELSE 0 END,spotlight_position,name`,
        )
        .all();
      return send(res, 200, businesses);
    }
    if (path === "/api/community-rewards" && req.method === "GET") {
      const viewer = user?.id || 0;
      const rewards = db
        .prepare(
          `SELECT rewards.id,rewards.name,rewards.description,rewards.points_cost,rewards.inventory,rewards.image_url,rewards.sponsor_name,rewards.expires_at,
        EXISTS(SELECT 1 FROM reward_redemptions WHERE reward_id=rewards.id AND user_id=?) redeemed
        FROM rewards WHERE status='approved' AND active=1 AND (expires_at IS NULL OR expires_at='' OR expires_at>datetime('now')) ORDER BY inventory>0 DESC,points_cost,rewards.id DESC`,
        )
        .all(viewer);
      return send(res, 200, rewards);
    }
    if (path === "/api/post-video" && req.method === "POST") {
      if (user?.role !== "admin")
        return send(res, 403, {
          error: "Administrator access required to upload a post video.",
        });
      const data = await body(req, 30e6);
      if (
        typeof data.video !== "string" ||
        !/^data:video\/(mp4|webm);base64,[A-Za-z0-9+/=]+$/.test(data.video) ||
        data.video.length > 28e6 ||
        !Number.isFinite(data.duration) ||
        data.duration <= 0 ||
        data.duration > 3600
      )
        return send(res, 400, {
          error: "Choose an MP4 or WebM video up to 20 MB and one hour long.",
        });
      const stored = await persistVideo(
        data.video,
        data.duration,
        "impact-arlington/posts",
      );
      if (stored.duration > 3600)
        return send(res, 400, { error: "Videos must be one hour or shorter." });
      return send(res, 201, { video_url: stored.url });
    }
    if (path === "/api/community-posts" && req.method === "GET") {
      const viewer = user?.id || 0;
      const posts = db
        .prepare(
          `SELECT posts.id,posts.title,posts.body,posts.category,posts.image_url,posts.video_url,posts.featured,posts.created_at,users.first_name,users.last_name,users.avatar_url,
        (SELECT COUNT(*) FROM post_likes WHERE post_id=posts.id) like_count,(SELECT COUNT(*) FROM post_shares WHERE post_id=posts.id) share_count,
        EXISTS(SELECT 1 FROM post_likes WHERE post_id=posts.id AND user_id=?) liked
        FROM posts JOIN users ON users.id=posts.author_id WHERE posts.status='approved' ORDER BY posts.featured DESC,posts.id DESC`,
        )
        .all(viewer);
      const comments = db.prepare(
        `SELECT post_comments.id,post_comments.user_id,post_comments.body,post_comments.created_at,users.first_name,users.last_name,users.avatar_url FROM post_comments JOIN users ON users.id=post_comments.user_id WHERE post_comments.post_id=? ORDER BY post_comments.id DESC LIMIT 8`,
      );
      return send(
        res,
        200,
        posts.map((post) => ({ ...post, comments: comments.all(post.id) })),
      );
    }
    const commentAction = path.match(
      /^\/api\/(posts|events)\/(\d+)\/comments\/(\d+)$/,
    );
    if (commentAction && ["PATCH", "DELETE"].includes(req.method)) {
      if (!user)
        return send(res, 401, { error: "Sign in to manage your comments." });
      const table =
        commentAction[1] === "posts" ? "post_comments" : "event_comments";
      const parentColumn =
        commentAction[1] === "posts" ? "post_id" : "event_id";
      const parentId = Number(commentAction[2]);
      const commentId = Number(commentAction[3]);
      const comment = db
        .prepare(
          `SELECT id,user_id FROM ${table} WHERE id=? AND ${parentColumn}=?`,
        )
        .get(commentId, parentId);
      if (!comment) return send(res, 404, { error: "Comment not found." });
      if (comment.user_id !== user.id)
        return send(res, 403, {
          error: "You can only edit or delete your own comments.",
        });
      if (req.method === "DELETE") {
        db.prepare(
          `DELETE FROM ${table} WHERE id=? AND user_id=? AND ${parentColumn}=?`,
        ).run(commentId, user.id, parentId);
        log(
          user.id,
          "deleted comment",
          commentAction[1] === "posts" ? "post" : "event",
          parentId,
        );
        return send(res, 200, { id: commentId, message: "Comment deleted." });
      }
      const data = await body(req);
      const text = typeof data.body === "string" ? data.body.trim() : "";
      if (!text || text.length > 500)
        return send(res, 400, {
          error: "Comment must be between 1 and 500 characters.",
        });
      const result = db
        .prepare(
          `UPDATE ${table} SET body=? WHERE id=? AND user_id=? AND ${parentColumn}=?`,
        )
        .run(text, commentId, user.id, parentId);
      if (!result.changes)
        return send(res, 404, { error: "Comment not found." });
      log(
        user.id,
        "edited comment",
        commentAction[1] === "posts" ? "post" : "event",
        parentId,
      );
      return send(res, 200, {
        id: commentId,
        body: text,
        message: "Comment updated.",
      });
    }
    const postAction = path.match(
      /^\/api\/posts\/(\d+)\/(like|comment|share)$/,
    );
    if (postAction && req.method === "POST") {
      if (!user)
        return send(res, 401, {
          error: "Sign in to interact with community posts.",
        });
      const postId = Number(postAction[1]);
      const action = postAction[2];
      const post = db
        .prepare("SELECT id,title FROM posts WHERE id=? AND status='approved'")
        .get(postId);
      if (!post) return send(res, 404, { error: "Post not found." });
      if (action === "like") {
        const exists = db
          .prepare("SELECT 1 FROM post_likes WHERE post_id=? AND user_id=?")
          .get(postId, user.id);
        if (exists)
          db.prepare(
            "DELETE FROM post_likes WHERE post_id=? AND user_id=?",
          ).run(postId, user.id);
        else
          db.prepare("INSERT INTO post_likes(post_id,user_id) VALUES(?,?)").run(
            postId,
            user.id,
          );
        return send(res, 200, { liked: !exists });
      }
      if (action === "share") {
        db.prepare(
          "INSERT OR IGNORE INTO post_shares(post_id,user_id) VALUES(?,?)",
        ).run(postId, user.id);
        log(user.id, "shared", "post", postId);
        return send(res, 200, { message: "Post marked as shared." });
      }
      const data = await body(req);
      const comment = String(data.body || "").trim();
      if (!comment || comment.length > 500)
        return send(res, 400, {
          error: "Comment must be between 1 and 500 characters.",
        });
      const result = db
        .prepare(
          "INSERT INTO post_comments(post_id,user_id,body) VALUES(?,?,?)",
        )
        .run(postId, user.id, comment);
      log(user.id, "commented", "post", postId);
      return send(res, 201, { id: Number(result.lastInsertRowid) });
    }
    if (path === "/api/profile/rewards" && req.method === "GET") {
      if (!user)
        return send(res, 401, { error: "Sign in to view your rewards." });
      const redeemed = db
        .prepare(
          `SELECT reward_redemptions.id,reward_redemptions.points_spent,reward_redemptions.created_at,rewards.name,rewards.image_url,rewards.sponsor_name
        FROM reward_redemptions JOIN rewards ON rewards.id=reward_redemptions.reward_id WHERE reward_redemptions.user_id=? ORDER BY reward_redemptions.id DESC`,
        )
        .all(user.id);
      const donations = db
        .prepare(
          `SELECT id,name,status,admin_feedback,created_at FROM rewards WHERE sponsor_id=? ORDER BY id DESC`,
        )
        .all(user.id);
      return send(res, 200, { redeemed, donations });
    }
    if (path === "/api/rewards/donate" && req.method === "POST") {
      if (!user)
        return send(res, 401, {
          error: "Sign in to apply to donate a reward.",
        });
      const data = await body(req);
      const name = String(data.name || "").trim();
      const description = String(data.description || "").trim();
      const sponsorName = String(
        data.sponsor_name || `${user.first_name} ${user.last_name}`,
      ).trim();
      const pointsCost = Number(data.points_cost);
      const inventory = Number(data.inventory);
      let image = String(data.image_url || "");
      if (
        !name ||
        !description ||
        data.points_cost === null ||
        String(data.points_cost ?? "").trim() === "" ||
        !Number.isInteger(pointsCost) ||
        pointsCost < 0 ||
        !Number.isInteger(inventory) ||
        inventory < 1
      )
        return send(res, 400, {
          error:
            "Name, description, a point value of 0 or more, and a positive available count are required.",
        });
      if (
        image.startsWith("data:") &&
        (!image.startsWith("data:image/") || image.length > 3e6)
      )
        return send(res, 400, {
          error: "Reward image must be a supported image under 2 MB.",
        });
      if (image) image = await persistImage(image, "impact-arlington/rewards");
      const result = db
        .prepare(
          `INSERT INTO rewards(name,description,points_cost,inventory,image_url,sponsor_name,sponsor_id,status) VALUES(?,?,?,?,?,?,?,'pending')`,
        )
        .run(
          name,
          description,
          pointsCost,
          inventory,
          image,
          sponsorName,
          user.id,
        );
      db.prepare(
        "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
      ).run(
        user.id,
        "reward-donation",
        "Your reward donation application was sent for review.",
      );
      log(
        user.id,
        "applied to donate",
        "reward",
        Number(result.lastInsertRowid),
        sponsorName,
      );
      return send(res, 201, {
        message:
          "Your reward donation was sent to the admin team for approval.",
      });
    }
    const rewardRedeem = path.match(/^\/api\/rewards\/(\d+)\/redeem$/);
    if (rewardRedeem && req.method === "POST") {
      if (!user)
        return send(res, 401, { error: "Sign in to redeem a reward." });
      const rewardId = Number(rewardRedeem[1]);
      db.exec("BEGIN IMMEDIATE");
      try {
        const reward = db
          .prepare(
            "SELECT * FROM rewards WHERE id=? AND status='approved' AND active=1",
          )
          .get(rewardId);
        if (!reward) {
          db.exec("ROLLBACK");
          return send(res, 404, {
            error: "This reward is no longer available.",
          });
        }
        if (Number(reward.inventory) <= 0) {
          db.exec("ROLLBACK");
          return send(res, 409, {
            error: "This reward has already been fully claimed.",
          });
        }
        if (
          db
            .prepare(
              "SELECT 1 FROM reward_redemptions WHERE reward_id=? AND user_id=?",
            )
            .get(rewardId, user.id)
        ) {
          db.exec("ROLLBACK");
          return send(res, 409, { error: "You already redeemed this reward." });
        }
        const current = db
          .prepare("SELECT points FROM users WHERE id=?")
          .get(user.id);
        if (!current || current.points < reward.points_cost) {
          db.exec("ROLLBACK");
          return send(res, 409, {
            error: `You need ${Math.max(0, reward.points_cost - (current?.points || 0))} more points for this reward.`,
          });
        }
        db.prepare(
          "UPDATE users SET points=points-?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        ).run(reward.points_cost, user.id);
        db.prepare(
          "UPDATE rewards SET inventory=inventory-1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND inventory>0",
        ).run(rewardId);
        db.prepare(
          "INSERT INTO reward_redemptions(reward_id,user_id,points_spent) VALUES(?,?,?)",
        ).run(rewardId, user.id, reward.points_cost);
        db.prepare(
          "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
        ).run(
          user.id,
          "reward",
          `You redeemed ${reward.name} for ${reward.points_cost} points.`,
        );
        log(
          user.id,
          "redeemed",
          "reward",
          rewardId,
          `${reward.points_cost} points`,
        );
        db.exec("COMMIT");
        const updated = db
          .prepare(`SELECT ${publicUser} FROM users WHERE id=?`)
          .get(user.id);
        return send(res, 200, {
          message: `${reward.name} is now in your rewards.`,
          user: updated,
        });
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* transaction already closed */
        }
        throw error;
      }
    }
    const eventAction = path.match(
      /^\/api\/events\/(\d+)\/(register|save|like|comment|attendance)$/,
    );
    if (eventAction && req.method === "POST") {
      if (!user)
        return send(res, 401, { error: "Sign in to interact with events." });
      const eventId = Number(eventAction[1]);
      const action = eventAction[2];
      const event = db
        .prepare("SELECT * FROM events WHERE id=? AND status='approved'")
        .get(eventId);
      if (!event) return send(res, 404, { error: "Event not found." });
      if (action === "register") {
        const existing = db
          .prepare(
            "SELECT attended FROM event_registrations WHERE user_id=? AND event_id=?",
          )
          .get(user.id, eventId);
        if (existing)
          return send(res, 200, {
            registered: true,
            attended: Boolean(existing.attended),
          });
        db.prepare(
          "INSERT INTO event_registrations(user_id,event_id) VALUES(?,?)",
        ).run(user.id, eventId);
        log(user.id, "registered", "event", eventId);
        return send(res, 201, { registered: true });
      }
      if (action === "save" || action === "like") {
        const table = action === "save" ? "saved_events" : "event_likes";
        const exists = db
          .prepare(`SELECT 1 FROM ${table} WHERE user_id=? AND event_id=?`)
          .get(user.id, eventId);
        if (exists)
          db.prepare(`DELETE FROM ${table} WHERE user_id=? AND event_id=?`).run(
            user.id,
            eventId,
          );
        else
          db.prepare(`INSERT INTO ${table}(user_id,event_id) VALUES(?,?)`).run(
            user.id,
            eventId,
          );
        return send(res, 200, { active: !exists });
      }
      if (action === "comment") {
        const data = await body(req);
        const comment = String(data.body || "").trim();
        if (!comment || comment.length > 500)
          return send(res, 400, {
            error: "Comment must be between 1 and 500 characters.",
          });
        const result = db
          .prepare(
            "INSERT INTO event_comments(event_id,user_id,body) VALUES(?,?,?)",
          )
          .run(eventId, user.id, comment);
        log(user.id, "commented", "event", eventId);
        return send(res, 201, { id: Number(result.lastInsertRowid) });
      }
      if (action === "attendance") {
        const data = await body(req);
        if (
          String(data.code || "")
            .trim()
            .toUpperCase() !== String(event.attendance_code).toUpperCase()
        )
          return send(res, 400, {
            error: "That attendance code is not valid for this event.",
          });
        const prior = db
          .prepare(
            "SELECT attended FROM event_registrations WHERE user_id=? AND event_id=?",
          )
          .get(user.id, eventId);
        if (prior?.attended)
          return send(res, 409, {
            error: "You already earned points for this event.",
          });
        db.exec("BEGIN");
        try {
          db.prepare(
            `INSERT INTO event_registrations(user_id,event_id,attended,points_earned) VALUES(?,?,1,?) ON CONFLICT(user_id,event_id) DO UPDATE SET attended=1,points_earned=excluded.points_earned`,
          ).run(user.id, eventId, event.points_awarded);
          db.prepare(
            "UPDATE users SET points=points+?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
          ).run(event.points_awarded, user.id);
          db.prepare(
            "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
          ).run(
            user.id,
            "reward",
            `You earned ${event.points_awarded} points at ${event.title}.`,
          );
          log(
            user.id,
            "attended",
            "event",
            eventId,
            `${event.points_awarded} points`,
          );
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        const updated = db
          .prepare(`SELECT ${publicUser} FROM users WHERE id=?`)
          .get(user.id);
        return send(res, 200, {
          message: `Attendance confirmed! You earned ${event.points_awarded} points.`,
          user: updated,
          event: {
            id: event.id,
            title: event.title,
            points_awarded: event.points_awarded,
          },
        });
      }
    }
    if (path === "/api/dashboard/summary" && req.method === "GET") {
      if (!user || !["admin", "board"].includes(user.role))
        return send(res, 403, { error: "Admin access required." });
      const counts = Object.fromEntries(
        [...allowedTables].map((t) => [
          t,
          db.prepare(`SELECT COUNT(*) count FROM ${t}`).get().count,
        ]),
      );
      counts.redemptions = db
        .prepare("SELECT COUNT(*) count FROM reward_redemptions")
        .get().count;
      const pending = {
        posts: db
          .prepare("SELECT COUNT(*) count FROM posts WHERE status='pending'")
          .get().count,
        events: db
          .prepare("SELECT COUNT(*) count FROM events WHERE status='pending'")
          .get().count,
        rewards: db
          .prepare("SELECT COUNT(*) count FROM rewards WHERE status='pending'")
          .get().count,
        businesses: db
          .prepare(
            "SELECT COUNT(*) count FROM companies WHERE status='pending'",
          )
          .get().count,
        employees: db
          .prepare(
            "SELECT COUNT(*) count FROM employees WHERE status='pending'",
          )
          .get().count,
      };
      const activity = db
        .prepare(
          "SELECT activity_log.*, users.first_name, users.last_name FROM activity_log LEFT JOIN users ON users.id=actor_id ORDER BY activity_log.id DESC LIMIT 8",
        )
        .all();
      return send(res, 200, { counts, pending, activity });
    }
    const match = path.match(
      /^\/api\/(events|posts|rewards|companies|users|employees)(?:\/(\d+))?$/,
    );
    if (match && allowedTables.has(match[1])) {
      const [_, table, id] = match;
      if (req.method === "GET") {
        if (
          ["users", "events", "rewards"].includes(table) &&
          (!user || !["admin", "board"].includes(user.role))
        )
          return send(res, 403, { error: "Admin access required." });
        const where = id ? " WHERE id=?" : "";
        const query = `SELECT ${table === "users" ? publicUser : "*"} FROM ${table}${where} ORDER BY id DESC`;
        const result = id
          ? db.prepare(query).get(Number(id))
          : db.prepare(query).all();
        return result
          ? send(res, 200, result)
          : send(res, 404, { error: "Not found." });
      }
      if (!user || !["admin", "board"].includes(user.role))
        return send(res, 403, { error: "Admin access required." });
      if (req.method === "POST") {
        if (table === "posts" && user.role !== "admin")
          return send(res, 403, {
            error: "Only administrators can create posts.",
          });
        const payload = await body(req);
        const data = fields(table, payload);
        if (table === "events" && data.points_awarded === undefined)
          data.points_awarded = 50;
        if (
          table === "users" &&
          data.occupation !== undefined &&
          (typeof data.occupation !== "string" ||
            data.occupation.trim().length > 100)
        )
          return send(res, 400, {
            error: "Occupation must be text of 100 characters or fewer.",
          });
        if (table === "users")
          data.password_hash = hashPassword(
            String(payload.password || randomBytes(18).toString("base64url")),
          );
        if (table === "companies" && data.image_url)
          data.image_url = await persistImage(
            data.image_url,
            "impact-arlington/businesses",
          );
        if (table === "rewards") {
          if (
            data.points_cost !== undefined &&
            (data.points_cost === null ||
              String(data.points_cost).trim() === "" ||
              !Number.isInteger(Number(data.points_cost)) ||
              Number(data.points_cost) < 0)
          )
            return send(res, 400, {
              error: "Reward point cost must be a whole number of 0 or more.",
            });
          if (data.image_url)
            data.image_url = await persistImage(
              data.image_url,
              "impact-arlington/rewards",
            );
          data.sponsor_id = data.sponsor_id || user.id;
          data.sponsor_name = data.sponsor_name || "Impact Arlington";
          data.status = "approved";
        }
        if (table === "posts") {
          const videoError = postVideoError(data);
          if (videoError) return send(res, 400, { error: videoError });
          data.author_id = user.id;
          data.status = "approved";
          if (data.image_url?.startsWith("data:"))
            data.image_url = await persistImage(
              data.image_url,
              "impact-arlington/posts",
            );
        }
        const keys = Object.keys(data);
        if (!keys.length) return send(res, 400, { error: "No valid fields." });
        const result = db
          .prepare(
            `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
          )
          .run(...Object.values(data));
        if (table === "events") notifyEvent(Number(result.lastInsertRowid));
        log(user.id, "created", table, Number(result.lastInsertRowid));
        return send(res, 201, { id: Number(result.lastInsertRowid) });
      }
      if (req.method === "PATCH" && id) {
        if (
          table === "posts" &&
          !db.prepare("SELECT id FROM posts WHERE id=?").get(Number(id))
        )
          return send(res, 404, { error: "Post not found." });
        const previousEvent =
          table === "events"
            ? db.prepare("SELECT status FROM events WHERE id=?").get(Number(id))
            : null;
        const data = fields(table, await body(req));
        if (
          table === "users" &&
          data.occupation !== undefined &&
          (typeof data.occupation !== "string" ||
            data.occupation.trim().length > 100)
        )
          return send(res, 400, {
            error: "Occupation must be text of 100 characters or fewer.",
          });
        if (table === "events") {
          if (!db.prepare("SELECT id FROM events WHERE id=?").get(Number(id)))
            return send(res, 404, { error: "Event not found." });
          for (const field of ["title", "description", "location", "starts_at"])
            if (
              data[field] !== undefined &&
              (typeof data[field] !== "string" || !data[field].trim())
            )
              return send(res, 400, {
                error:
                  "Event title, description, location, and start date cannot be empty.",
              });
          if (data.image_url?.startsWith("data:"))
            data.image_url = await persistImage(
              data.image_url,
              "impact-arlington/events",
            );
        }
        if (table === "posts") {
          const videoError = postVideoError(data);
          if (videoError) return send(res, 400, { error: videoError });
          for (const field of ["title", "body", "category"]) {
            if (
              data[field] !== undefined &&
              (typeof data[field] !== "string" || !data[field].trim())
            )
              return send(res, 400, {
                error: "Post title, message, and category cannot be empty.",
              });
          }
          if (data.body?.length > 3000)
            return send(res, 400, {
              error: "Post message must be 3000 characters or fewer.",
            });
          if (
            data.image_url !== undefined &&
            typeof data.image_url !== "string"
          )
            return send(res, 400, { error: "Post image URL must be text." });
          if (data.image_url?.startsWith("data:")) {
            if (
              !data.image_url.startsWith("data:image/") ||
              data.image_url.length > 3e6
            )
              return send(res, 400, {
                error: "Post image must be a supported image under 2 MB.",
              });
            data.image_url = await persistImage(
              data.image_url,
              "impact-arlington/posts",
            );
          }
        }
        if (table === "companies") {
          const current = db
            .prepare("SELECT * FROM companies WHERE id=?")
            .get(Number(id));
          if (!current) return send(res, 404, { error: "Business not found." });
          if (
            data.image_url &&
            data.image_url.startsWith("data:") &&
            (!data.image_url.startsWith("data:image/") ||
              data.image_url.length > 3e6)
          )
            return send(res, 400, {
              error: "Business image must be a supported image under 2 MB.",
            });
          if (data.image_url)
            data.image_url = await persistImage(
              data.image_url,
              "impact-arlington/businesses",
            );
          if (data.status && data.status !== "approved") {
            data.spotlight_position = null;
            data.featured = 0;
          }
          if (
            data.spotlight_position !== undefined &&
            data.spotlight_position !== null &&
            data.spotlight_position !== ""
          ) {
            const position = Number(data.spotlight_position);
            if (!Number.isInteger(position) || position < 1 || position > 5)
              return send(res, 400, {
                error: "Spotlight position must be between 1 and 5.",
              });
            if ((data.status || current.status) !== "approved")
              return send(res, 400, {
                error:
                  "Approve the business before assigning a spotlight slot.",
              });
            const category = data.category || current.category;
            const occupied = db
              .prepare(
                "SELECT id,name FROM companies WHERE category=? AND spotlight_position=? AND id<>?",
              )
              .get(category, position, Number(id));
            if (occupied)
              return send(res, 409, {
                error: `Spotlight slot ${position} is already assigned to ${occupied.name}.`,
              });
            data.spotlight_position = position;
            data.featured = 1;
          } else if (data.spotlight_position !== undefined) {
            data.spotlight_position = null;
            data.featured = 0;
          }
        }
        if (table === "rewards") {
          if (
            data.points_cost !== undefined &&
            (data.points_cost === null ||
              String(data.points_cost).trim() === "" ||
              !Number.isInteger(Number(data.points_cost)) ||
              Number(data.points_cost) < 0)
          )
            return send(res, 400, {
              error: "Reward point cost must be a whole number of 0 or more.",
            });
          const current = db
            .prepare("SELECT * FROM rewards WHERE id=?")
            .get(Number(id));
          if (!current) return send(res, 404, { error: "Reward not found." });
          if (
            data.image_url &&
            data.image_url.startsWith("data:") &&
            (!data.image_url.startsWith("data:image/") ||
              data.image_url.length > 3e6)
          )
            return send(res, 400, {
              error: "Reward image must be a supported image under 2 MB.",
            });
          if (data.image_url)
            data.image_url = await persistImage(
              data.image_url,
              "impact-arlington/rewards",
            );
          if (data.status === "approved" && current.sponsor_id) {
            db.prepare(
              "UPDATE users SET sponsor_badge=1,updated_at=CURRENT_TIMESTAMP WHERE id=?",
            ).run(current.sponsor_id);
            db.prepare(
              "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
            ).run(
              current.sponsor_id,
              "sponsor",
              "Your donated reward was approved. You earned the Sponsor badge!",
            );
          }
          if (data.status === "denied" && current.sponsor_id)
            db.prepare(
              "INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)",
            ).run(
              current.sponsor_id,
              "reward-donation",
              data.admin_feedback ||
                `Your donation application for ${current.name} was not approved.`,
            );
        }
        const keys = Object.keys(data);
        if (!keys.length) return send(res, 400, { error: "No valid fields." });
        db.prepare(
          `UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(",")},updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(...Object.values(data), Number(id));
        if (table === "companies" && data.status) {
          const company = db
            .prepare("SELECT owner_id FROM companies WHERE id=?")
            .get(Number(id));
          if (company)
            db.prepare(
              "UPDATE users SET business_tier=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
            ).run(
              data.status === "approved" ? "premium" : data.status,
              company.owner_id,
            );
        }
        if (
          table === "events" &&
          data.status === "approved" &&
          previousEvent?.status !== "approved"
        )
          notifyEvent(Number(id));
        log(user.id, "updated", table, Number(id));
        return send(res, 200, { ok: true });
      }
      if (req.method === "DELETE" && id) {
        db.prepare(`DELETE FROM ${table} WHERE id=?`).run(Number(id));
        log(user.id, "deleted", table, Number(id));
        return send(res, 200, { ok: true });
      }
    }
    return send(res, 404, { error: "Route not found." });
  } catch (error) {
    console.error(error);
    const conflict = String(error.message).includes("UNIQUE");
    return send(res, conflict ? 409 : 500, {
      error: conflict
        ? "That email or unique value is already in use."
        : "The server could not complete the request.",
    });
  }
});

function createSession(res, userId) {
  const token = randomBytes(32).toString("hex");
  db.prepare(
    "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,datetime('now','+7 days'))",
  ).run(tokenHash(token), userId);
  const user = db
    .prepare(`SELECT ${publicUser} FROM users WHERE id=?`)
    .get(userId);
  return send(res, 200, { token, user });
}
scheduleBackups();
server.listen(PORT, "0.0.0.0", () =>
  console.log(
    `Impact Arlington API listening on 0.0.0.0:${server.address().port}`,
  ),
);
