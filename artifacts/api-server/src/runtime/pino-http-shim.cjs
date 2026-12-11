// Replaces pino-http on Cloudflare Workers: attaches req.log (used by the error
// handler) without logging every request; Workers observability already does.
const pino = require("./pino-shim.cjs");
function pinoHttp(opts) {
  const logger = (opts && opts.logger) || pino();
  return function (req, _res, next) {
    req.log = logger;
    next();
  };
}
pinoHttp.default = pinoHttp;
pinoHttp.pinoHttp = pinoHttp;
module.exports = pinoHttp;
