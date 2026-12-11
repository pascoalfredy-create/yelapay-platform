// Copia a aplicação web (ficheiros na raiz do repositório) para ./public, que o Worker serve.
import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const out = path.resolve(here, "../public");

const files = ["index.html", "dashboard.html", "demo-api.js", "sw.js", "manifest.json"];

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const f of files) await cp(path.join(root, f), path.join(out, f));
await cp(path.join(root, "fonts"), path.join(out, "fonts"), { recursive: true });
console.log(`public/: ${files.length} ficheiros + fonts/`);
