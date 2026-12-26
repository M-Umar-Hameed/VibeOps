import React, { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AttachmentImage } from "./AttachmentImage.js";
import { parseFileRef, splitFilePaths } from "./chat/fileFind.js";

export type FilePathsCtx = { files: ReadonlySet<string>; open: (path: string, line?: number) => void };
export const FilePaths = React.createContext<FilePathsCtx | null>(null);

// A chat attachment's path (see forge-routes.ts) always sits under an
// "attachments" dir and ends in "<uuid>.<ext>". Any other image link is
// untrusted model output and must not load an arbitrary URL.
const ATTACHMENT_FILE_RE = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;

export function attachmentFile(path: string): string | null {
  const file = path.split("/").pop() ?? "";
  return path.includes("/attachments/") && ATTACHMENT_FILE_RE.test(file) ? file : null;
}

export type Block =
  | { t: "p"; text: string }
  | { t: "h"; level: number; text: string }
  | { t: "hr" }
  | { t: "code"; lang: string; code: string }
  | { t: "quote"; blocks: Block[] }
  | { t: "table"; head: string[]; rows: string[][] }
  | { t: "list"; ordered: boolean; start: number; items: { text: string; children: Block[] }[] };

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^`]*)$/;
const ITEM_RE = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const RULE_RE = /^([-*_])(?:\s*\1){2,}$/;
const MAX_DEPTH = 6;

function cells(line: string): string[] {
  const parts = line.trim().split(/(?<!\\)\|/);
  if (parts.length > 1 && !parts[0].trim()) parts.shift();
  if (parts.length > 1 && !parts[parts.length - 1].trim()) parts.pop();
  return parts.slice(0, 50).map((c) => c.trim().replace(/\\\|/g, "|"));
}

const isSeparator = (line: string) => line.includes("-") && line.includes("|") && cells(line).every((c) => /^:?-+:?$/.test(c));

export function parse(text: string, depth = 0): Block[] {
  const lines = text.split(/\r?\n/);
  const out: Block[] = [];
  let para: string[] = [];
  let lists: { indent: number; block: Extract<Block, { t: "list" }> }[] = [];
  const flush = () => {
    if (para.length) out.push({ t: "p", text: para.join(" ") });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) { flush(); continue; }

    const fence = FENCE_RE.exec(raw);
    if (fence) {
      flush(); lists = [];
      const mark = fence[1];
      const indent = raw.length - raw.trimStart().length;
      const body: string[] = [];
      let closed = false;
      for (i++; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t.length >= mark.length && t === mark[0].repeat(t.length)) { closed = true; break; }
        body.push(lines[i].slice(Math.min(indent, lines[i].length - lines[i].trimStart().length)));
      }
      // A closing fence that is still arriving must not flash up as code.
      const last = body[body.length - 1]?.trim();
      if (!closed && last && last === mark[0].repeat(last.length)) body.pop();
      out.push({ t: "code", lang: fence[2].trim().split(/\s+/)[0], code: body.join("\n") });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { flush(); lists = []; out.push({ t: "h", level: heading[1].length, text: heading[2] }); continue; }

    if (RULE_RE.test(line)) { flush(); lists = []; out.push({ t: "hr" }); continue; }

    if (line.includes("|") && i + 1 < lines.length && isSeparator(lines[i + 1])) {
      flush(); lists = [];
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) {
        const row = cells(lines[i]);
        rows.push(head.map((_, c) => row[c] ?? ""));
      }
      i--;
      out.push({ t: "table", head, rows });
      continue;
    }

    if (line.startsWith(">") && depth < MAX_DEPTH) {
      flush(); lists = [];
      const inner: string[] = [];
      for (; i < lines.length && lines[i].trim().startsWith(">"); i++) inner.push(lines[i].trim().replace(/^> ?/, ""));
      i--;
      out.push({ t: "quote", blocks: parse(inner.join("\n"), depth + 1) });
      continue;
    }

    const item = ITEM_RE.exec(raw);
    if (item) {
      flush();
      const indent = item[1].length;
      const ordered = item[3] !== undefined;
      while (lists.length && indent < lists[lists.length - 1].indent) lists.pop();
      let top = lists[lists.length - 1];
      const deeper = !!top && indent >= top.indent + 2 && lists.length < MAX_DEPTH;
      if (top && !deeper && top.block.ordered !== ordered) { lists.pop(); top = lists[lists.length - 1]; }
      if (!top || deeper || top.block.ordered !== ordered) {
        const block: Extract<Block, { t: "list" }> = { t: "list", ordered, start: ordered ? Number(item[3]) : 1, items: [] };
        if (top) top.block.items[top.block.items.length - 1].children.push(block);
        else out.push(block);
        lists.push({ indent, block });
        top = lists[lists.length - 1];
      }
      top.block.items.push({ text: item[4], children: [] });
      continue;
    }

    const open = lists[lists.length - 1];
    if (open && raw.startsWith(" ") && !para.length) {
      const last = open.block.items[open.block.items.length - 1];
      last.text += ` ${line}`;
      continue;
    }
    lists = [];
    para.push(line);
  }
  flush();
  return out;
}

// Bounded quantifiers and classes without the opening character keep this linear on hostile input.
const INLINE_RE =
  /(`[^`\n]+`)|!\[([^[\]\n]{0,500})\]\(([^()\n]{1,2000})\)|\[([^[\]\n]{1,500})\]\(((?:[^()\s]|\([^()\s]{0,500}\)){1,2000})\)|(\*\*)|(?<![\w*])\*(?![\s*])([^*\n]{1,1000}?)(?<!\s)\*(?![\w*])|(?<![\w_])_(?![\s_])([^_\n]{1,1000}?)(?<!\s)_(?![\w_])/g;

