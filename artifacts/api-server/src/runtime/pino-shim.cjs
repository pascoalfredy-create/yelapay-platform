// On Cloudflare Workers, pino and pino-http are replaced by these console loggers
// (wrangler.jsonc "alias"). Logs go to Workers observability. The Authorization
// header is never logged.
function make(bindings) {
  const out = (level, sink) => (obj, msg) => {
    const entry = { level, ...bindings };
    if (obj instanceof Error) entry.err = { message: obj.message, stack: obj.stack };
    else if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj)) entry[k] = v instanceof Error ? { message: v.message, stack: v.stack } : v;
    } else if (obj !== undefined) entry.msg = String(obj);
    if (msg) entry.msg = msg;
    sink(JSON.stringify(entry));
  };
  const noop = () => {};
  return {
    level: "info",
    fatal: out("fatal", console.error),
    error: out("error", console.error),
    warn: out("warn", console.warn),
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
    child: (b) => make({ ...bindings, ...b }),
  };
}
function pino() {
  return make({});
}
pino.default = pino;
pino.pino = pino;
module.exports = pino;
