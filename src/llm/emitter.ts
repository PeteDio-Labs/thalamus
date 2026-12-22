/**
 * The call-record emitter (PET-1201). Each audited call becomes one small JSON message on a Kafka topic,
 * which the log warehouse reads. The message holds numbers and names, never prompt or response text, and
 * never the error text.
 *
 * It must never slow or fail a model call. `emit` only pushes onto a bounded buffer and returns. A timer
 * sends the buffer in batches. When the buffer is full the oldest record is dropped, and a failed send drops
 * its batch. Both add to a counter that the health route shows and a log line prints.
 */
import type { CallRecord } from './types';

/** What the emitter needs from a Kafka producer. Tests pass a fake. */
export interface Sink {
  send(topic: string, messages: Array<{ key: string; value: string }>): Promise<void>;
}

export interface EmitterOptions {
  sink: Sink;
  topic?: string;
  /** Records held while the broker is slow. Past this the oldest drops. */
  maxBuffer?: number;
  /** Records per send. */
  batchSize?: number;
  flushMs?: number;
  /** Receives the one-line drop reports. Defaults to the console. */
  log?: (s: string) => void;
}

export interface EmitterStats {
  enabled: boolean;
  topic: string | null;
  buffered: number;
  sent: number;
  /** Dropped because the buffer was full. */
  droppedFull: number;
  /** Dropped because a send failed. */
  droppedFailed: number;
  /** A fixed code (`send_failed`, `emit_failed`), never the broker's error text, which can hold a host and port. */
  lastError: string | null;
}

/** The message shape the warehouse table reads. */
export function toMessage(r: CallRecord): { key: string; value: string } {
  const value = {
    id: r.id,
    ts: r.at,
    model: r.model,
    gpu_lane: r.lane ?? r.provider,
    tokens_in: r.tokensIn,
    tokens_out: r.tokensOut,
    latency_ms: r.latencyMs,
    status: r.result,
    caller: r.caller,
    cost: r.costUsd,
  };
  return { key: r.id, value: JSON.stringify(value) };
}

export class Emitter {
  private buf: Array<{ key: string; value: string }> = [];
  private sent = 0;
  private droppedFull = 0;
  private droppedFailed = 0;
  private lastError: string | null = null;
  private reported = 0;
  private busy = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly topic: string;
  private readonly maxBuffer: number;
  private readonly batchSize: number;
  private readonly log: (s: string) => void;

  constructor(private opts: EmitterOptions) {
    this.topic = opts.topic ?? 'llm.calls';
    this.maxBuffer = opts.maxBuffer ?? 1000;
    this.batchSize = opts.batchSize ?? 100;
    this.log = opts.log ?? ((s) => console.warn(s));
  }

  /** Never throws and never waits. */
  emit(r: CallRecord): void {
    try {
      this.buf.push(toMessage(r));
      if (this.buf.length > this.maxBuffer) {
        const over = this.buf.length - this.maxBuffer;
        this.buf.splice(0, over);
        this.droppedFull += over;
      }
    } catch {
      this.droppedFailed++;
      this.lastError = 'emit_failed';
    }
  }

  /** Sends what is buffered, one batch at a time. A failed batch is dropped and counted. */
  async flush(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.buf.length) {
        const batch = this.buf.splice(0, this.batchSize);
        try {
          await this.opts.sink.send(this.topic, batch);
          this.sent += batch.length;
        } catch {
          this.droppedFailed += batch.length;
          this.lastError = 'send_failed';
          break;
        }
      }
    } finally {
      this.busy = false;
      this.report();
    }
  }

  private report(): void {
    const dropped = this.droppedFull + this.droppedFailed;
    if (dropped === this.reported) return;
    this.reported = dropped;
    this.log(`kafka emitter: dropped ${dropped} records (${this.droppedFull} buffer full, ${this.droppedFailed} send failed), sent ${this.sent}, last error: ${this.lastError ?? 'none'}`);
  }

  start(): () => void {
    this.timer = setInterval(() => void this.flush(), this.opts.flushMs ?? 1000);
    this.timer.unref?.();
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    };
  }

  stats(): EmitterStats {
    return {
      enabled: true,
      topic: this.topic,
      buffered: this.buf.length,
      sent: this.sent,
      droppedFull: this.droppedFull,
      droppedFailed: this.droppedFailed,
      lastError: this.lastError,
    };
  }
}

export const DISABLED: EmitterStats = { enabled: false, topic: null, buffered: 0, sent: 0, droppedFull: 0, droppedFailed: 0, lastError: null };

/**
 * The SASL login for a broker that asks for one. Both values set turns it on and both unset leaves it off.
 * One without the other turns the feed off, because a half-set login would drop every record in silence.
 */
export function saslFromEnv(env: NodeJS.ProcessEnv): { mechanism: 'scram-sha-512'; username: string; password: string } | null | 'incomplete' {
  const username = (env.KAFKA_SASL_USERNAME ?? '').trim();
  const password = (env.KAFKA_SASL_PASSWORD ?? '').trim();
  if (!username && !password) return null;
  if (!username || !password) return 'incomplete';
  return { mechanism: 'scram-sha-512', username, password };
}

/**
 * Builds the emitter from the environment. With KAFKA_BROKERS unset it returns null and nothing is emitted:
 * the feed is off, not half on. kafkajs loads only here, so a service with the feed off never reads it.
 */
export async function emitterFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<Emitter | null> {
  const brokers = (env.KAFKA_BROKERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!brokers.length) return null;
  const sasl = saslFromEnv(env);
  if (sasl === 'incomplete') {
    console.error('kafka emitter: KAFKA_SASL_USERNAME and KAFKA_SASL_PASSWORD go together; the feed is off');
    return null;
  }
  const { Kafka, logLevel } = await import('kafkajs');
  const producer = new Kafka({ clientId: 'thalamus', brokers, ...(sasl ? { sasl } : {}), logLevel: logLevel.NOTHING, retry: { retries: 1 }, connectionTimeout: 3000, requestTimeout: 5000 }).producer({ allowAutoTopicCreation: false });
  let connected = false;
  const sink: Sink = {
    async send(topic, messages) {
      if (!connected) {
        await producer.connect();
        connected = true;
      }
      try {
        await producer.send({ topic, messages });
      } catch (e) {
        connected = false;
        void producer.disconnect().catch(() => {});
        throw e;
      }
    },
  };
  return new Emitter({ sink, topic: env.KAFKA_TOPIC || 'llm.calls' });
}