const linkClass = "text-on-surface underline decoration-outline underline-offset-2 hover:decoration-on-surface";

export function go(path: string) {
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export async function openOutside(url: string) {
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function link(key: number, label: string, href: string, filePaths: FilePathsCtx | null): React.ReactNode | null {
  if (/^https?:\/\//i.test(href)) {
    return (
      <a key={key} href={href} target="_blank" rel="noreferrer noopener" className={linkClass}
        onClick={(e) => { e.preventDefault(); void openOutside(href); }}>{label}</a>
    );
  }
  if (filePaths) {
    const ref = parseFileRef(href);
    if (ref && filePaths.files.has(ref.path)) {
      return (
        <button key={key} type="button" className={linkClass} onClick={() => filePaths.open(ref.path, ref.line)}>
          {label}
        </button>
      );
    }
  }
  // An agent names files of its folder by their full address: the file opens here when the chat knows it, else only its name stays.
  if (/^file:\/\//i.test(href)) {
    const [, full = "", line] = /^file:\/\/\/?(.*?)(?:#L(\d+).*)?$/i.exec(href) ?? [];
    let path = full.replace(/\\/g, "/");
    try { path = decodeURI(path); } catch { /* as it stands */ }
    const known = filePaths && [...filePaths.files].find((f) => path === f || path.endsWith(`/${f}`));
    return known
      ? <button key={key} type="button" className={linkClass} onClick={() => filePaths.open(known, line ? Number(line) : undefined)}>{label}</button>
      : <span key={key}>{label}</span>;
  }
  if (/^\/(?![/\\])[^\\]*$/.test(href)) {
    return <a key={key} href={href} className={linkClass} onClick={(e) => { e.preventDefault(); go(href); }}>{label}</a>;
  }
  return null;
}

function inline(text: string, filePaths: FilePathsCtx | null): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let bold: React.ReactNode[] | null = null;
  let key = 0;
  let from = 0;
  const push = (n: React.ReactNode) => { (bold ?? out).push(n); };
  const plain = (s: string) => {
    if (!s) return;
    if (!filePaths) {
      push(<React.Fragment key={key++}>{s}</React.Fragment>);
      return;
    }
    for (const part of splitFilePaths(s, filePaths.files)) {
      if (part.t === "text") push(<React.Fragment key={key++}>{part.v}</React.Fragment>);
      else {
        push(
          <button key={key++} type="button" className={linkClass} onClick={() => filePaths.open(part.path, part.line)}>
            {part.raw}
          </button>,
        );
      }
    }
  };
  for (const m of text.matchAll(INLINE_RE)) {
    plain(text.slice(from, m.index));
    from = m.index + m[0].length;
    const [all, code, alt, src, label, href, stars, em1, em2] = m;
    if (code) {
      const inner = code.slice(1, -1);
      const ref = filePaths ? parseFileRef(inner) : null;
      if (ref && filePaths?.files.has(ref.path)) {
        push(
          <button key={key++} type="button" className={`font-mono text-[13px] bg-surface-container-highest px-1 rounded ${linkClass}`} onClick={() => filePaths.open(ref.path, ref.line)}>
            {inner}
          </button>,
        );
      } else {
        push(<code key={key++} className="font-mono text-[13px] bg-surface-container-highest px-1 rounded">{inner}</code>);
      }
    } else if (src !== undefined) {
      const file = attachmentFile(src);
      if (file) push(<AttachmentImage key={key++} file={file} alt={alt} />);
      else plain(all);
    } else if (href !== undefined) {
      const a = link(key, label, href, filePaths);
      if (a) { key++; push(a); } else plain(all);
    } else if (stars) {
      if (bold) { out.push(<strong key={key++} className="font-semibold">{bold}</strong>); bold = null; }
      else bold = [];
    } else {
      push(<em key={key++}>{em1 ?? em2}</em>);
    }
  }
  plain(text.slice(from));
  const rest = bold as React.ReactNode[] | null;
  if (rest?.length) out.push(<strong key={key++} className="font-semibold">{rest}</strong>);
  return out;
}

const CODE_LINES = 24;
const toolClass = "text-xs text-on-surface-variant hover:text-on-surface";

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [wrap, setWrap] = useState(false);
  const [all, setAll] = useState(false);
  const [label, setLabel] = useState<"Copy" | "Copied" | "Copy failed">("Copy");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { clearTimeout(timer.current); }, []);
  const flash = (next: "Copied" | "Copy failed") => {
    setLabel(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setLabel("Copy"), 2000);
  };
  const lines = code.split("\n");
  const shown = all ? lines : lines.slice(0, CODE_LINES);
  return (
    <div className="rounded-lg border border-white/10 bg-surface-container-lowest">
      <div className="flex items-center gap-3 px-3 h-8 border-b border-white/5">
        <span className="text-xs text-outline flex-1 truncate">{lang}</span>
        <button type="button" className={toolClass} aria-pressed={wrap} onClick={() => setWrap(!wrap)}>Wrap</button>
        <button type="button" className={toolClass}
          onClick={() => {
            const clip = navigator.clipboard;
            if (!clip?.writeText) { flash("Copy failed"); return; }
            void clip.writeText(code).then(() => flash("Copied"), () => flash("Copy failed"));
          }}>
          {label}
        </button>
      </div>
      <pre className={`p-3 overflow-x-auto font-mono text-[13px] leading-5 ${wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : ""}`}>
        {lang === "diff"
          ? shown.map((l, i) => {
              const kind = l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : undefined;
              return (
                <span key={i} data-diff={kind} className={`block min-h-5 ${kind === "add" ? "text-green-400" : kind === "del" ? "text-error" : ""}`}>{l}</span>
              );
            })
          : shown.join("\n")}
      </pre>
      {!all && lines.length > CODE_LINES && (
        <button type="button" className={`w-full h-8 border-t border-white/5 ${toolClass}`} onClick={() => setAll(true)}>
          Show all {lines.length} lines
        </button>
      )}
    </div>
  );
}

