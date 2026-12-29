/**
 * Preload (node -r) for isolated end-to-end runs ONLY: replaces express-rate-limit
 * with a pass-through so the Playwright suite — which drives many requests from a
 * single IP — measures application behaviour instead of tripping the in-memory
 * limiters (auth 10/min, orders 30/min/tenant, global 120/min). No application
 * code changes; production behaviour is untouched.
 */

'use strict';

const Module = require('module');
const originalLoad = Module._load;
let replaced = 0;

Module._load = function load(request, ...rest) {
  const real = originalLoad.call(this, request, ...rest);
  if (request !== 'express-rate-limit') return real;
  const passThrough = () => {
    replaced++;
    console.log(`[e2e] rate limiter #${replaced} replaced with pass-through (test double)`);
    return (_req, _res, next) => next();
  };
  return Object.assign(passThrough, real, { rateLimit: passThrough, default: passThrough });
};
