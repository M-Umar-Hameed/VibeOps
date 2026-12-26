// Server copy of blueprint/firewall.ts plus the ALLOW-COMMAND lift hook (FirewallOptions.lift) and dialect-aware Windows drive exclusion in remoteRule. Keep rule logic in sync with blueprint/.
import fs from "node:fs";
import os from "node:os";
import { DEFAULT_PORT, OLD_PORT } from "../runtime/port.js";

export type Dialect = "posix" | "powershell";
export type FirewallOptions = {
  workspace: string;
  cwd?: string;
  dialect?: Dialect;
  allowHosts?: readonly string[];
  home?: string;
  own?: readonly string[];
  guard?: { dirs: string[]; port: string; allow?: string[] };
  lift?: (hit: LiftHit) => boolean;
};
export type Verdict = { allow: true } | { allow: false; rule: string; reason: string; segment: string };
export type LiftHit = { rule: string; reason: string; name: string; args: readonly string[] };

type Word = { t: "w"; text: string; raw: string; quoted: boolean; dynamic: boolean; glob: boolean };
type Tok = Word | { t: "op"; op: string } | { t: "re"; op: string; dup: boolean };
type Lexed = { toks: Tok[]; subs: string[]; bodies: string[]; end: number };
type Simple = { words: Word[]; redirs: Word[]; inputs: Word[]; docs: Word[]; pipe: number; pid: number; call: boolean };
type Ctx = { dialect: Dialect; depth: number; cwd: string | null; ws: string; win: boolean; home: string; hosts: string[]; tmp: string[]; own: string[]; ownVar: boolean; guard?: { dirs: string[]; ws: string[]; allow: string[]; ports: string[] }; lift?: (hit: LiftHit) => boolean };
type K = { name: string; args: Word[]; a: string[]; c: Ctx; pipe: number; stdin: boolean; seg: string; sql?: string; docs: string[] };

class ParseError extends Error {}

const ALLOW: Verdict = { allow: true };
const deny = (rule: string, reason: string, segment: string): Verdict => ({ allow: false, rule, reason, segment });
const d = (k: K, rule: string, reason: string): Verdict | undefined =>
  k.c.lift?.({ rule, reason, name: k.name, args: k.a }) ? undefined : deny(rule, reason, k.seg);
