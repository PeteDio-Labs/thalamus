/** Seconds Bun keeps a silent connection open. Bun's default is 10, and a chat or ask waits on the queue and a model call (60 s deadline) before it writes a byte. 255 is Bun's maximum. */
export const IDLE_TIMEOUT_SECONDS = 255;

/**
 * Lets a handler lift the idle timeout for one request, once it knows the request will run long. A proposal
 * run writes nothing until every model call is done. Lifting it before auth would let anyone hold sockets open.
 */
export function withIdleLift(app: (req: Request, liftIdle: () => void) => Response | Promise<Response>) {
  return (req: Request, server: { timeout(r: Request, seconds: number): void }) => app(req, () => server.timeout(req, 0));
}
