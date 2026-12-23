/** Seconds Bun keeps a silent connection open. Bun's default is 10, and a chat or ask waits on the queue and a model call (60 s deadline) before it writes a byte. 255 is Bun's maximum. */
export const IDLE_TIMEOUT_SECONDS = 255;

/**
 * A proposal run writes nothing until every model call is done, which can pass the idle timeout above.
 * That one route gets no idle limit; its own model deadlines bound it.
 */
export function noIdleLimitFor(path: string, app: (req: Request) => Response | Promise<Response>) {
  return (req: Request, server: { timeout(r: Request, seconds: number): void }) => {
    if (new URL(req.url).pathname === path) server.timeout(req, 0);
    return app(req);
  };
}