const seg = (w: Word[]) => w.map((x) => x.raw).join(" ");
const mk = (text: string): Word => ({
  t: "w", text, raw: text, quoted: false, dynamic: /[$*?[{]|%[A-Za-z_]\w*%/.test(text), glob: /[*?[]/.test(text),
});
const nonOpt = (args: Word[]) => args.filter((x) => x.text[0] !== "-");


const VAR = /\$(?:env:)?(?:[A-Za-z_]\w*|[0-9@*#?$!-])/iy;

function lex(src: string, ps: boolean, start = 0, inSub = false): Lexed {
  const n = src.length;
  const toks: Tok[] = [];
  const subs: string[] = [];
  const bodies: string[] = [];
  const pend: { d: string; strip: boolean; raw: boolean; word: Word }[] = [];
  let i = start;
  let depth = 0;
  let rs = 0;
  let cur = null as (Word & { lit: boolean }) | null;

  const w = () => (cur ??= ((rs = i), { t: "w", text: "", raw: "", quoted: false, dynamic: false, glob: false, lit: true }));
  const add = (s: string) => {
    const x = w();
    x.text += s;
    x.lit = false;
  };
  const dyn = (s: string) => {
    add(s);
    w().dynamic = true;
  };
  const flush = () => {
    const x = cur;
    if (!x) return;
    x.raw = src.slice(rs, i);
    if (!x.lit && /%[A-Za-z_]\w*%/.test(x.text)) x.dynamic = true;
    toks.push(x);
    cur = null;
  };
  const dropFd = () => {
    const x = cur;
    if (x && !x.quoted && /^\d+$/.test(x.text)) {
      cur = null;
      return true;
    }
    return false;
  };

  const dollar = (k: number): number => {
    const x = src[k + 1];
    if (x === "(") {
      if (src[k + 2] === "(") {
        let dp = 0;
        let j = k + 1;
        for (; j < n; j++) {
          if (src[j] === "(") dp++;
          else if (src[j] === ")" && --dp === 0) break;
        }
        if (j >= n) throw new ParseError("unterminated arithmetic expansion");
        dyn(src.slice(k, j + 1));
        return j + 1;
      }
      const r = lex(src, ps, k + 2, true);
      subs.push(src.slice(k + 2, r.end));
      dyn(src.slice(k, r.end + 1));
      return r.end + 1;
    }
    if (x === "{") {
      const j = src.indexOf("}", k);
      if (j < 0) throw new ParseError("unterminated ${");
      dyn(src.slice(k, j + 1));
      return j + 1;
    }
    VAR.lastIndex = k;
    const m = VAR.exec(src);
    if (m) {
      dyn(m[0]);
      return k + m[0].length;
    }
    add("$");
    return k + 1;
  };

  const backtick = (k: number): number => {
    let j = k + 1;
    let inner = "";
    while (j < n && src[j] !== "`") {
      if (src[j] === "\\" && "`\\$".includes(src[j + 1] ?? "")) {
        inner += src[j + 1];
        j += 2;
      } else inner += src[j++];
    }
    if (j >= n) throw new ParseError("unterminated backtick substitution");
    subs.push(inner);
    dyn(src.slice(k, j + 1));
    return j + 1;
  };

  const scanBody = (body: string) => {
    for (let k = 0; k < body.length; k++) {
      if (body[k] === "\\") k++;
      else if (body.startsWith("$((", k)) continue;
      else if (body.startsWith("$(", k)) {
        const r = lex(body, false, k + 2, true);
        subs.push(body.slice(k + 2, r.end));
        k = r.end;
      } else if (body[k] === "`") {
        const j = body.indexOf("`", k + 1);
        if (j < 0) break;
        subs.push(body.slice(k + 1, j));
        k = j;
      }
    }
  };

  const heredocs = () => {
    for (const h of pend.splice(0)) {
      let body = "";
      while (i < n) {
        const e = src.indexOf("\n", i);
        const line = src.slice(i, e < 0 ? n : e);
        i = e < 0 ? n : e + 1;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.d) break;
        body += line + "\n";
      }
      bodies.push(body);
      h.word.text = body;
      if (!h.raw) scanBody(body);
    }
  };

  while (i < n) {
    const c = src[i];
    if (c === "\\" && !ps) {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (i + 1 >= n) {
        add("\\");
        i++;
        continue;
      }
      w().quoted = true;
      add(src[i + 1]);
      i += 2;
      continue;
    }
    if (c === "`" && ps) {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      w().quoted = true;
      add(src[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
      continue;
    }
    if (c === "\n") {
      flush();
      toks.push({ t: "op", op: "\n" });
      i++;
      heredocs();
      continue;
    }
    if (c === "#" && (ps || cur === null)) {
      flush();
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ps && c === "@" && cur === null && (src[i + 1] === "'" || src[i + 1] === '"') && /^\r?\n/.test(src.slice(i + 2, i + 4))) {
      const q = src[i + 1];
      const p = src.indexOf("\n", i + 2) + 1;
      const j = src.indexOf(`\n${q}@`, p - 1);
      if (j < 0) throw new ParseError("unterminated here-string");
      w().quoted = true;
      if (q === "'") add(src.slice(p, j));
      else {
        add("");
        for (i = p; i < j; ) {
          if (src[i] === "`") {
            add(src[i + 1] ?? "");
            i += 2;
          } else if (src[i] === "$") i = dollar(i);
          else add(src[i++]);
        }
      }
      i = j + 3;
      continue;
    }
    if (c === "'") {
      w().quoted = true;
      i++;
      for (;;) {
        const j = src.indexOf("'", i);
        if (j < 0) throw new ParseError("unterminated single quote");
        w().text += src.slice(i, j);
        i = j + 1;
        if (ps && src[i] === "'") {
          w().text += "'";
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (c === '"') {
      w().quoted = true;
      i++;
      for (;;) {
        if (i >= n) throw new ParseError("unterminated double quote");
        const q = src[i];
        if (q === '"') {
          i++;
          break;
        }
        if (!ps && q === "\\") {
          const nx = src[i + 1];
          if (nx === "\n") i += 2;
          else if (nx !== undefined && '$`"\\'.includes(nx)) {
            add(nx);
            i += 2;
          } else {
            add("\\");
            i++;
          }
        } else if (ps && q === "`") {
          add(src[i + 1] ?? "");
          i += 2;
        } else if (q === "$") i = dollar(i);
        else if (q === "`") i = backtick(i);
        else {
          add(q);
          i++;
        }
      }
      continue;
    }
    if (c === "$" && !ps && src[i + 1] === "'") {
      w().quoted = true;
      i += 2;
      let esc = false;
      for (;;) {
        if (i >= n) throw new ParseError("unterminated $' quote");
        const q = src[i];
        if (q === "'") {
          i++;
          break;
        }
        if (q !== "\\") {
          add(q);
          i++;
          continue;
        }
        esc = true;
        const nx = src[i + 1] ?? "";
        const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", e: "\x1b" };
        if (nx === "x") {
          const m = /^[0-9a-fA-F]{1,2}/.exec(src.slice(i + 2, i + 4));
          add(m ? String.fromCharCode(parseInt(m[0], 16)) : "x");
          i += 2 + (m ? m[0].length : 0);
        } else if (/[0-7]/.test(nx)) {
          const m = /^[0-7]{1,3}/.exec(src.slice(i + 1, i + 4))!;
          add(String.fromCharCode(parseInt(m[0], 8)));
          i += 1 + m[0].length;
        } else {
          add(simple[nx] ?? nx);
          i += 2;
        }
      }
      if (esc) w().dynamic = true;
      continue;
    }
    if (c === "$") {
      i = dollar(i);
      continue;
    }
    if (c === "`") {
      i = backtick(i);
      continue;
    }
    if (!ps && (c === "<" || c === ">") && src[i + 1] === "(") {
      const r = lex(src, ps, i + 2, true);
      subs.push(src.slice(i + 2, r.end));
      dyn(src.slice(i, r.end + 1));
      i = r.end + 1;
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && src[i + 1] === ">")) {
      if (!dropFd()) flush();
      let op = c;
      if (c === "&") {
        i += 2;
        op = "&>";
        if (src[i] === ">") {
          op = "&>>";
          i++;
        }
      } else if (c === ">") {
        i++;
        if (src[i] === ">") {
          op = ">>";
          i++;
        } else if (src[i] === "|") {
          op = ">|";
          i++;
        }
      } else {
        i++;
        if (!ps && src[i] === "<") {
          if (src[i + 1] === "<") {
            op = "<<<";
            i += 2;
          } else {
            i++;
            const strip = src[i] === "-";
            if (strip) i++;
            while (src[i] === " " || src[i] === "\t") i++;
            let dl = "";
            let raw = false;
            while (i < n && !/[\s;&|()<>]/.test(src[i])) {
              const ch = src[i];
              if (ch === "'" || ch === '"') {
                raw = true;
                const j = src.indexOf(ch, i + 1);
                if (j < 0) throw new ParseError("unterminated heredoc delimiter");
                dl += src.slice(i + 1, j);
                i = j + 1;
              } else if (ch === "\\") {
                raw = true;
                dl += src[i + 1] ?? "";
                i += 2;
              } else {
                dl += ch;
                i++;
              }
            }
            const word = mk("");
            toks.push({ t: "re", op: "<<", dup: false }, word);
            pend.push({ d: dl, strip, raw, word });
            continue;
          }
        }
      }
      if ((op === ">" || op === "<") && src[i] === "&" && /[\d-]/.test(src[i + 1] ?? "")) {
        i++;
        while (/\d/.test(src[i] ?? "")) i++;
        if (src[i] === "-") i++;
        toks.push({ t: "re", op: op + "&", dup: true });
        continue;
      }
      toks.push({ t: "re", op, dup: false });
      continue;
    }
    if (c === ";" || c === "|" || c === "&") {
      flush();
      let op = c;
      const nx = src[i + 1];
      if ((c === "&" && nx === "&") || (c === "|" && (nx === "|" || nx === "&"))) op = c + nx;
      toks.push({ t: "op", op });
      i += op.length;
      continue;
    }
    if (c === "(") {
      flush();
      depth++;
      toks.push({ t: "op", op: "(" });
      i++;
      continue;
    }
    if (c === ")") {
      flush();
      if (inSub && depth === 0) return { toks, subs, bodies, end: i };
      depth = Math.max(0, depth - 1);
      toks.push({ t: "op", op: ")" });
      i++;
      continue;
    }
    if (cur === null && (c === "{" || c === "}")) {
      const nx = src[i + 1];
      if (nx === undefined || /\s/.test(nx) || (c === "}" && /[;&|)]/.test(nx))) {
        toks.push({ t: "op", op: c });
        i++;
        continue;
      }
    }
    const x = w();
    x.text += c;
    x.lit = false;
    if (c === "*" || c === "?" || c === "[") x.dynamic = x.glob = true;
    else if (c === "{") x.dynamic = true;
    i++;
  }
  if (inSub) throw new ParseError("unterminated command substitution");
  flush();
  return { toks, subs, bodies, end: n };
}

function parse(toks: Tok[], ps: boolean): Simple[] {
  const out: Simple[] = [];
  let words: Word[] = [];
  let redirs: Word[] = [];
  let inputs: Word[] = [];
  let docs: Word[] = [];
  let pipe = 0;
  let pid = 0;
  let call = false;
  const end = () => {
    if (words.length || redirs.length || inputs.length) out.push({ words, redirs, inputs, docs, pipe, pid, call });
    words = [];
    redirs = [];
    inputs = [];
    docs = [];
    call = false;
  };
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t === "w") words.push(t);
    else if (t.t === "re") {
      const nx = toks[k + 1];
      if (nx?.t === "w") {
        k++;
        if (!t.dup && /^(>|>>|>\||&>|&>>)$/.test(t.op)) redirs.push(nx);
        else if (t.op === "<") inputs.push(nx);
        else if (t.op === "<<" || t.op === "<<<") docs.push(nx);
      }
    } else if (t.op === "|" || t.op === "|&") {
      end();
      pipe++;
    } else if ("(){}".includes(t.op)) end();
    else if (ps && t.op === "&" && !words.length && !redirs.length) call = true;
    else {
      end();
      pipe = 0;
      pid++;
    }
  }
  end();
  return out;
}


function norm(p: string): string {
  const drive = /^[A-Za-z]:/.exec(p)?.[0] ?? "";
  const segs: string[] = [];
  for (const s of p.slice(drive.length).split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") segs.pop();
    else segs.push(s);
  }
  return drive + "/" + segs.join("/");
}

function existing(p: string, win: boolean): string {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      let r = fs.realpathSync.native(cur).replace(/\\/g, "/");
      if (win) r = r.toLowerCase();
      r = r.replace(/\/+$/, "");
      if (/^[a-z]:$/i.test(r)) r += "/";
      if (!r) r = "/";
      return rest.length ? r.replace(/\/$/, "") + "/" + rest.reverse().join("/") : r;
    } catch {
      if (cur === "/" || /^[a-z]:\/$/i.test(cur)) return p;
      const i = cur.lastIndexOf("/");
      if (i < 0) return p;
      rest.push(cur.slice(i + 1));
      cur = cur.slice(0, i) || "/";
      if (/^[a-z]:$/i.test(cur)) cur += "/";
    }
  }
}

function canonical(abs: string, win: boolean, follow: boolean): string {
  if (win && !/^[a-z]:/i.test(abs)) return abs;
  let dir = abs;
  let base = "";
  if (!follow) {
    const i = abs.lastIndexOf("/");
    if (abs.slice(i + 1) !== "") {
      base = abs.slice(i + 1);
      dir = abs.slice(0, i) || "/";
      if (/^[a-z]:$/i.test(dir)) dir += "/";
    }
  }
  const r = existing(dir, win);
  return base ? r.replace(/\/$/, "") + "/" + base : r;
}

const HOME = /^(\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:HOME|%USERPROFILE%|\$USERPROFILE)(?=$|[/\\])/i;
const OWN_TMP: Record<Dialect, RegExp> = {
  posix: /^(\$(?:TMPDIR|TEMP|TMP)|\$\{(?:TMPDIR|TEMP|TMP)\})(?=$|[/\\])/,
  powershell: /^(\$env:(?:TMPDIR|TEMP|TMP))(?=$|[/\\])/i, // a plain $TMP is an ordinary variable there
};

// $TMPDIR is the agent's own folder only as long as the command does nothing but use it: "TMPDIR=~/x; rm -rf $TMPDIR/y",
// "unset TEMP" or "read TMP" would send a later part somewhere else.
export function onlyUsesTmp(command: string, dialect: Dialect): boolean {
  if (dialect === "posix") return !/\b(TMPDIR|TEMP|TMP)\b/.test(command.replace(/\$(TMPDIR|TEMP|TMP)\b|\$\{(TMPDIR|TEMP|TMP)\}/g, " "));
  const used = command.replace(/\$env:(TMPDIR|TEMP|TMP)\b(?!\s*[+\-*/%?]*=)/gi, " ").replace(/[\\/](TMPDIR|TEMP|TMP)\b/gi, " ");
  return !/\b(TMPDIR|TEMP|TMP)\b/i.test(used);
}

function resolvePath(w: Word, c: Ctx, del = false, unlinked = false): string | null {
  let t = w.text;
  let trail = false;
  let m = HOME.exec(t);
  if (!m && !w.quoted) {
    m = /^~(?=$|[/\\])/.exec(t);
    if (!m && /^~[^/\\]/.test(t)) return null;
  }
  if (m) t = c.home + t.slice(m[0].length);
  else if (c.ownVar) {
    const tm = t.match(OWN_TMP[c.dialect]);
    if (tm) t = c.own[0] + t.slice(tm[0].length);
  }
  if (w.dynamic) {
    const gi = t.search(/[*?[]/);
    if (w.glob && gi >= 0) {
      t = t.slice(0, gi);
      trail = true;
    }
    if (/[$`{]|%[A-Za-z_]\w*%/.test(t)) return null;
  }
  if (c.win || c.dialect === "powershell") t = t.replace(/\\/g, "/");
  let abs: string;
  if (/^[A-Za-z]:/.test(t)) abs = t.length === 2 ? t + "/" : t;
  else if (c.win && /^\/[A-Za-z](\/|$)/.test(t)) abs = t[1] + ":" + t.slice(2);
  else if (t[0] === "/") abs = t;
  else {
    if (c.cwd === null) return null;
    abs = c.cwd + "/" + t;
  }
  abs = norm(abs);
  if (c.win) abs = abs.toLowerCase();
  const follow = !del || trail || t === "" || t.endsWith("/") || /(^|\/)\.{1,2}$/.test(t);
  return unlinked ? abs : canonical(abs, c.win, follow);
}

const inside = (p: string, c: Ctx) => p === c.ws || p.startsWith(c.ws.endsWith("/") ? c.ws : c.ws + "/");
const insideOwn = (p: string, c: Ctx) => c.own.some((t) => p === t || p.startsWith(t.endsWith("/") ? t : t + "/"));
const isRoot = (p: string, c: Ctx) => p === c.ws;

function wcheck(w: Word, c: Ctx): string | null {
  if (/^(nul|\$null|\/dev\/(null|stdout|stderr))$/i.test(w.text)) return null;
  const p = resolvePath(w, c);
  if (p === null) return `cannot resolve ${w.raw}`;
  return inside(p, c) || insideOwn(p, c) || c.tmp.some((t) => p === t || p.startsWith(t + "/")) ? null : `${w.raw} is outside the workspace`;
}


const under = (p: string, dirs: string[]) => dirs.some((x) => p === x || p.startsWith(x.endsWith("/") ? x : x + "/"));

// A sandbox lies inside the guarded folder, so the workspace wins, also before its links are followed.
function guarded(abs: string, c: Ctx): boolean {
  const g = c.guard!;
  const real = canonical(abs, c.win, true);
  if (under(abs, g.ws) || under(real, [...g.ws, ...g.allow])) return false;
  return under(abs, g.dirs) || under(real, g.dirs);
}

// Commands that run the search command behind them, with their options that take a value.
const WRAPPERS = new Map([
  ["timeout", ["-s", "-k", "--signal", "--kill-after"]],
  ["xargs", ["-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a"]],
  ["nice", ["-n"]],
  ["env", ["-u", "-C"]],
  ["time", []],
  ["nohup", []],
]);

// The words of a grep command that are search patterns, not paths.
function patterns(words: Word[]): Word[] {
  let i = 0;
  while (i < words.length) {
    const t = words[i].text;
    const vals = WRAPPERS.get(t);
    if (vals) i += 1 + skipOpts(words.slice(i + 1), vals) + (t === "timeout" ? 1 : 0);
    else if (/^[A-Za-z_]\w*=/.test(t) || CONTROL.has(t)) i++;
    else break;
  }
  if (i >= words.length) return [];
  const name = nname(words[i].text);
  if (name === "git") {
    for (i++; words[i]?.text[0] === "-"; i++) if (/^-[Cc]$/.test(words[i].text)) i++;
    if (words[i]?.text !== "grep") return [];
  } else if (!/^([ef]?grep|rg)$/.test(name)) return [];
  // Options that take a value; a glued value may hold any letter, so the first such letter ends the cluster.
  const vals = name === "rg" ? "ABCmdgtTjMEr" : "ABCmdD";
  const expr = new RegExp(`^-[^-${vals}]*([ef])(.*)$`);
  const valued = new RegExp(`^-[^-${vals}]*[${vals}]$`);
  const rest = words.slice(i + 1);
  const out: Word[] = [];
  let given = false;
  let first: Word | undefined;
  for (let j = 0; j < rest.length; j++) {
    const t = rest[j].text;
    if (t === "--") {
      first ??= rest[j + 1];
      break;
    }
    const m = expr.exec(t);
    if (m || /^--(regexp|file)(=|$)/.test(t)) {
      given = true;
      const glued = m ? m[2] !== "" : t.includes("=");
      if (m ? m[1] === "e" : t.startsWith("--regexp")) out.push(...rest.slice(glued ? j : j + 1, glued ? j + 1 : j + 2));
      if (!glued) j++;
    } else if (name === "rg" && /^--(files|type-list)$/.test(t)) given = true;
    else if (t.length > 1 && t[0] === "-") {
      if (valued.test(t) || (name === "rg" && /^--(colors?|max-columns)$/.test(t)) || /^--(after-context|before-context|context|max-count|max-depth|include|exclude|exclude-dir|glob|iglob|type|type-not|threads|replace|sort)$/.test(t)) j++;
    } else first ??= rest[j];
  }
  // An unquoted glob expands to file names before the search tool sees it.
  if (!given && first && !first.glob) out.push(first);
  return out;
}

function expandBraces(s: string): string[] | null {
  const out: string[] = [];
  const queue = [s.replace(/\{[^{},/]*\.\.[^{},/]*\}/g, "*")];
  while (queue.length) {
    if (queue.length + out.length > 256) return null;
    const cur = queue.shift()!;
    let expanded = false;
    for (let i = 0; i < cur.length; i++) {
      if (cur[i] !== "{" || cur[i - 1] === "$") continue;
      let depth = 1;
      let j = i + 1;
      let comma = false;
      for (; j < cur.length && depth > 0; j++) {
        if (cur[j] === "{") depth++;
        else if (cur[j] === "}") depth--;
        else if (cur[j] === "," && depth === 1) comma = true;
      }
      if (depth !== 0 || !comma) continue;
      expanded = true;
      const body = cur.slice(i + 1, j - 1);
      const parts: string[] = [];
      let pStart = 0;
      let pd = 0;
      for (let k = 0; k < body.length; k++) {
        if (body[k] === "{") pd++;
        else if (body[k] === "}") pd--;
        else if (body[k] === "," && pd === 0) { parts.push(body.slice(pStart, k)); pStart = k + 1; }
      }
      parts.push(body.slice(pStart));
      const pre = cur.slice(0, i);
      const post = cur.slice(j);
      for (const p of parts) queue.push(pre + p + post);
      break;
    }
    if (!expanded) out.push(cur);
  }
  return out;
}

// A character class counts as any character: a class read wrong would let a guarded name through.
function globSegMatch(pat: string, lit: string, win: boolean): boolean {
  const re = pat.replace(/\[[!^]?\]?(?:\[:\w+:\]|[^\]])*\]|[\s\S]/g, (t) =>
    t === "*" ? ".*" : t === "?" || t.length > 1 ? "." : t.replace(/[.+^${}()|[\]\\]/, "\\$&"));
  return new RegExp(`^${re}$`, win ? "is" : "s").test(lit);
}

function globStandsFor(w: Word, rawPart: string, c: Ctx): boolean {
  let t = rawPart;
  let m = HOME.exec(t);
  if (!m && !w.quoted) {
    m = /^~(?=$|[/\\])/.exec(t);
    if (!m && /^~[^/\\]/.test(t)) return false;
  }
  if (m) t = c.home + t.slice(m[0].length);
  else if (c.ownVar) {
    const tm = t.match(OWN_TMP[c.dialect]);
    if (tm) t = c.own[0] + t.slice(tm[0].length);
  }
  if (/[$`]|%[A-Za-z_]\w*%/.test(t)) return false;
  if (c.win || c.dialect === "powershell") t = t.replace(/\\/g, "/");
  const alts = !w.quoted && c.dialect === "posix" && t.includes("{") ? expandBraces(t) : [t];
  if (!alts) return true;
  for (const alt of alts) {
    let abs: string;
    if (/^[A-Za-z]:/.test(alt)) abs = alt.length === 2 ? alt + "/" : alt;
    else if (c.win && /^\/[A-Za-z](\/|$)/.test(alt)) abs = alt[1] + ":" + alt.slice(2);
    else if (alt[0] === "/") abs = alt;
    else {
      if (c.cwd === null) continue;
      abs = c.cwd + "/" + alt;
    }
    abs = norm(abs);
    if (c.win) abs = abs.toLowerCase();
    if (!/[*?[]/.test(abs)) {
      if (guarded(abs, c)) return true;
      continue;
    }
    const patDrive = /^[a-z]:/i.exec(abs)?.[0] ?? "";
    const patSegs = abs.slice(patDrive.length).split("/").filter(Boolean);
    for (const dir of c.guard!.dirs) {
      const dirDrive = /^[a-z]:/i.exec(dir)?.[0] ?? "";
      if (dirDrive.toLowerCase() !== patDrive.toLowerCase()) continue;
      const dirSegs = dir.slice(dirDrive.length).split("/").filter(Boolean);
      if (patSegs.length < dirSegs.length) continue;
      if (dirSegs.every((ds, idx) => globSegMatch(patSegs[idx], ds, c.win))) {
        const rest = patSegs.slice(dirSegs.length);
        const concrete = norm(rest.length ? `${dir}/${rest.join("/")}` : dir);
        if (guarded(concrete, c)) return true;
      }
    }
  }
  return false;
}

const UNKNOWN = /\$\([^)]*\)|`[^`]*`|\$\{?\w+\}?/g;

function fileFits(dir: string, segs: string[]): boolean {
  try {
    if (!segs.length) return fs.statSync(dir).isFile();
    const [head, ...rest] = segs;
    if (!/[*?[{$`]/.test(head)) return fileFits(`${dir}/${head}`, rest);
    const pat = head.replace(/[{$`].*$/s, "*");
    return fs.readdirSync(dir).some((n) => globSegMatch(pat, n, true) && fileFits(`${dir}/${n}`, rest));
  } catch {
    return false;
  }
}

// The start of the word is not known: refuse only when the rest of it names a file in a guarded folder.
// ponytail: a word that is nothing but the unknown part passes, like a path that inline code builds.
function unknownMayBeGuarded(w: Word, c: Ctx): boolean {
  const last = [...w.text.matchAll(UNKNOWN)].at(-1);
  if (!last) return false;
  const rest = w.text.slice(last.index + last[0].length).replace(/\\/g, "/");
  if (!rest.includes("/")) return false;
  const segs = rest.slice(rest.indexOf("/")).split("/").filter(Boolean);
  return c.guard!.dirs.some((dir) => fileFits(dir, segs.slice(segs.indexOf(dir.slice(dir.lastIndexOf("/") + 1)) + 1)));
}

const TREE_READERS = new Set(["rg", "ag", "ack", "tar", "rsync", "robocopy", "xcopy", "7z", "compress-archive"]);
const TREE_WITH_FLAG = new Set(["grep", "egrep", "fgrep", "findstr", "zip", "cp", "scp", "copy-item", "copy", "cpi"]);
const TREE_LISTERS = new Set(["find", "fd", "ls", "dir", "gci", "get-childitem"]);
const TREE_FLAG = /^(?:-[a-z]*[ra][a-z]*|--recursive|--archive|\/[se])$/i;
const FED_READERS = new Set(["xargs", "while", "get-content", "gc", "cat", "type", "select-string", "sls", "foreach-object", "foreach", "%", "copy-item", "cpio"]);

// Reading a whole folder above a guarded one reads the guarded one too.
function treeAbove(s: Simple, list: Simple[], c: Ctx): Word | undefined {
  const at = s.words.findIndex((w) => [TREE_READERS, TREE_WITH_FLAG, TREE_LISTERS].some((x) => x.has(nname(w.text))));
  if (at < 0) return;
  const name = nname(s.words[at].text);
  const args = s.words.slice(at + 1);
  if (!TREE_READERS.has(name) && name !== "find" && name !== "fd" && !args.some((w) => TREE_FLAG.test(w.text))) return;
  if (TREE_LISTERS.has(name) && !args.some((w) => /^-(?:exec|execdir|ok|x|X)$/.test(w.text))
    && !list.some((o) => o.pid === s.pid && o !== s && o.words.some((w) => FED_READERS.has(nname(w.text))))) return;
  const above = (p: string | null) => p !== null && c.guard!.dirs.some((dir) => dir.startsWith(p.replace(/\/*$/, "/")));
  const skip = patterns(s.words);
  const paths = args.filter((w) => !w.text.startsWith("-") && !skip.includes(w));
  return paths.find((w) => above(resolvePath(w, c, false, true)))
    ?? (paths.length ? undefined : above(c.cwd) ? s.words[at] : undefined);
}

function guardedWord(s: Simple, c: Ctx): Word | undefined {
  const skip = patterns(s.words);
  return [...s.words, ...s.redirs, ...s.inputs].find((w) => {
    // ponytail: a longer word is not resolved; the text scan still sees an absolute path in it.
    if (w.text.length > 4096 || skip.includes(w)) return false;
    const eq = w.text.indexOf("=");
    return [w.text, eq < 0 ? "" : w.text.slice(eq + 1)]
      .flatMap((t) => (c.dialect === "powershell" && !w.quoted ? t.split(",") : [t]))
      .some((part) => {
        let text = part.replace(/^@/, "").replace(/^\$(PWD|\{PWD\})(?=$|[/\\])/i, ".");
        if (c.dialect === "powershell") text = text.replace(/^-\w+:/, "");
        if (text && w.dynamic && globStandsFor(w, text, c)) return true;
        if (/\$\(|`/.test(text) && unknownMayBeGuarded(w, c)) return true;
        if (!w.quoted) text = text.replace(/(?<!\$)\{.*$/, "");
        const p = text ? resolvePath({ ...w, text }, c, false, true) : null;
        return p !== null && guarded(p, c);
      });
  });
}