function render(blocks: Block[], filePaths: FilePathsCtx | null): React.ReactNode[] {
  return blocks.map((b, key) => {
    switch (b.t) {
      case "p": return <p key={key}>{inline(b.text, filePaths)}</p>;
      case "h": {
        const Tag = b.level <= 2 ? "h3" : "h4";
        return <Tag key={key} className={`font-semibold mt-3 first:mt-0 ${b.level <= 2 ? "text-[15px]" : "text-sm"}`}>{inline(b.text, filePaths)}</Tag>;
      }
      case "hr": return <hr key={key} className="border-white/10" />;
      case "code": return <CodeBlock key={key} lang={b.lang} code={b.code} />;
      case "quote":
        return <blockquote key={key} className="border-l-2 border-white/10 pl-3 text-on-surface-variant space-y-2">{render(b.blocks, filePaths)}</blockquote>;
      case "table":
        return (
          <div key={key} className="overflow-x-auto">
            <table className="border-collapse text-left">
              <thead>
                <tr>{b.head.map((c, i) => <th key={i} className="border-b border-white/20 py-1 pr-4 font-semibold align-bottom">{inline(c, filePaths)}</th>)}</tr>
              </thead>
              <tbody>
                {b.rows.map((r, i) => (
                  <tr key={i}>{r.map((c, j) => <td key={j} className="border-b border-white/5 py-1 pr-4 align-top">{inline(c, filePaths)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "list": {
        const items = b.items.map((it, i) => <li key={i} className="space-y-1">{inline(it.text, filePaths)}{render(it.children, filePaths)}</li>);
        return b.ordered
          ? <ol key={key} start={b.start} className="list-decimal pl-5 space-y-1">{items}</ol>
          : <ul key={key} className="list-disc pl-5 space-y-1">{items}</ul>;
      }
    }
  });
}

export function segments(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let start = 0;
  let fence: { ch: string; len: number } | null = null;
  let inList = false;
  let hasContent = false;
  const push = (end: number) => {
    if (hasContent) out.push(lines.slice(start, end).join("\n"));
    start = end;
    hasContent = false;
    inList = false;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (fence) {
      if (line.length >= fence.len && line === fence.ch.repeat(line.length)) fence = null;
      hasContent = true;
      continue;
    }
    if (!line) {
      if (!hasContent) { start = i + 1; continue; }
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next >= lines.length) { push(i); break; }
      const nextRaw = lines[next];
      const nextTrim = nextRaw.trim();
      const nextContinues = /^\s/.test(nextRaw) || ITEM_RE.test(nextRaw) || nextTrim.startsWith(">") || nextTrim.startsWith("|");
      const prevTable = (lines[i - 1] ?? "").includes("|");
      if (!inList && !prevTable && !nextContinues) {
        push(i);
        start = next;
      }
      i = next - 1;
      continue;
    }
    hasContent = true;
    const f = FENCE_RE.exec(raw);
    if (f) {
      fence = { ch: f[1][0], len: f[1].length };
      inList = false;
      continue;
    }
    if (/^(#{1,6})\s+/.test(line) || RULE_RE.test(line) || line.startsWith(">") || (line.includes("|") && i + 1 < lines.length && isSeparator(lines[i + 1]))) {
      inList = false;
      continue;
    }
    if (ITEM_RE.test(raw)) {
      inList = true;
      continue;
    }
    if (!(inList && raw.startsWith(" "))) inList = false;
  }
  push(lines.length);
  return out;
}

const Chunk = memo(function Chunk({ text, filePaths }: { text: string; filePaths: FilePathsCtx | null }) {
  return <>{render(parse(text), filePaths)}</>;
});

// Renders untrusted model output as React elements only: no HTML parsing,
// no dangerouslySetInnerHTML. Raw HTML in input stays literal text.
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const filePaths = useContext(FilePaths);
  const parts = useMemo(() => segments(text), [text]);
  return (
    <div className={`${className ?? "space-y-2 leading-relaxed text-left"} break-words [overflow-wrap:anywhere]`}>
      {parts.map((part, i) => <Chunk key={i} text={part} filePaths={filePaths} />)}
    </div>
  );
});
