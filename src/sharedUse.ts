// Counts the requests that still sign in with the shared LLM_ASK_TOKEN (PET-1080), so you can see who must
// get a token of their own before you unset it. It holds route names and caller names only, never a token.
const MAX_CALLERS = 50;

export class SharedUse {
  private counts = new Map<string, number>();
  private callers = new Set<string>();
  constructor(private log: (line: string) => void = console.log) {}

  /** `caller` is the name the request claimed, or "-" on a route that carries none. */
  note(route: string, caller: string): void {
    // The name is the request's own word, so the number of series stays bounded.
    const name = this.callers.has(caller) || this.callers.size < MAX_CALLERS ? caller : "other";
    this.callers.add(name);
    const key = JSON.stringify([route, name]);
    const n = this.counts.get(key);
    if (n === undefined) this.log(`shared token used: route=${route} caller=${name}`);
    this.counts.set(key, (n ?? 0) + 1);
  }

  entries(): Array<{ route: string; caller: string; count: number }> {
    return [...this.counts].map(([k, count]) => {
      const [route, caller] = JSON.parse(k) as [string, string];
      return { route, caller, count };
    });
  }
}