// Inline code hides paths from the word check, so the folder is also looked for as text.
function guardedText(command: string, c: Ctx): boolean {
  let t = command.replace(/[\\/]+/g, "/");
  if (c.win) t = t.toLowerCase();
  return c.guard!.dirs.some((dir) => {
    for (let i = t.indexOf(dir); i >= 0; i = t.indexOf(dir, i + 1)) {
      const tail = /^[^\s'"`;|&<>(),]*/.exec(t.slice(i + dir.length))![0];
      if (!/^\.?[\w~-]/.test(tail) && guarded(norm(dir + tail), c)) return true;
    }
    return false;
  });
}

const EXEC_KEY = /^(core\.(sshCommand|fsmonitor|hooksPath|pager|editor|askPass|alternateRefsCommand)|filter\..+\.(clean|smudge|process)|diff\.external|diff\..+\.(command|textconv)|merge\..+\.driver|(diff|merge)tool\..+\.cmd|credential\.(.+\.)?helper|sequence\.editor|gpg\.(.+\.)?program|pager\..+|interactive\.diffFilter|uploadpack\.packObjectsHook|include\.path|includeIf\..+\.path)$/i;
const HARMLESS = /^(|cat|less|more|true|false|:|\/dev\/null|nul)$/i;
// hooksPath is a folder, so a command name such as "true" is a folder of that name.
const NO_HOOKS = /^(|\/dev\/null|nul)$/i;
const execKey = (key: string, value: string) =>
  /^alias\./i.test(key) ? value.startsWith("!")
    : EXEC_KEY.test(key) && (/^include/i.test(key) || !(/^core\.hooksPath$/i.test(key) ? NO_HOOKS : HARMLESS).test(value));
const execSetting = (kv: string) => {
  const [key, ...value] = kv.split("=");
  return value.length > 0 && execKey(key, value.join("="));
};

function configWrite(r: string[]): boolean {
  const pos: string[] = [];
  let op = "";
  if (r.includes("-e") || r.includes("--edit")) return true;
  for (let i = 0; i < r.length; i++) {
    if (/^(-f|--file|--type|--default|--comment|--value|--blob)$/.test(r[i])) i++;
    else if (r[i][0] !== "-") pos.push(r[i]);
    else if (/^(-l|--list|--get(-all|-regexp|-urlmatch|-color|-colorbool)?)$/.test(r[i])) return false;
    else if (/^--unset(-all)?$/.test(r[i])) return false;
    else if (/^--(add|replace-all)$/.test(r[i])) op = r[i];
  }
  if (pos[0] === "edit") return true;
  if (pos[0] === "get" || pos[0] === "list" || pos[0] === "unset") return false;
  if (pos[0] === "set") op = pos.shift()!;
  const [key = "", value = ""] = pos;
  return (op !== "" || pos.length > 1) && execKey(key, value);
}

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
const okHost = (h: string, c: Ctx) => LOCAL.has(h) || c.hosts.some((a) => h === a || h.endsWith("." + a));
const hostOf = (auth: string) => {
  const a = auth.replace(/^.*@/, "").toLowerCase();
  if (a.startsWith("[")) {
    const j = a.indexOf("]");
    return j < 0 ? a : a.slice(0, j + 1);
  }
  return a.replace(/:\d*$/, "");
};
const urlHosts = (a: string[]) =>
  a.flatMap((x) => [...x.matchAll(/[a-z][a-z0-9+.-]{0,20}:\/\/([^/\s?#]*)/gi)].map((m) => hostOf(m[1])));

function skipOpts(args: Word[], vals: string[]): number {
  let k = 0;
  while (k < args.length) {
    const t = args[k].text;
    if (t === "--") {
      k++;
      break;
    }
    if (t.length > 1 && t[0] === "-") k += vals.includes(t) ? 2 : 1;
    else break;
  }
  return Math.min(k, args.length);
}

const PSV = ["path", "literalpath", "destination", "filepath", "value", "name", "itemtype", "encoding", "filter", "include", "exclude", "credential", "stream"];
const PSF = ["force", "recurse", "append", "noclobber", "whatif", "confirm", "passthru", "nonewline"];

function psp(args: Word[]) {
  const named: Record<string, Word[]> = {};
  const pos: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    const t = x.text;
    if (/^-[A-Za-z]/.test(t)) {
      const ci = t.indexOf(":");
      const p = (ci > 0 ? t.slice(1, ci) : t.slice(1)).toLowerCase();
      const full = (p.length >= 2 && PSF.some((f) => f.startsWith(p))) || p === "f" ? undefined : PSV.find((f) => f.startsWith(p));
      if (full) {
        const v = ci > 0 ? [{ ...x, text: t.slice(ci + 1) }] : args[i + 1] ? [args[++i]] : [];
        (named[full] ??= []).push(...v);
      }
    } else if (!x.quoted && t.includes(",")) pos.push(...t.split(",").filter(Boolean).map(mk));
    else pos.push(x);
  }
  return { named, pos };
}

const SQL_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "duckdb", "clickhouse-client"]);
function badSql(sql: string): boolean {
  if (/\b(drop\s+(table|database|schema|view|index|user|role)|truncate\b)/i.test(sql)) return true;
  if (/\balter\s+table\b[^;]*\bdrop\b/i.test(sql)) return true;
  return sql.split(";").some((s) => (/\bdelete\s+from\b/i.test(s) || /\bupdate\b[^;]*\bset\b/i.test(s)) && !/\bwhere\b/i.test(s));
}

const nname = (t: string) =>
  (t.replace(/^\\/, "").split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, "");


const POSIX_DEL = new Set(["rm", "unlink", "shred", "srm", "rmdir"]);
const PS_DEL = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);
const CMD_DEL = new Set(["rd", "rmdir", "del", "erase"]);

function delRule(k: K): Verdict | undefined {
  const { name, args, c } = k;
  const slash = args.some((x) => /^\/s$/i.test(x.text));
  const cmdStyle = CMD_DEL.has(name) && (slash || c.dialect === "powershell");
  const ps = (c.dialect === "powershell" && PS_DEL.has(name)) || (CMD_DEL.has(name) && slash);
  if (!ps && !POSIX_DEL.has(name)) return;
  let recursive = false;
  let targets: Word[] = [];
  if (ps) {
    const { named, pos } = psp(args);
    recursive = slash || args.some((x) => isParam(x.text, "recurse"));
    targets = [...(named.path ?? []), ...(named.literalpath ?? []), ...pos.filter((x) => !(cmdStyle && /^\/[a-z?]$/i.test(x.text)))];
  } else {
    let dd = false;
    for (const x of args) {
      const t = x.text;
      if (!dd && t === "--") dd = true;
      else if (!dd && t.length > 1 && t[0] === "-") {
        if (t === "--recursive" || (t[1] !== "-" && /^-[a-zA-Z]*[rR]/.test(t))) recursive = true;
      } else targets.push(x);
    }
  }
  if (!targets.length) return k.pipe > 0 || k.stdin ? d(k, "delete-outside", "delete targets come from a pipe") : undefined;
  for (const x of targets) {
    const p = resolvePath(x, k.c, true);
    if (p === null) return d(k, "delete-outside", `cannot resolve delete target ${x.raw}`);
    if (!inside(p, k.c) && !insideOwn(p, k.c)) return d(k, "delete-outside", `${x.raw} is outside the workspace`);
    const root = x.glob ? /(^|[/\\])\.?\*+$/.test(x.text) && isRoot(p, k.c) : isRoot(p, k.c);
    if (recursive && root) return d(k, "delete-outside", `recursive delete of the workspace root (${x.raw})`);
  }
}

function findRule(k: K): Verdict | undefined {
  if (k.name !== "find") return;
  const { args, c } = k;
  let e = args.findIndex((x) => /^[-(!]/.test(x.text));
  if (e < 0) e = args.length;
  const starts = args.slice(0, e).length ? args.slice(0, e) : [mk(".")];
  if (args.some((x) => x.text === "-delete")) {
    const filtered = args.some((x) => /^-(i?name|i?path|i?regex)$/.test(x.text));
    for (const s of starts) {
      const p = resolvePath(s, c);
      if (p === null || (!inside(p, c) && !insideOwn(p, c)) || (isRoot(p, c) && !filtered)) {
        const v = d(k, "find-delete", `find -delete from ${s.raw}`);
        if (v) return v;
      }
    }
  }
  for (let i = 0; i < args.length; i++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(args[i].text)) continue;
    const body: Word[] = [];
    for (let j = i + 1; j < args.length && args[j].text !== ";" && args[j].text !== "+"; j++) body.push(args[j]);
    for (const s of starts) {
      const v = cmd(body.map((x) => (x.text.includes("{}") ? mk(x.text.split("{}").join(s.text)) : x)), 0, c, false);
      if (!v.allow) return v;
    }
  }
}

function gitRule(k: K): Verdict | undefined {
  if (k.name !== "git") return;
  const a = k.args;
  const out = (label: string, w: Word | undefined) => {
    if (!w) return undefined;
    const bad = wcheck(w, k.c);
    return bad ? d(k, "write-outside", `git ${label}: ${bad}`) : undefined;
  };
  const optVal = (args: Word[], long: string[], short: string[]): Word[] => {
    const res: Word[] = [];
    for (let j = 0; j < args.length; j++) {
      const t = args[j].text;
      if (t === "--") break;
      if (long.includes(t) || short.includes(t)) {
        if (args[j + 1]) res.push(args[++j]);
      } else {
        const eq = long.find((l) => t.startsWith(l + "="));
        if (eq) {
          const val = t.slice(eq.length + 1);
          res.push({ ...args[j], text: val, raw: val });
        } else {
          const sh = short.find((s) => t.length > s.length && t.startsWith(s));
          if (sh) {
            const val = t.slice(sh.length);
            res.push({ ...args[j], text: val, raw: val });
          }
        }
      }
    }
    return res;
  };
  const posArgs = (args: Word[], valOpts: string[]): Word[] => {
    const res: Word[] = [];
    let dd = false;
    for (let j = 0; j < args.length; j++) {
      const t = args[j].text;
      if (!dd && t === "--") { dd = true; continue; }
      if (!dd && t.length > 1 && t[0] === "-") {
        if (valOpts.includes(t)) j++;
        continue;
      }
      res.push(args[j]);
    }
    return res;
  };
  let i = 0;
  for (; i < a.length && a[i].text[0] === "-"; i++) {
    const t = a[i].text;
    if (t === "-C") {
      const v = out("-C", a[++i]);
      if (v) return v;
    } else if (/^--(git-dir|work-tree)(=|$)/.test(t)) {
      const eq = t.indexOf("=");
      const w = eq >= 0 ? { ...a[i], text: t.slice(eq + 1), raw: t.slice(eq + 1) } : a[++i];
      const v = out(eq >= 0 ? t.slice(0, eq) : t, w);
      if (v) return v;
    } else if (t === "-c") {
      const v = a[++i]?.text ?? "";
      if (execSetting(v)) return d(k, "git-config-exec", `git -c ${v} can run commands`);
    } else if (/^--config-env(=|$)/.test(t)) {
      const v = t.includes("=") ? t.slice("--config-env=".length) : (a[++i]?.text ?? "");
      const key = v.slice(0, v.lastIndexOf("="));
      if (EXEC_KEY.test(key) || /^alias\./i.test(key)) return d(k, "git-config-exec", `git --config-env ${key} can run commands`);
    }
  }
  const sub = a[i]?.text;
  const rw = a.slice(i + 1);
  const r = rw.map((x) => x.text);
  const has = (...f: string[]) => r.some((x) => f.includes(x));
  const short = (ch: string) => r.some((x) => /^-[A-Za-z]+$/.test(x) && x.includes(ch));
  const all = (x: string) => x === "." || x === ":/" || x === "*";
  const bad = (m: string) => d(k, "git-destructive", `git ${sub}: ${m}`);
  const checkTargets = (targets: Word[]) => {
    for (const w of targets) {
      const v = out(sub ?? "git", w);
      if (v) return v;
    }
  };
  switch (sub) {
    case "push": return bad("publishes work");
    case "archive": return checkTargets(optVal(rw, ["--output"], ["-o"]));
    case "bundle": if (rw[0]?.text === "create") return checkTargets(posArgs(rw.slice(1), []).slice(0, 1)); break;
    case "config": {
      const v = checkTargets(optVal(rw, ["--file"], ["-f"]));
      if (v) return v;
      if (configWrite(r)) return d(k, "git-config-exec", "git config sets a key that can run commands");
      break;
    }
    case "init": {
      const v = checkTargets([...optVal(rw, ["--separate-git-dir"], []), ...posArgs(rw, ["-b", "--initial-branch", "--template", "--separate-git-dir", "--object-format", "--ref-format", "--shared"]).slice(0, 1)]);
      if (v) return v;
      break;
    }
    case "format-patch": return checkTargets(optVal(rw, ["--output-directory", "--output"], ["-o"]));
    case "worktree": if (rw[0]?.text === "add") return checkTargets(posArgs(rw.slice(1), ["-b", "-B", "--reason"]).slice(0, 1)); break;
    case "diff": case "log": case "show": return checkTargets(optVal(rw, ["--output"], []));
    case "reset": if (has("--hard", "--merge", "--keep")) return bad("discards changes"); break;
    case "clean": if (short("f") || has("--force")) return bad("deletes untracked files"); break;
    case "checkout": if (has("-f", "--force") || r.some(all)) return bad("overwrites working tree"); break;
    case "restore": if (r.some(all) && !(has("--staged", "-S") && !has("--worktree", "-W"))) return bad("overwrites working tree"); break;
    case "switch": if (has("--discard-changes", "-f", "--force")) return bad("discards changes"); break;
    case "branch": if (short("D") || ((short("d") || has("--delete")) && (short("f") || has("--force")))) return bad("force deletes a branch"); break;
    case "stash": if (r[0] === "drop" || r[0] === "clear") return bad("drops stashed work"); break;
    case "filter-branch": case "filter-repo": return bad("rewrites history");
    case "reflog": if (r[0] === "expire" || r[0] === "delete") return bad("drops recovery data"); break;
    case "update-ref": if (has("-d")) return bad("deletes a ref"); break;
    case "gc": if (r.some((x) => /^--prune=(now|all)$/.test(x))) return bad("prunes recovery data"); break;
    case "remote": if (r[0] === "add" || r[0] === "set-url") return d(k, "git-remote", "changes where code is sent"); break;
    case "clone": case "fetch": case "pull": {
      const set = (x: string, j: number) => (x === "-c" || x === "--config" ? (r[j + 1] ?? "") : (/^(?:-c|--config=)(.+)$/.exec(x)?.[1] ?? ""));
      if (sub === "clone") {
        if (r.some((x, j) => execSetting(set(x, j)))) return d(k, "git-config-exec", "git clone sets a key that can run commands");
        const pos = posArgs(rw, ["-b", "--branch", "-o", "--origin", "-c", "--config", "-u", "--upload-pack", "--depth", "--reference", "--reference-if-able", "--template", "--separate-git-dir", "-j", "--jobs", "--filter", "--server-option"]);
        if (pos.length >= 2) {
          const v = out("clone", pos[pos.length - 1]);
          if (v) return v;
        }
      }
      const hs = [...urlHosts(r), ...r.flatMap((x) => { const m = /^[^@/\s:]+@([^/\s:]+):/.exec(x); return m ? [m[1].toLowerCase()] : []; })];
      const h = hs.find((x) => !okHost(x, k.c));
      if (h) return d(k, "egress", `git ${sub} from non-allowed host ${h}`);
    }
  }
}

function dbRule(k: K): Verdict | undefined {
  const { name, a } = k;
  const l = a.map((x) => x.toLowerCase());
  const j = a.join(" ");
  const hit = (m: string) => d(k, "db-destructive", m);
  if (k.sql !== undefined && badSql(k.sql)) return hit("destructive SQL");
  // ponytail: scans every literal argument, not only the flag value; add flag-aware parsing if db names collide
  if (SQL_CLIENTS.has(name) && badSql(j)) return hit(`destructive SQL in ${name}`);
  const sub = nonOpt(k.args).map((x) => x.text);
  if (name === "dropdb" || name === "dropuser") return hit(name);
  if (name === "prisma" && ((sub[0] === "migrate" && sub[1] === "reset") || (sub[0] === "db" && sub[1] === "push" && (a.includes("--force-reset") || a.includes("--accept-data-loss"))))) return hit("prisma reset");
  if (name === "drizzle-kit" && sub[0] === "drop") return hit("drizzle-kit drop");
  if ((name === "rails" || name === "rake") && l.some((x) => /^db:(drop|reset|schema:load)$/.test(x))) return hit(`${name} db task`);
  if ((name === "django-admin" || a.some((x) => /(^|[/\\])manage\.py$/.test(x))) && l.includes("flush")) return hit("django flush");
  if ((name === "sequelize" || name === "sequelize-cli") && l.includes("db:drop")) return hit("sequelize db:drop");
  if (name === "typeorm" && l.includes("schema:drop")) return hit("typeorm schema:drop");
  if (name === "supabase" && sub[0] === "db" && sub[1] === "reset") return hit("supabase db reset");
  if (name === "redis-cli" && l.some((x) => x === "flushall" || x === "flushdb")) return hit("redis flush");
  if ((name === "mongo" || name === "mongosh") && /dropDatabase|\.drop\(|deleteMany\(\s*\{\s*\}\s*\)/.test(j)) return hit("mongo drop");
  if (name === "docker" || name === "docker-compose") {
    const s = name === "docker" ? sub : ["compose", ...sub];
    if ((s[0] === "volume" && (s[1] === "rm" || s[1] === "prune")) || (s[0] === "compose" && s[1] === "down" && (a.includes("-v") || a.includes("--volumes"))) || (s[0] === "system" && s[1] === "prune" && a.includes("--volumes"))) return hit("docker data removal");
  }
}

const NET = new Set(["curl", "wget", "http", "https", "xh", "nc", "ncat", "netcat", "socat", "telnet", "ftp", "sftp", "tftp", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "start-bitstransfer"]);
const HOSTARG = new Set(["nc", "ncat", "netcat", "telnet", "ftp", "sftp", "tftp"]);
const PSC = new Set(["invoke-webrequest", "iwr", "invoke-restmethod", "irm", "start-bitstransfer"]);
const words = (s: string) => s.split(" ");
const HTTP_VALS = words("-a -A -o -p -P -s --auth --auth-type --bearer --boundary --cert --cert-key --cert-key-pass --ciphers --default-scheme --format-options --history-print --http-version --interface --max-headers --max-redirects --output --pretty --print --proxy --resolve --response-charset --response-mime --session --session-read-only --ssl --style --timeout --unix-socket --verify");
const VALS: Record<string, string[]> = {
  curl: words("-A -b -c -C -d -D -e -E -F -h -H -K -m -o -P -Q -r -t -T -u -U -w -x -X -y -Y -z --abstract-unix-socket --alt-svc --aws-sigv4 --cacert --capath --cert --cert-type --ciphers --config --connect-timeout --connect-to --continue-at --cookie --cookie-jar --create-file-mode --crlfile --curves --data --data-ascii --data-binary --data-raw --data-urlencode --delegation --dns-interface --dns-ipv4-addr --dns-ipv6-addr --dns-servers --doh-url --dump-header --ech --egd-file --engine --etag-compare --etag-save --expect100-timeout --form --form-string --ftp-account --ftp-alternative-to-user --ftp-method --ftp-port --ftp-ssl-ccc-mode --happy-eyeballs-timeout-ms --haproxy-clientip --header --help --hostpubmd5 --hostpubsha256 --hsts --interface --ip-tos --ipfs-gateway --json --keepalive-cnt --keepalive-time --key --key-type --knownhosts --krb --libcurl --limit-rate --local-port --login-options --mail-auth --mail-from --mail-rcpt --max-filesize --max-redirs --max-time --netrc-file --noproxy --oauth2-bearer --output --output-dir --parallel-max --parallel-max-host --pass --pinnedpubkey --preproxy --proto --proto-default --proto-redir --proxy --proxy-cacert --proxy-capath --proxy-cert --proxy-cert-type --proxy-ciphers --proxy-crlfile --proxy-header --proxy-key --proxy-key-type --proxy-pass --proxy-pinnedpubkey --proxy-service-name --proxy-tls13-ciphers --proxy-tlsauthtype --proxy-tlspassword --proxy-tlsuser --proxy-user --proxy1.0 --pubkey --quote --random-file --range --rate --referer --request --request-target --resolve --retry --retry-delay --retry-max-time --sasl-authzid --service-name --sigalgs --socks4 --socks4a --socks5 --socks5-gssapi-service --socks5-hostname --speed-limit --speed-time --ssl-sessions --stderr --telnet-option --tftp-blksize --time-cond --tls-max --tls13-ciphers --tlsauthtype --tlspassword --tlsuser --trace --trace-ascii --trace-config --unix-socket --upload-file --upload-flags --url --url-query --user --user-agent --variable --vlan-priority --write-out"),
  wget: words("-a -A -B -D -e -i -I -l -o -O -P -Q -R -t -T -U -w -X --accept --accept-regex --append-output --backups --base --bind-address --bind-dns-address --body-data --body-file --ca-certificate --ca-directory --certificate --certificate-type --ciphers --compression --config --connect-timeout --crl-file --cut-dirs --default-page --directory-prefix --dns-servers --dns-timeout --domains --egd-file --exclude-directories --exclude-domains --execute --follow-tags --ftp-password --ftp-user --header --hsts-file --ignore-tags --include-directories --input-file --input-metalink --level --limit-rate --load-cookies --local-encoding --max-redirect --metalink-index --method --output-document --output-file --password --pinnedpubkey --post-data --post-file --preferred-location --prefer-family --private-key --private-key-type --progress --proxy-password --proxy-user --quota --random-file --read-timeout --referer --regex-type --reject --reject-regex --rejected-log --remote-encoding --report-speed --restrict-file-names --retry-on-http-error --save-cookies --secure-protocol --start-pos --timeout --tries --use-askpass --user --user-agent --wait --waitretry --warc-dedup --warc-file --warc-header --warc-max-size --warc-tempdir"),
  http: HTTP_VALS, https: HTTP_VALS, xh: HTTP_VALS,
};
const CURL_ADDR = new Set(words("--url -x --proxy --preproxy --proxy1.0 --socks4 --socks4a --socks5 --socks5-hostname --doh-url --ipfs-gateway"));
const PS_VALS = words("-outfile -headers -body -method -custommethod -contenttype -useragent -infile -credential -timeoutsec -connectiontimeoutseconds -operationtimeoutseconds -sessionvariable -websession -certificate -certificatethumbprint -proxycredential -maximumredirection -maximumretrycount -retryintervalsec -transferencoding -authentication -token -form -sslprotocol -httpversion -responseheadersvariable -statuscodevariable -maximumfollowrellink -unixsocket -destination -source");
const SCHEME = /^(?:(?:https?|ftps?|sftp|scp|wss?|socks4a?|socks5h?|dict|gophers?|telnet|tftp|ldaps?|imaps?|pop3s?|smtps?|mqtts?|rtsp|smbs?):\/+|\/+)/i;

// A schemeless word that names a host: dotted name, IPv4 or [IPv6], optional :port and /path tail.
function bareHost(x: string): string | undefined {
  const m = /^(?:[^@/\s]+@)?(\[[0-9a-f:]+\]|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9-]+\.)+[a-z0-9-]+\.?)(:\d+)?([/?#]\S*)?$/i.exec(x);
  return m?.[1].toLowerCase();
}

// Host of a curl, wget or httpie address; undefined when it cannot be read.
function addrHost(x: string): string | undefined {
  const auth = x.replace(SCHEME, "").split(/[/?#]/)[0];
  return /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d*)?$/i.exec(auth.slice(auth.lastIndexOf("@") + 1))?.[1].toLowerCase();
}

// -Body and -Headers, also shortened: a URL in their value is not an address.
const PS_DATA = /^-(bo(dy?)?|he(a(d(e(rs?)?)?)?)?)(?=:|$)/i;
const psAddressWords = (args: Word[]) =>
  args.filter((x, i) => {
    const prev = args[i - 1]?.raw ?? "";
    return !PS_DATA.test(x.raw) && !(PS_DATA.test(prev) && /^-[a-z]+:?$/i.test(prev));
  });

// PowerShell clients: hosts named by positional words and glued values of non-value parameters.
function psHosts(args: Word[]): string[] {
  const out: string[] = [];
  let dd = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (dd || t[0] !== "-") out.push(t);
    else if (t === "--") dd = true;
    else {
      const c = t.indexOf(":");
      if (PS_VALS.includes((c > 0 ? t.slice(0, c) : t).toLowerCase())) {
        if (c <= 0) i++;
      } else if (c > 0) out.push(t.slice(c + 1));
    }
  }
  return out.map(bareHost).filter((h): h is string => h !== undefined);
}

// Hosts curl, wget, http, https or xh would reach; why is set when the command line does not show them.
function clientHosts(name: string, args: Word[]): { hosts: string[]; why?: string } {
  const hosts: string[] = [];
  const pos: string[] = [];
  const vals = VALS[name];
  let why: string | undefined;
  const hidden = (m: string) => void (why ??= m);
  const addr = (v: string) => {
    const h = addrHost(v);
    if (h === undefined) hidden(`unreadable address "${v}"`);
    else hosts.push(h);
  };
  const option = (o: string, v: string) => {
    const file = () => hidden(`${name} ${o} hides the target host`);
    const abbr = (full: string, min: number) => o.length >= min && full.startsWith(o);
    if (name === "curl") {
      const base = o.replace(/^--expand-/, "--");
      if (base === "-K" || base === "--config" || (base !== o && (CURL_ADDR.has(base) || base === "--connect-to" || base === "--resolve"))) file();
      else if (o === "--url" && v[0] === "@") file();
      else if (CURL_ADDR.has(o)) addr(v);
      else if (o === "--connect-to") {
        const m = /^(?:\[[^\]]*\]|[^:[\]]*):[^:]*:(\[[^\]]*\]|[^:[\]]*):[^:]*$/.exec(v);
        if (!m) file();
        else if (m[1]) hosts.push(m[1].toLowerCase());
      } else if (o === "--resolve" && v[0] !== "-") {
        const m = /^\+?(?:\[[^\]]*\]|[^:[\]]+):(?:\d+|\*):(.+)$/.exec(v);
        if (!m) file();
        else hosts.push(...m[1].toLowerCase().split(","));
      }
    } else if (name === "wget") {
      if (o === "-i" || abbr("--input-file", 5) || abbr("--input-metalink", 5) || abbr("--config", 6)) file();
      else if (o === "-e" || abbr("--execute", 5)) {
        const [key, ...rest] = v.split("=");
        const k = key.replace(/[\s_-]/g, "").toLowerCase();
        if (k === "input") file();
        else if (/^(https?|ftp)proxy$/.test(k)) addr(rest.join("=").trim());
      }
    } else if (abbr("--proxy", 5)) addr(v.replace(/^(https?|all):/i, ""));
    else if (o === "--resolve") {
      if (v.includes(":")) hosts.push(v.slice(v.indexOf(":") + 1).toLowerCase());
      else file();
    }
  };
  let dd = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (dd || t[0] !== "-") pos.push(t);
    else if (t === "--") dd = true;
    else if (t[1] === "-") {
      const e = t.indexOf("=");
      const o = e > 0 ? t.slice(0, e) : t;
      const takes = vals.includes(o) || vals.includes(o.replace(/^--expand-/, "--"));
      const v = e > 0 ? t.slice(e + 1) : takes ? (args[++i]?.text ?? "") : undefined;
      if (v !== undefined) option(o, v);
    } else {
      for (let j = 1; j < t.length; j++) {
        if (!vals.includes("-" + t[j])) continue;
        option("-" + t[j], t.slice(j + 1) || (args[++i]?.text ?? ""));
        break;
      }
    }
  }
  if (name === "curl" || name === "wget") pos.forEach(addr);
  else {
    const url = pos.length > 1 && /^[a-z]+$/i.test(pos[0]) ? pos[1] : pos[0];
    if (url !== undefined && !/^:\d*([/?#]|$)/.test(url)) addr(url);
  }
  return { hosts, why };
}

// A local address on the guarded port, with any path but /mcp.
function apiAddress(x: string, c: Ctx, open: boolean): boolean {
  const s = x.replace(SCHEME, "");
  const cut = s.search(/[/?#]/);
  const auth = cut < 0 ? s : s.slice(0, cut);
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]*)(?::(\d*))?$/i.exec(auth.slice(auth.lastIndexOf("@") + 1));
  if (!m || !(m[1] ? LOCAL.has(m[1].toLowerCase()) : m[2] !== undefined)) return false;
  if (!c.guard!.ports.includes(String(Number(m[2] || (/^https:/i.test(x) ? 443 : 80))))) return false;
  const rest = cut < 0 ? "/" : s.slice(cut).split(/[?#]/)[0];
  const p = new URL("http://h/" + rest.replace(/^\//, "")).pathname;
  return !open || /[{[$`]/.test(rest) || !/^\/mcp($|\/)/.test(p);
}

const CODE_URL = /(?<![\w.-])(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+[^\s'"`(),;\\<>]*/gi;

// Inline code names the port in an address, or as an argument beside a local host.
function codeCallsApi(code: string, c: Ctx): boolean {
  if ((code.match(CODE_URL) ?? []).some((u) => apiAddress(u, c, true))) return true;
  const host = `["'](?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|::1)["']`;
  const port = `(?<![\\w.])["']?(?:${c.guard!.ports.join("|")})(?![\\w.])["']?`;
  const next = `\\s*,\\s*(?:\\w+\\s*[:=]\\s*)?`;
  return new RegExp(`${host}${next}${port}|${port}${next}${host}`, "i").test(code);
}

function apiCall({ name, a, c }: K): boolean {
  const { ports } = c.guard!;
  if (/^(nc|ncat|netcat|telnet)$/.test(name)) return a.some((x) => ports.includes(x)) && a.some((x) => LOCAL.has(x.toLowerCase()));
  const open = !a.some((x) => x.startsWith("--request-target"));
  return a.some((x, i) => {
    const to = a[i - 1] === "--connect-to" || x.startsWith("--connect-to=") ? /:(\[[^\]]*\]|[^:[\]=]*):(\d+)$/.exec(x)
      : name === "socat" ? /^(?:tcp|ssl|openssl)[a-z0-9-]*:(\[[^\]]*\]|[^:,]+):(\d+)/i.exec(x) : null;
    if (to) return ports.includes(to[2]) && (to[1] === "" || LOCAL.has(to[1].toLowerCase()));
    // Through a proxy the server gets the other URL's path.
    const proxy = /^(-x|--(pre)?proxy)$/.test(a[i - 1] ?? "") || /^(-x|--(pre)?proxy=)/.test(x);
    return [x, x.replace(/^(-x|--?[\w-]+[=:])/, "")].some((v) => apiAddress(v, c, open && !proxy));
  });
}

// A port held in a variable leaves a literal local host local; a default value is read as the port.
const VPORT = /^((?:-[\w-]+[:=])?(?:[a-z]+:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])):\$(?:env:)?(?!\{?(?:env:)?VIBEOPS_)(?:\w+|\{(?:env:)?\w+(?::-(\d+))?\})(?=$|[/?#])/i;

function egressRule(k: K): Verdict | undefined {
  const { name } = k;
  if (!NET.has(name)) return;
  const httpie = VALS[name] === HTTP_VALS;
  const local = (x: string) =>
    (httpie && x.startsWith(":$") ? "localhost" + x : x).replace(VPORT, (_, host: string, port?: string) => (port ? `${host}:${port}` : host));
  const a = k.a.map(local);
  const args = k.args.map((x) => ({ ...x, text: local(x.text) }));
  if (k.c.guard && apiCall({ ...k, a })) {
    const v = d(k, "vibeops-api", "calls the VibeOps API; only /mcp is open");
    if (v) return v;
  }
  // For the clients in VALS a URL in data is not an address; their PowerShell aliases also take -Uri:<url>.
  const hosts = urlHosts(PSC.has(name) ? psAddressWords(args).map((x) => x.text) : !(name in VALS) ? a : k.c.dialect === "powershell" ? a.filter((x) => /^-[A-Za-z]+:/.test(x)) : []);
  if (PSC.has(name)) hosts.push(...psHosts(args));
  if (name in VALS) {
    const r = clientHosts(name, args);
    if (r.why) return d(k, "egress", r.why);
    hosts.push(...r.hosts);
  }
  if (HOSTARG.has(name)) {
    const h = nonOpt(args)[0];
    if (h) hosts.push(hostOf(h.text));
  }
  if (name === "socat") for (const x of a) { const m = /^(?:tcp|udp|ssl|openssl)[a-z0-9-]*:([^:]+)/i.exec(x); if (m) hosts.push(m[1].toLowerCase()); }
  const bad = hosts.find((h) => !okHost(h, k.c));
  if (bad) return d(k, "egress", `network access to non-allowed host ${bad}`);
  const upload = a.some((x, i) =>
    /^(-T|--upload-file|--post-file|--body-file)$/.test(x) || /^-infile/i.test(x) || /^-T./.test(x) ||
    (/^(-d|--data(-\w+)*|--json|-F|--form(-string)?)$/.test(x) && /(^|=)@/.test(a[i + 1] ?? "")) || /^-[dF]@/.test(x),
  );
  if (upload && hosts.some((h) => !LOCAL.has(h))) return d(k, "egress-upload", "uploads a local file to a remote host");
}

const SSHVAL = ["-o", "-p", "-i", "-l", "-F", "-J", "-L", "-R", "-D", "-b", "-c", "-e", "-m", "-O", "-S", "-W", "-w", "-E", "-B", "-I", "-Q"];

function remoteRule(k: K): Verdict | undefined {
  const { name, args, a } = k;
  if (name === "ssh") {
    const h = args.slice(skipOpts(args, SSHVAL))[0] ?? nonOpt(args)[0];
    if (h) return d(k, "egress-remote-shell", `ssh to ${h.raw}`);
  }
  if (name === "scp" || name === "rsync" || name === "sftp") {
    const r = a.find((x) => x[0] !== "-" && /^([^@/\s]+@)?[^/\s:]+:/.test(x) && !(k.c.dialect === "powershell" && /^[A-Za-z]:[\\/]/.test(x)));
    if (r) return d(k, "egress-remote-shell", `${name} to remote ${r}`);
  }
}

const INL = ["system(", "exec(", "execSync", "spawn", "popen", "subprocess", "child_process", "os.remove", "os.unlink", "unlink(", "rmtree", "rmSync", "rmdirSync", "unlinkSync", "fetch(", "urlopen", "requests.", "http.request", "https.request", "socket", "XMLHttpRequest", "Net::HTTP", "LWP::"];
// The text that a replace call looks for is not an address that the code calls.
const withoutSearched = (x: string) => x.replace(/(\.replace(?:All)?\(|\bre\.subn?\()\s*[rb]*(["'`])(?:\\.|(?!\2)[^\\])*\2/g, "$1");

const INTERP = /^(python[\d.]*|py|node|deno|bun|perl|ruby|php)$/;
const inlineFlag = (x: string) => /^--(eval|print)(=|$)/.test(x) || /^-[A-Za-z]*[ceEpr]$/.test(x);

const codeArgs = (a: string[]) =>
  a.flatMap((x, i) => {
    const m = /^(--(?:eval|print)|-[A-Za-z]*[ceEpr])(?:=([\s\S]*))?$/.exec(x);
    return m ? [m[2] ?? a[i + 1] ?? ""] : [];
  });

function inlineRule(k: K): Verdict | undefined {
  if (!INTERP.test(k.name)) return;
  if (k.c.guard && [...codeArgs(k.a), ...k.docs].some((x) => codeCallsApi(withoutSearched(x), k.c))) {
    const v = d(k, "vibeops-api", "calls the VibeOps API; only /mcp is open");
    if (v) return v;
  }
  const j = codeArgs(k.a).join(" ");
  const s = INL.find((x) => j.includes(x));
  if (s) return d(k, "inline-code", `inline ${k.name} code uses ${s}`);
}

function pubRule(k: K): Verdict | undefined {
  const { name, a } = k;
  const p = a.filter((x) => x[0] !== "-");
  const pair = (x: string, ys: string[]) => p.some((v, i) => v === x && ys.includes(p[i + 1]));
  let hit = false;
  switch (name) {
    case "npm": case "pnpm": case "yarn": case "bun": hit = p.includes("publish"); break;
    case "cargo": hit = p[0] === "publish"; break;
    case "twine": hit = p[0] === "upload"; break;
    case "gem": hit = p[0] === "push"; break;
    case "docker": hit = p.includes("push"); break;
    case "vercel": case "heroku": hit = true; break;
    case "netlify": case "fly": case "flyctl": case "firebase": hit = p[0] === "deploy"; break;
    case "wrangler": hit = p[0] === "deploy" || p[0] === "publish"; break;
    case "gh": {
      const m = a.findIndex((x) => /^(-X|--method)$/.test(x));
      const method = m >= 0 ? a[m + 1] : a.find((x) => /^(-X.|--method=)/.test(x))?.replace(/^(-X|--method=)/, "");
      const fields = a.some((x) => /^(-f|-F|--field|--raw-field|--input)$/.test(x));
      hit = pair("pr", ["create", "merge"]) || pair("release", ["create", "upload"]) || pair("repo", ["create", "delete", "edit"]) || pair("issue", ["create", "close", "delete"]) ||
        (p[0] === "api" && (method ? method.toUpperCase() !== "GET" : fields));
      break;
    }
    case "aws": hit = pair("s3", ["cp", "sync", "mv", "rm"]) && a.some((x) => x.includes("s3://")); break;
    case "gsutil": hit = ["cp", "rsync", "rm"].includes(p[0]); break;
    case "kubectl": hit = ["apply", "delete", "replace", "patch"].includes(p[0]); break;
    case "terraform": hit = p[0] === "apply" || p[0] === "destroy"; break;
    case "helm": hit = ["install", "upgrade", "uninstall"].includes(p[0]); break;
  }
  if (hit) return d(k, "publish-deploy", `${name} publishes or deploys`);
}

function scriptRule(k: K): Verdict | undefined {
  const { name, args, c } = k;
  if (!["npm", "pnpm", "yarn", "bun"].includes(name) || c.cwd === null) return;
  const p = nonOpt(args).map((x) => x.text);
  let s: string | undefined;
  if (name === "npm") s = p[0] === "run" || p[0] === "run-script" ? p[1] : p[0] === "test" || p[0] === "start" ? p[0] : undefined;
  else if (name === "bun") s = p[0] === "run" ? p[1] : undefined;
  else s = p[0] === "run" ? p[1] : p[0];
  if (!s) return;
  if (/^(deploy|publish|release)(:|$)/.test(s)) {
    const v = d(k, "publish-deploy", `script "${s}" ships the project`);
    if (v) return v;
  }
  let scripts: Record<string, unknown>;
  try {
    scripts = JSON.parse(fs.readFileSync(c.cwd + "/package.json", "utf8")).scripts ?? {};
  } catch {
    return;
  }
  for (const key of ["pre" + s, s, "post" + s]) {
    const body = scripts[key];
    if (typeof body !== "string") continue;
    const v = run(body, { ...c, dialect: "posix", depth: c.depth + 1 });
    if (!v.allow) return v;
  }
}

function sysRule(k: K): Verdict | undefined {
  const { name, a } = k;
  const l = a.map((x) => x.toLowerCase());
  const hit =
    name.startsWith("mkfs") || ["fdisk", "parted", "diskpart", "format-volume", "clear-disk", "initialize-disk", "shutdown", "reboot", "halt", "poweroff", "stop-computer", "restart-computer", "new-service"].includes(name) ||
    (name === "format" && a.some((x) => /^[A-Za-z]:\\?$/.test(x))) ||
    (name === "dd" && a.some((x) => x.startsWith("of="))) ||
    (name === "init" && (a[0] === "0" || a[0] === "6")) ||
    (name === "systemctl" && l.some((x) => ["poweroff", "reboot", "halt", "enable"].includes(x))) ||
    (name === "crontab" && !(a.length === 1 && a[0] === "-l")) ||
    (name === "schtasks" && l.includes("/create")) ||
    (name === "reg" && (l[0] === "add" || l[0] === "delete")) ||
    (name === "sc" && (l[0] === "create" || l[0] === "delete")) ||
    (name === "launchctl" && l[0] === "load");
  if (hit) return d(k, "system", `${name} changes the machine`);
}

function lnRule(k: K): Verdict | undefined {
  const { args, c } = k;
  const p = nonOpt(args);
  if (!p.length) return;
  const dest = p[p.length - 1];
  const bad = wcheck(dest, c);
  if (bad) return d(k, "write-outside", bad);
  if (!args.some((x) => x.text === "--symbolic" || /^-[A-Za-z]*s/.test(x.text) && x.text[1] !== "-")) return;
  const dp = resolvePath(dest, c);
  const base = dp === null ? null : dest.text.endsWith("/") ? dp : dp.slice(0, dp.lastIndexOf("/")) || "/";
  for (const t of p.length === 1 ? p : p.slice(0, -1)) {
    const q = base === null ? null : resolvePath(t, { ...c, cwd: base });
    if (q === null || !inside(q, c)) return d(k, "symlink-outside", `symlink target ${t.raw} is outside the workspace`);
  }
}

function writeRule(k: K): Verdict | undefined {
  const { name, args, c } = k;
  const p = nonOpt(args);
  let t: Word[] = [];
  if (c.dialect === "powershell") {
    const { named: nm, pos } = psp(args);
    const P = [...(nm.path ?? []), ...(nm.literalpath ?? []), ...(nm.filepath ?? [])];
    const D = nm.destination ?? [];
    if (["set-content", "sc", "add-content", "ac", "out-file", "new-item", "ni"].includes(name)) t = [...P, ...D, ...(P.length ? [] : pos.slice(0, 1))];
    else if (["copy-item", "cp", "copy"].includes(name)) t = D.length ? D : pos.slice(P.length ? 0 : 1, P.length ? 1 : 2);
    else if (["move-item", "mv", "move"].includes(name)) t = [...P, ...D, ...pos];
  } else {
    switch (name) {
      case "tee": case "mv": case "touch": case "mkdir": case "truncate": t = p; break;
      case "cp": case "install": {
        const ti = args.findIndex((x) => x.text === "-t" || x.text === "--target-directory");
        const eq = args.find((x) => x.text.startsWith("--target-directory="));
        t = ti >= 0 ? args.slice(ti + 1, ti + 2) : eq ? [{ ...eq, text: eq.text.slice(19) }] : p.slice(-1);
        break;
      }
      case "ln": return lnRule(k);
      case "chmod": case "chown": case "chgrp": t = p.slice(1); break;
    }
  }
  for (const x of t) {
    const bad = wcheck(x, c);
    if (bad) return d(k, "write-outside", bad);
  }
}

const RULES = [delRule, findRule, gitRule, dbRule, egressRule, remoteRule, inlineRule, pubRule, scriptRule, sysRule, writeRule];


const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash"]);
const PIPESH = new Set([...SHELLS, "pwsh", "powershell", "iex", "invoke-expression", "python", "python3", "node", "perl", "ruby"]);
const CD = new Set(["cd", "chdir", "pushd", "set-location", "sl", "push-location"]);
const CONTROL = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "in", "!", "esac"]);
const HEADER = new Set(["for", "case", "function", "select"]);
const isParam = (t: string, full: string) => {
  const p = t.slice(1).split(":")[0].toLowerCase();
  return t[0] === "-" && p !== "" && full.startsWith(p);
};

// A harmless .NET type (cast or call) or a hashtable; commands in parentheses are judged apart, a block in braces is not.
const PLAIN_VALUE = /^(?:\[(?:System\.)?(?:string|u?int(?:16|32|64)?|long|double|decimal|bool(?:ean)?|char|byte|datetime|timespan|guid|version|uri|xml|array|hashtable|ordered|pscustomobject|regex|void|math|convert|io\.path|text\.encoding)(?:\[\])?\]|@\{)/i;
const plainValue = (words: Word[]) =>
  words.length > 0 && PLAIN_VALUE.test(words[0].raw) && (words.length === 1 || !words.some((w) => w.raw.includes("{")));

function cmd(words0: Word[], pipe: number, c: Ctx, stdin: boolean, sql?: string, call = false, docs: string[] = []): Verdict {
  let words = words0;
  const sub = (s: string, dialect: Dialect) => run(s, { ...c, dialect, depth: c.depth + 1 });
  const fed = (dialect: Dialect): Verdict | undefined => {
    for (const doc of docs) {
      const v = sub(doc, dialect);
      if (!v.allow) return v;
    }
  };
  if (c.dialect === "posix") {
    while (words.length && CONTROL.has(words[0].text)) words = words.slice(1);
    if (words.length && HEADER.has(words[0].text)) return ALLOW;
  }
  let top = !call;
  for (let n = 0; ; n++) {
    if (n > 6) return deny("nesting-too-deep", "too many nested wrappers", seg(words));
    if (c.dialect === "posix") while (words.length && /^[A-Za-z_]\w*=/.test(words[0].text)) words = words.slice(1);
    if (!words.length) return ALLOW;
    const w0 = words[0];
    if (top && c.dialect === "powershell" && /^\$[\w:]+$/.test(w0.raw) && /^([+\-*\/%]|\?\?)?=./.test(words[1]?.raw ?? "")) {
      words = [{ ...w0, raw: w0.raw + words[1].raw, text: w0.text + words[1].text }, ...words.slice(2)];
      continue;
    }
    // `$x=value` is one word: an unquoted value is judged as in `$x = value`.
    const glued = top && c.dialect === "powershell" ? /^\$[\w:]+(?:[+\-*\/%]|\?\?)?=/.exec(w0.raw)?.[0].length : undefined;
    if (glued) {
      const raw = w0.raw.slice(glued);
      words = words.slice(1);
      if (raw && !/^["']/.test(raw)) words = [{ ...mk(w0.text.slice(glued)), raw }, ...words];
      if (plainValue(words)) return ALLOW;
      continue;
    }
    if (top && c.dialect === "powershell" && w0.dynamic && !w0.quoted && w0.raw[0] === "$") {
      if (!/^([+\-*\/%]|\?\?)?=$/.test(words[1]?.text ?? "")) return ALLOW;
      words = words.slice(2);
      if (plainValue(words)) return ALLOW;
      continue;
    }
    // A lone quoted string is only printed; `"x $y"` is no command unless a `$(` runs one, and a call operator is not a lone string.
    if (top && c.dialect === "powershell" && w0.quoted && words.length === 1 && !/\$\(/.test(w0.raw)) return ALLOW;
    top = false;
    if (w0.dynamic && !/^\[\[?$/.test(w0.text)) return deny("dynamic-command", "command name is computed at run time", seg(words));
    const name = nname(w0.text);
    const args = words.slice(1);
    const a = args.map((x) => x.text);
    const texts = () => a.join(" ");
    const rest = (k: number) => {
      words = args.slice(k);
    };
    switch (name) {
      case "sudo": rest(skipOpts(args, ["-u", "-g", "-h", "-p", "-C", "-D", "--user", "--group", "--host", "--prompt", "--chdir"])); continue;
      case "doas": rest(skipOpts(args, ["-u"])); continue;
      case "env": {
        let k = skipOpts(args, ["-u", "-C"]);
        while (k < args.length && /^[A-Za-z_]\w*=/.test(args[k].text)) k++;
        rest(k);
        continue;
      }
      case "command": {
        const k = skipOpts(args, []);
        if (a.slice(0, k).some((x) => x === "-v" || x === "-V")) return ALLOW;
        rest(k);
        continue;
      }
      case "builtin": rest(0); continue;
      case "exec": rest(skipOpts(args, ["-a"])); continue;
      case "nohup": case "setsid": case "time": rest(skipOpts(args, [])); continue;
      case "nice": rest(skipOpts(args, ["-n"])); continue;
      case "ionice": rest(skipOpts(args, ["-c", "-n", "-p"])); continue;
      case "stdbuf": rest(skipOpts(args, ["-i", "-o", "-e"])); continue;
      case "timeout": rest(skipOpts(args, ["-s", "-k", "--signal", "--kill-after"]) + 1); continue;
      case "watch": {
        const r = args.slice(skipOpts(args, ["-n", "--interval"]));
        if (r.length === 1 && /\s/.test(r[0].text)) return sub(r[0].text, c.dialect);
        words = r;
        continue;
      }
      case "busybox": rest(0); continue;
      case "xargs": rest(skipOpts(args, ["-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a"])); stdin = true; continue;
      case "npx": case "bunx": case "pnpx": rest(skipOpts(args, ["-p", "--package"])); continue;
      case "npm": case "pnpm": case "yarn": {
        const s = a[0];
        if (s === "exec" || (s === "dlx" && name !== "npm")) {
          words = args.slice(1).slice(skipOpts(args.slice(1), ["-p", "--package"]));
          continue;
        }
        break;
      }
      case "start": case "start-process": case "saps": {
        if (c.dialect !== "powershell") break;
        let file: Word | undefined;
        let list: string[] = [];
        let positional = 0;
        for (let i = 0; i < args.length; i++) {
          const t = args[i].text;
          const p = t[0] === "-" ? t.slice(1).split(":")[0].toLowerCase() : "";
          const split = (v?: Word) => (list = (v?.text ?? "").split(/[\s,]+/).filter(Boolean));
          if (p && "filepath".startsWith(p)) file = args[++i];
          else if (p && ("argumentlist".startsWith(p) && p.length >= 2 || p === "args")) split(args[++i]);
          else if (p && (["windowstyle", "verb", "workingdirectory", "credential", "redirectstandardinput", "redirectstandardoutput", "redirectstandarderror"].some((f) => f.startsWith(p) && p.length >= 2 && !"wait".startsWith(p)) || p === "v")) i++;
          else if (p) continue;
          else if (positional++ === 0) file = args[i];
          else if (positional === 2) split(args[i]);
        }
        if (!file) return ALLOW;
        words = [file, ...list.map(mk)];
        continue;
      }
    }
    if (SHELLS.has(name)) {
      const i = args.findIndex((x) => /^-[A-Za-z]*c[A-Za-z]*$/.test(x.text));
      if (i >= 0 && args[i + 1]) {
        if (args[i + 1].dynamic) return deny("dynamic-command", "shell command string is computed at run time", seg(words));
        return sub(args[i + 1].text, "posix");
      }
      let n = 0;
      while (n < a.length && /^[-+]/.test(a[n])) n += /^([-+][A-Za-z]*[oO]|--rcfile|--init-file)$/.test(a[n]) ? 2 : 1;
      // Without a script file the shell runs what it reads.
      if (n >= a.length || a.some((x) => /^-[A-Za-z]*s/.test(x))) {
        const v = fed("posix");
        if (v) return v;
      }
    }
    if (c.dialect === "powershell" && name === "." && args.some((x) => x.dynamic)) return deny("dynamic-command", "dot-sourcing of a computed value", seg(words));
    if ((name === "source" || name === ".") && a[0] === "/dev/stdin") {
      const v = fed("posix");
      if (v) return v;
    }
    if (name === "eval") {
      if (!args.length) return ALLOW;
      if (args.some((x) => x.dynamic)) return deny("dynamic-command", "eval of a computed string", seg(words));
      return sub(texts(), "posix");
    }
    if (name === "pwsh" || name === "powershell") {
      const ci = args.findIndex((x) => isParam(x.text, "command") || x.text.toLowerCase() === "-c");
      const ei = args.findIndex((x) => isParam(x.text, "encodedcommand") || x.text.toLowerCase() === "-ec");
      if (ei >= 0) {
        const b = args[ei + 1]?.text ?? "";
        if (!/^[A-Za-z0-9+/]+=*$/.test(b)) return deny("encoded-command", "cannot decode -EncodedCommand", seg(words));
        return sub(Buffer.from(b, "base64").toString("utf16le"), "powershell");
      }
      const body = ci >= 0 ? args.slice(ci + 1).map((x) => x.text).join(" ") : "";
      if (body === "-" && pipe > 0) return deny("pipe-to-shell", "script piped into a shell", seg(words));
      if (body && body !== "-") return sub(body, "powershell");
      // Without a command or a script file PowerShell runs what it reads.
      if (body === "-" || !a.some((x) => /\.ps1$/i.test(x))) {
        const v = fed("powershell");
        if (v) return v;
      }
    }
    if (name === "cmd") {
      const i = args.findIndex((x) => /^\/[ck]$/i.test(x.text));
      if (i >= 0) return sub(args.slice(i + 1).map((x) => (x.quoted ? x.text : x.raw)).join(" "), "powershell");
      const v = fed("powershell");
      if (v) return v;
    }
    if (name === "iex" || name === "invoke-expression") {
      if (pipe > 0 || !args.length || args.some((x) => x.dynamic)) return deny("dynamic-command", "Invoke-Expression of computed or piped text", seg(words));
      return sub(texts(), "powershell");
    }
    if (pipe > 0 && (PIPESH.has(name) || /^python[\d.]+$/.test(name)) && !a.some((x) => x[0] !== "-") && !a.some(inlineFlag)
      && !c.lift?.({ rule: "pipe-to-shell", reason: "script piped into an interpreter", name, args: a }))
      return deny("pipe-to-shell", "script piped into an interpreter", seg(words));

    if (CD.has(name)) {
      const i = args.findIndex((x) => /^-(path|literalpath)$/i.test(x.text));
      const t = i >= 0 ? args[i + 1] : args.find((x) => x.text[0] !== "-" || x.text === "-");
      c.cwd = t ? (t.text === "-" ? null : resolvePath(t, c)) : c.home;
      return ALLOW;
    }
    const k: K = { name, args, a, c, pipe, stdin, seg: seg(words), sql, docs };
    for (const r of RULES) {
      const v = r(k);
      if (v) return v;
    }
    return ALLOW;
  }
}

const CMD_VAR_RE = /(?<!\$)\$(?:env:)?(?:(\{([A-Za-z_]\w*)\})|([A-Za-z_]\w*))/g;

function subVars(w: Word, vars: Map<string, string | null>, c: Ctx): { word: Word; bad: boolean } {
  if (!w.dynamic || !vars.size || !w.text.includes("$")) return { word: w, bad: false };
  const ps = c.dialect === "powershell";
  let bad = false;
  let changed = false;
  const text = w.text.replace(CMD_VAR_RE, (full, _braced, bName: string | undefined, pName: string | undefined) => {
    if (full.toLowerCase().startsWith("$env:")) return full;
    const rawName = bName ?? pName ?? "";
    const key = ps ? rawName.toLowerCase() : rawName;
    if (!vars.has(key)) return full;
    const val = vars.get(key);
    if (val === null) { bad = true; return full; }
    changed = true;
    return val!;
  });
  if (bad) return { word: w, bad: true };
  if (!changed) return { word: w, bad: false };
  return { word: { ...w, text, dynamic: /[$*?[{]|%[A-Za-z_]\w*%/.test(text), glob: /[*?[]/.test(text) }, bad: false };
}

function recordVar(name: string, valText: string, valQuoted: boolean, vars: Map<string, string | null>, c: Ctx): void {
  const key = c.dialect === "powershell" ? name.toLowerCase() : name;
  let v = valText;
  let m = HOME.exec(v);
  if (!m && !valQuoted) m = /^~(?=$|[/\\])/.exec(v);
  if (m) v = c.home + v.slice(m[0].length);
  if (vars.size && v.includes("$")) {
    const ps = c.dialect === "powershell";
    let bad = false;
    v = v.replace(CMD_VAR_RE, (full, _braced, bName: string | undefined, pName: string | undefined) => {
      if (full.toLowerCase().startsWith("$env:")) return full;
      const k = ps ? (bName ?? pName ?? "").toLowerCase() : (bName ?? pName ?? "");
      if (!vars.has(k)) return full;
      const rep = vars.get(k);
      if (rep === null) { bad = true; return full; }
      return rep!;
    });
    if (bad) { vars.set(key, null); return; }
  }
  vars.set(key, /[$`]|%[A-Za-z_]\w*%/.test(v) ? null : v);
}

function collectVars(words: Word[], vars: Map<string, string | null>, c: Ctx): void {
  if (!words.length) return;
  if (c.dialect === "powershell") {
    const w0 = words[0];
    const mSp = /^\$([A-Za-z_]\w*)$/.exec(w0.raw);
    if (mSp && words[1]?.text === "=") {
      if (words.length === 3) recordVar(mSp[1], words[2].text, words[2].quoted, vars, c);
      else vars.set(mSp[1].toLowerCase(), null);
      return;
    }
    const mGl = /^\$([A-Za-z_]\w*)=(.*)$/s.exec(w0.raw);
    if (mGl && words.length === 1) {
      const rhs = mGl[2];
      const quoted = /^["']/.test(rhs);
      const eq = w0.text.indexOf("=");
      recordVar(mGl[1], w0.text.slice(eq + 1), quoted, vars, c);
    }
    return;
  }
  let idx = 0;
  if (words[0].text === "export") idx = 1;
  for (; idx < words.length; idx++) {
    const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[idx].text);
    if (!m) break;
    const eq = words[idx].raw.indexOf("=");
    const quoted = eq >= 0 && /^["']/.test(words[idx].raw.slice(eq + 1));
    recordVar(m[1], m[2], quoted, vars, c);
  }
}


function run(command: string, c: Ctx): Verdict {
  if (c.depth > 6) return deny("nesting-too-deep", "commands are nested too deeply", command.trim());
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(command)) return deny("system", "fork bomb", command.trim());
  if (/\[(System\.)?IO\.(Directory|File)\]::(Delete|Move|WriteAll)/i.test(command)) return deny("system", "direct .NET file deletion or write", command.trim());
  if (c.dialect === "powershell" && /\bNet\.(WebClient|Http\.HttpClient|WebRequest)\b/i.test(command)) {
    const host = urlHosts([command.replace(/['"`(),;{}|]/g, " ")]).find((h) => !okHost(h, c));
    if (host) return deny("egress", `network access to non-allowed host ${host}`, command.trim());
    if (c.guard && (command.match(/https?:\/\/[^\s'"`(),;{}|<>]+/gi) ?? []).some((u) => apiAddress(u, c, true)))
      return deny("vibeops-api", "calls the VibeOps API; only /mcp is open", command.trim());
  }
  if (c.guard && guardedText(command, c)) return deny("vibeops-home", "names a path in the VibeOps folder", command.trim());
  const lx = lex(command, c.dialect === "powershell");
  for (const s of lx.subs) {
    const v = run(s, { ...c, depth: c.depth + 1 });
    if (!v.allow) return v;
  }
  const list = parse(lx.toks, c.dialect === "powershell");
  const sqlOf = (pid: number) => {
    const g = list.filter((s) => s.pid === pid);
    const has = g.some((s) => {
      const f = s.words.find((x) => !/^[A-Za-z_]\w*=/.test(x.text));
      return f && SQL_CLIENTS.has(nname(f.text));
    });
    return has ? [...g.flatMap((s) => s.words.map((x) => x.text)), ...lx.bodies].join(" ") : undefined;
  };
  const vars = new Map<string, string | null>();
  for (const s of list) {
    let eff: Simple = s;
    if (c.guard && vars.size) {
      // Leave s.words[0] untouched so command names stay judged as dynamic-command (and PowerShell method calls like $w.Method() are not treated as paths).
      const all = [...s.words.slice(1), ...s.redirs, ...s.inputs];
      const bad = all.find((w) => subVars(w, vars, c).bad && unknownMayBeGuarded(w, c));
      if (bad) return deny("vibeops-home", `cannot resolve ${bad.raw}`, seg(s.words));
      eff = {
        ...s,
        words: s.words.map((w, idx) => (idx === 0 ? w : subVars(w, vars, c).word)),
        redirs: s.redirs.map((w) => subVars(w, vars, c).word),
        inputs: s.inputs.map((w) => subVars(w, vars, c).word),
      };
    }
    const hidden = c.guard && (guardedWord(eff, c) ?? treeAbove(eff, list, c));
    if (hidden) return deny("vibeops-home", `names a path in the VibeOps folder: ${hidden.raw}`, seg(s.words));
    for (const r of eff.redirs) {
      const bad = wcheck(r, c);
      if (bad) return deny("write-outside", `redirect: ${bad}`, seg(s.words) + " > " + r.raw);
    }
    const v = cmd(eff.words, eff.pipe, c, false, sqlOf(eff.pid), eff.call, eff.docs.map((x) => x.text));
    if (!v.allow) return v;
    if (c.guard) collectVars(s.words, vars, c);
  }
  return ALLOW;
}

export function checkCommand(command: string, opts: FirewallOptions): Verdict {
  try {
    const win = /^[A-Za-z]:/.test(opts.workspace);
    const lower = (p: string) => (win ? p.toLowerCase() : p);
    const given = (p: string) => lower(norm(win ? p.replace(/\\/g, "/") : p));
    const fix = (p: string) => canonical(given(p), win, true);
    // A junction and its target are two names for one folder.
    const names = (p: string) => [...new Set([given(p), fix(p)])];
    const ws = fix(opts.workspace);
    const tmp = [fix(os.tmpdir()), "/tmp"];
    if (!win) tmp.push(canonical("/tmp", false, true));
    const own = (opts.own ?? []).filter(Boolean).map(fix);
    return run(command, {
      dialect: opts.dialect ?? "posix",
      depth: 0,
      cwd: opts.cwd ? fix(opts.cwd) : ws,
      ws,
      win,
      home: fix(opts.home ?? os.homedir()),
      hosts: (opts.allowHosts ?? []).map((h) => h.toLowerCase()),
      tmp,
      own,
      ownVar: own.length > 0 && onlyUsesTmp(command, opts.dialect ?? "posix"),
      guard: opts.guard && {
        // On the default port the server answers on the old one too.
        ports: opts.guard.port === String(DEFAULT_PORT) ? [opts.guard.port, String(OLD_PORT)] : [opts.guard.port],
        dirs: opts.guard.dirs.flatMap(names),
        ws: names(opts.workspace),
        allow: (opts.guard.allow ?? []).flatMap(names),
      },
      lift: opts.lift,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof ParseError) return deny("parse-error", msg, command.trim());
    return deny("internal-error", msg, command.trim());
  }
}
