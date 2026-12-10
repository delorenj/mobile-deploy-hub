// Ported from pilot/src/nats.js (33GOD pilot, the harvest worker's client) for the enroll consumer (MOBI-60): the hub ships no
// package manifest and no npm dependency, and its releases are immutable copies of tools/, so it carries this small protocol client
// itself rather than importing across checkouts. Keep it in step with pilot's when either changes.
//
// A small NATS client over node:net, enough for a JetStream pull consumer: CONNECT, PING/PONG, SUB, PUB, MSG and
// HMSG parsing, a request (an inbox reply), consumer create, a pull of one message, and the four acks. px adds no
// runtime dependency (CLAUDE.md), and the official client is a dependency; this is the part of the protocol a worker
// needs, no more. Protocol reference: https://docs.nats.io/reference/reference-protocols/nats-protocol and the
// JetStream API ($JS.API.*). Publishing Bloodbank envelopes stays with bb-emit (schema checks, ids, conventions).
//
// One connection, no reconnect: a worker that loses its connection exits and systemd restarts it (Restart=always).

import { connect as tcp } from "node:net";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";

const CRLF = "\r\n";
const nuid = () => randomBytes(11).toString("hex");

/** Parse the header block of an HMSG: {status, description, headers}. */
export function parseHeaders(text) {
  const lines = text.split(CRLF).filter((l, i) => i === 0 || l);
  const m = /^NATS\/1\.0(?:\s+(\d{3}))?(?:\s+(.*))?$/.exec(lines[0] ?? "");
  const headers = {};
  for (const l of lines.slice(1)) {
    const i = l.indexOf(":");
    if (i > 0) headers[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return { status: m?.[1] ? Number(m[1]) : null, description: m?.[2]?.trim() ?? null, headers };
}

/**
 * The protocol parser, separate from the socket so it can be tested on byte splits: feed() buffers, and each
 * complete op is passed to onOp({op, ...}). MSG/HMSG payloads are byte counts, so the buffer is a Buffer.
 */
export class Parser {
  constructor(onOp) { this.buf = Buffer.alloc(0); this.onOp = onOp; }
  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const eol = this.buf.indexOf(CRLF);
      if (eol < 0) return;
      const line = this.buf.subarray(0, eol).toString("utf8");
      const [op, ...args] = line.split(" ").filter(Boolean);
      const OP = (op ?? "").toUpperCase();
      if (OP === "MSG" || OP === "HMSG") {
        // MSG <subject> <sid> [reply] <#bytes> / HMSG <subject> <sid> [reply] <#hdr> <#total>
        const total = Number(args.at(-1));
        const hdr = OP === "HMSG" ? Number(args.at(-2)) : 0;
        const fixed = OP === "HMSG" ? 4 : 3;
        const reply = args.length === fixed + 1 ? args[2] : null;
        const need = eol + 2 + total + 2;
        if (this.buf.length < need) return;
        const body = this.buf.subarray(eol + 2, eol + 2 + total);
        this.buf = this.buf.subarray(need);
        const head = hdr ? parseHeaders(body.subarray(0, hdr).toString("utf8")) : { status: null, description: null, headers: {} };
        this.onOp({ op: "MSG", subject: args[0], sid: args[1], reply, ...head, data: Buffer.from(body.subarray(hdr)) });
        continue;
      }
      this.buf = this.buf.subarray(eol + 2);
      if (OP === "INFO") this.onOp({ op: "INFO", info: JSON.parse(line.slice(5)) });
      else if (OP === "-ERR") this.onOp({ op: "ERR", error: line.slice(5).replace(/^'|'$/g, "") });
      else if (OP) this.onOp({ op: OP });
    }
  }
}

export class Nats extends EventEmitter {
  /** Connect to nats://host:port. Resolves once the server answered the first PING. */
  static async connect(url = process.env.BLOODBANK_NATS_URL ?? process.env.NATS_URL ?? "nats://127.0.0.1:4222", { name = "mobile-deploy-hub" } = {}) {
    const u = new URL(url);
    const nc = new Nats();
    await nc.#open(u.hostname, Number(u.port || 4222), name);
    return nc;
  }

  #sock = null;
  #subs = new Map(); // sid -> handler(msg)
  #sid = 0;
  #pongs = [];
  #inbox = `_INBOX.${nuid()}`;
  #replies = new Map(); // sid -> {reject, timer}
  closed = false;

