/**
 * Preload (node -r) for isolated end-to-end runs: refuses every outbound TCP
 * connection that is not to the loopback interface, and logs each attempt.
 *
 * Covers everything built on net.Socket — http, https, fetch/undici, the AWS SDK,
 * pg — so WhatsApp, Resend email, Razorpay, outbound webhooks and S3 cannot be
 * reached even if a credential is present. Local DB and local servers still work.
 *
 * EGRESS_LOG=<file> appends one JSON line per blocked attempt.
 */

'use strict';

const net = require('net');
const fs = require('fs');

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
const LOG = process.env.EGRESS_LOG || null;
const original = net.Socket.prototype.connect;

function target(args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];           // node's internal normalised-args form
  if (first && typeof first === 'object') return { path: first.path, host: first.host, port: first.port };
  return { host: typeof args[1] === 'string' ? args[1] : undefined, port: first };
}

net.Socket.prototype.connect = function connect(...args) {
  const t = target(args);
  if (t.path) return original.apply(this, args);       // IPC / named pipe
  const host = t.host || 'localhost';
  if (LOOPBACK.has(host)) return original.apply(this, args);

  const err = Object.assign(new Error(`egress blocked by test harness: ${host}:${t.port}`), { code: 'ECONNREFUSED' });
  if (LOG) fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, host, port: t.port }) + '\n');
  process.nextTick(() => this.destroy(err));
  return this;
};
