#!/usr/bin/env node
/**
 * Cria ou actualiza (idempotente) a configuração Hyperdrive «yelapay-db», que liga o Worker ao
 * PostgreSQL do Neon, e escreve o id em $GITHUB_ENV (YELAPAY_HYPERDRIVE_ID).
 *
 * A cache de consultas fica DESLIGADA: saldos e pagamentos têm de ser lidos sempre da base,
 * nunca de uma cópia com segundos de atraso.
 *
 * Variáveis: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, DATABASE_URL (Neon, ligação directa).
 */
import { appendFileSync } from "node:fs";

const need = (name) => {
  const v = (process.env[name] ?? "").trim();
  if (!v) {
    console.error(`Falta a variável ${name}`);
    process.exit(1);
  }
  return v;
};
const token = need("CLOUDFLARE_API_TOKEN");
const account = need("CLOUDFLARE_ACCOUNT_ID");
const db = new URL(need("DATABASE_URL"));
const NAME = "yelapay-db";

const body = {
  name: NAME,
  origin: {
    scheme: "postgres",
    host: db.hostname,
    port: Number(db.port || 5432),
    database: decodeURIComponent(db.pathname.replace(/^\//, "")) || "neondb",
    user: decodeURIComponent(db.username),
    password: decodeURIComponent(db.password),
  },
  caching: { disabled: true },
};
if (!body.origin.user || !body.origin.password) {
  console.error("::error title=Hyperdrive::DATABASE_URL tem de incluir utilizador e palavra-passe");
  process.exit(1);
}

async function cf(method, path, payload) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const err = (json.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ");
    console.error(`::error title=Hyperdrive::${method} ${path} → ${err || `HTTP ${res.status}`}`);
    process.exit(1);
  }
  return json.result;
}

const list = await cf("GET", "/hyperdrive/configs");
const current = (list ?? []).find((c) => c.name === NAME);
const result = current
  ? await cf("PUT", `/hyperdrive/configs/${current.id}`, body)
  : await cf("POST", "/hyperdrive/configs", body);
if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `YELAPAY_HYPERDRIVE_ID=${result.id}\n`);
console.log(
  `Hyperdrive ${NAME} ${current ? "actualizado" : "criado"} (${body.origin.user}@${body.origin.host}/${body.origin.database}, sem cache).`,
);