  #open(host, port, name) {
    return new Promise((resolve, reject) => {
      const sock = tcp({ host, port });
      this.#sock = sock;
      const parser = new Parser((m) => this.#op(m));
      let ready = false;
      sock.on("data", (c) => parser.feed(c));
      sock.on("error", (err) => { if (!ready) reject(err); else this.emit("error", err); });
      sock.on("close", () => {
        this.closed = true;
        for (const r of this.#replies.values()) { clearTimeout(r.timer); r.reject(new Error("nats connection closed")); }
        this.#replies.clear();
        this.emit("close");
      });
      this.once("info", () => {
        this.#write(`CONNECT ${JSON.stringify({ verbose: false, pedantic: false, headers: true, no_responders: true, lang: "node-hub", version: "1", name })}${CRLF}`);
        this.flush().then(() => { ready = true; resolve(); }, reject);
      });
    });
  }

  #op(m) {
    if (m.op === "INFO") this.emit("info", m.info);
    else if (m.op === "PING") this.#write(`PONG${CRLF}`);
    else if (m.op === "PONG") this.#pongs.shift()?.();
    else if (m.op === "ERR") this.emit("error", new Error(`nats: ${m.error}`));
    else if (m.op === "MSG") this.#subs.get(m.sid)?.(m);
  }

  #write(s) { if (!this.closed) this.#sock.write(s); }

  #subscribe(subject, handler) {
    const sid = String(++this.#sid);
    this.#subs.set(sid, handler);
    this.#write(`SUB ${subject} ${sid}${CRLF}`);
    return sid;
  }

  #unsubscribe(sid) {
    this.#subs.delete(sid);
    this.#write(`UNSUB ${sid}${CRLF}`);
  }

  /** Round trip: resolves when the server has processed everything written before it. */
  flush() { return new Promise((ok) => { this.#pongs.push(ok); this.#write(`PING${CRLF}`); }); }

  publish(subject, data = "", reply = null) {
    if (this.closed) return; // an ack after a stop: the server redelivers it, which is what an unacked message is for
    const body = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === "string" ? data : JSON.stringify(data));
    this.#sock.write(`PUB ${subject}${reply ? ` ${reply}` : ""} ${body.length}${CRLF}`);
    this.#sock.write(body);
    this.#sock.write(CRLF);
  }

  /**
   * Publish and wait for one reply (MSG). A 503 status means no responder. Each request has its own inbox
   * subscription and the reply is routed by sid, never by subject: a JetStream pull delivers the stored message
   * under its ORIGINAL subject (bloodbank.cmd...), not the inbox it was asked on.
   */
  request(subject, data = "", { timeoutMs = 5000 } = {}) {
    const inbox = `${this.#inbox}.${nuid()}`;
    if (this.closed) return Promise.reject(new Error(`nats request ${subject}: the connection is closed`));
    return new Promise((resolve, reject) => {
      let sid = null;
      const settle = () => { clearTimeout(timer); this.#replies.delete(sid); this.#unsubscribe(sid); };
      const timer = setTimeout(() => { settle(); reject(new Error(`nats request ${subject}: timed out after ${timeoutMs}ms`)); }, timeoutMs);
      sid = this.#subscribe(inbox, (m) => { settle(); resolve(m); });
      this.#replies.set(sid, { reject, timer });
      this.publish(subject, data, inbox);
    });
  }

  /** A JetStream API call: JSON in, JSON out; an `error` in the answer throws. */
  async jsApi(subject, body = {}, opts = {}) {
    const m = await this.request(`$JS.API.${subject}`, body, opts);
    if (m.status === 503) throw new Error(`JetStream is not answering ${subject} (no responders)`);
    const out = JSON.parse(m.data.toString("utf8") || "{}");
    if (out.error) { const e = new Error(`JetStream ${subject}: ${out.error.description ?? JSON.stringify(out.error)}`); e.code = out.error.err_code ?? out.error.code; throw e; }
    return out;
  }

  /** Create (or update to) a durable pull consumer. Config keys as in the JetStream API (durations in ns). */
  ensureConsumer(stream, durable, config) {
    return this.jsApi(`CONSUMER.CREATE.${stream}.${durable}`, { stream_name: stream, config: { durable_name: durable, ack_policy: "explicit", ...config } });
  }

  /**
   * Pull the next message (waits up to expiresMs). Resolves {subject, data, reply, ack(), nak(delayMs), term(), working()}
   * or null when nothing came. A 404/408 status is "nothing"; 409 (consumer deleted, leadership change) throws.
   */
  async next(stream, durable, { expiresMs = 25000 } = {}) {
    const m = await this.request(`$JS.API.CONSUMER.MSG.NEXT.${stream}.${durable}`, { batch: 1, expires: expiresMs * 1e6 }, { timeoutMs: expiresMs + 5000 });
    if (m.status === 404 || m.status === 408) return null;
    if (m.status) throw new Error(`pull ${stream}/${durable}: ${m.status} ${m.description ?? ""}`.trim());
    const reply = m.reply;
    const send = (word) => { if (reply) this.publish(reply, word); };
    return {
      subject: m.subject, data: m.data, reply, headers: m.headers,
      ack: () => send("+ACK"),
      nak: (delayMs = 0) => send(delayMs ? `-NAK ${JSON.stringify({ delay: delayMs * 1e6 })}` : "-NAK"),
      term: () => send("+TERM"),
      working: () => send("+WPI"),
    };
  }

  close() { if (!this.closed) { this.closed = true; this.#sock.end(); } }
}
