/**
 * The context packer (PET-1273): cuts sources into small chunks with ids, so a small local model reads only
 * what it needs and a proposal can cite where each fact came from. Recall is the first search surface. A
 * Prometheus query is a live read, and its chunk says when it was read.
 */
export interface Chunk {
  /** Unique within a pack: `C1`, `C2`. Short, so a small model copies it correctly. */
  id: string;
  /** Where it came from, such as `recall:vault:Systems/search.md` or `live:prometheus:up`. */
  ref: string;
  text: string;
}

export interface Source {
  ref: string;
  text: string;
  /** Repeated on every chunk of this source, so a later part of a live read still says when it was read. */
  header?: string;
}

/** Recall's longest chunk. PACK_CHARS keeps a pack inside the gateway's 20,000-character prompt. */
export const CHUNK_CHARS = 1800;
export const PACK_CHARS = 14_400;
/** Sections are often a few hundred characters, so eight of them left most of the room empty. */
export const PACK_CHUNKS = 14;

/** Splits on line breaks where it can, so a quote rarely spans two chunks. */
export function split(text: string, max = CHUNK_CHARS): string[] {
  if (max < 200) throw new Error("a chunk header leaves no room for text; shorten the query");
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const nl = rest.lastIndexOf("\n", max);
    const at = nl > max / 2 ? nl : max;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** Keeps sources in order, so put live reads first. Returns what it dropped so the caller can say so. */
export function pack(sources: Source[]): { chunks: Chunk[]; dropped: number } {
  const chunks: Chunk[] = [];
  let used = 0;
  let dropped = 0;
  for (const s of sources) {
    const head = s.header ? `${s.header}\n` : "";
    for (const part of split(s.text, CHUNK_CHARS - head.length)) {
      const text = head + part;
      if (chunks.length >= PACK_CHUNKS || used + text.length > PACK_CHARS) {
        dropped++;
        continue;
      }
      chunks.push({ id: `C${chunks.length + 1}`, ref: s.ref, text });
      used += text.length;
    }
  }
  return { chunks, dropped };
}

/** Recall ranks old notes beside current ones. A proposal reads the lab as it is, so history stays out. */
const HISTORY = /^recall:vault:(Archive|Claude\/threads)\//;
/** Recall's largest answer. The pack keeps the first chunks that fit, after history is dropped. */
export const RECALL_K = 20;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A ticket or change key, a path, a file name or a PR number: text that keyword search finds and meaning can miss. */
const EXACT = /\b[A-Z]{2,5}-\d+\b|\S[/_]\S|\w\.(ts|py|sh|yml|yaml|md|tf|json)\b|#\d+/;

/** Meaning finds reworded questions best (petedio-search#29). An exact key needs keyword too. */
export const recallMode = (query: string): "meaning" | "hybrid" => (EXACT.test(query) ? "hybrid" : "meaning");

/** Recall's `GET /api/search`. A failed read is an error, never an empty result. */
export async function recall(base: string, token: string, query: string, k: number, f: Fetch = fetch): Promise<Source[]> {
  const url = `${base.replace(/\/$/, "")}/api/search?q=${encodeURIComponent(query)}&k=${k}&mode=${recallMode(query)}`;
  const res = await f(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`recall answered ${res.status}`);
  const body = (await res.json()) as { results?: unknown; hits?: unknown };
  const hits = body.results ?? body.hits;
  if (!Array.isArray(hits)) throw new Error("recall answered without a result list");
  return (hits as Array<{ id?: string; source?: string; ref?: string; text?: string }>)
    .filter((h) => typeof h.text === "string" && typeof h.ref === "string")
    .map((h) => ({ // Recall's chunk id names the section. It can renumber after an edit, so the pack keeps the text too.
      ref: `recall:${h.id ?? `${h.source}:${h.ref}`}`, text: h.text! }))
    .filter((s) => !HISTORY.test(s.ref));
}

/** A document is read whole only when it is this short, so one runbook cannot crowd out everything else. */
export const DOC_CHARS = 6_000;
/** The rest of the pack stays for the other asks. */
export const DOC_CHUNKS = 8;
/** A search that keeps landing on one document is about that document. */
export const DOC_HITS = 3;

/** The document most of the searches' hits are sections of, or null. A ref ends `#<section>`. */
export function mainDoc(lists: Source[][]): string | null {
  const sections = new Map<string, Set<string>>();
  for (const s of lists.flat()) {
    const doc = /^recall:((?:repo|vault):.+)#\d+$/.exec(s.ref)?.[1];
    if (doc) sections.set(doc, (sections.get(doc) ?? new Set()).add(s.ref));
  }
  const [top] = [...sections].sort((a, b) => b[1].size - a[1].size);
  return top && top[1].size >= DOC_HITS ? top[0] : null;
}

/**
 * Recall's `GET /api/doc`: every section of one document, in order. Too long a document is left to search, and
 * so is one the service cannot give: an older service, or a document removed since the search.
 */
export async function wholeDoc(base: string, token: string, doc: string, f: Fetch = fetch): Promise<Source[]> {
  const at = doc.indexOf(":");
  const url = `${base.replace(/\/$/, "")}/api/doc?source=${doc.slice(0, at)}&ref=${encodeURIComponent(doc.slice(at + 1))}`;
  const res = await f(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) {
    console.log(JSON.stringify({ event: "proposal_doc_missing", doc }));
    return [];
  }
  if (!res.ok) throw new Error(`recall answered ${res.status} for a document`);
  const chunks = ((await res.json()) as { chunks?: Array<{ id?: unknown; text?: unknown }> }).chunks;
  if (!Array.isArray(chunks)) throw new Error("recall answered without a chunk list");
  const all = chunks.flatMap((c) => (typeof c.id === "string" && typeof c.text === "string" ? [{ ref: `recall:${c.id}`, text: c.text }] : []));
  return all.length <= DOC_CHUNKS && all.reduce((n, s) => n + s.text.length, 0) <= DOC_CHARS ? all : [];
}

/** One instant query, rendered as lines of `labels = value`. An empty result is an error: it proves nothing. */
export async function prometheus(base: string, query: string, now: Date, f: Fetch = fetch): Promise<Source> {
  const res = await f(`${base.replace(/\/$/, "")}/api/v1/query?query=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`prometheus answered ${res.status}`);
  const body = (await res.json()) as { data?: { result?: Array<{ metric: Record<string, string>; value: [number, string] }> } };
  const rows = body.data?.result;
  if (!rows?.length) throw new Error(`prometheus returned no series for ${query}`);
  const lines = rows.map((r) => `${Object.entries(r.metric).map(([k, v]) => `${k}=${v}`).join(" ")} value=${r.value[1]}`);
  return { ref: `live:prometheus:${query}`, header: `Live read at ${now.toISOString()} of ${query}`, text: lines.join("\n") };
}
