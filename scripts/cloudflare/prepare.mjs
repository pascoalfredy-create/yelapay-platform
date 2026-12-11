#!/usr/bin/env node
/**
 * Escreve artifacts/api-server/wrangler.deploy.json (gerado, fora do git) a partir de wrangler.jsonc:
 *  - id do Hyperdrive (YELAPAY_HYPERDRIVE_ID, escrito por hyperdrive.mjs);
 *  - YELAPAY_HOSTNAME (ex.: yelapay.yelaperformance.com) como custom domain, se definido;
 *    sem ele, o Worker fica só em yelapay.<conta>.workers.dev.
 */
import { readFileSync, writeFileSync } from "node:fs";

/** Remove comentários // e /* *\/ de JSONC, respeitando strings. */
function parseJsonc(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (ch === "\\") {
        out += next;
        i++;
      } else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const dir = "artifacts/api-server";
const config = parseJsonc(readFileSync(`${dir}/wrangler.jsonc`, "utf8"));

const id = (process.env.YELAPAY_HYPERDRIVE_ID ?? "").trim();
if (!id) {
  console.error("Falta a variável YELAPAY_HYPERDRIVE_ID");
  process.exit(1);
}
config.hyperdrive[0].id = id;
delete config.hyperdrive[0].localConnectionString;
delete config.$schema;

const host = (process.env.YELAPAY_HOSTNAME ?? "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
if (host) {
  config.routes = [{ pattern: host, custom_domain: true }];
  config.workers_dev = true; // endereço de reserva: yelapay.<conta>.workers.dev
}

writeFileSync(`${dir}/wrangler.deploy.json`, JSON.stringify(config, null, 2));
console.log(`wrangler.deploy.json: hyperdrive ${id.slice(0, 8)}…${host ? `, domínio ${host}` : ", só workers.dev"}`);
