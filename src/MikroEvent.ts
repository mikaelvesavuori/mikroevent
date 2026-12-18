import { EventEmitter } from 'node:events';

import type {
  EmitError,
  EmitResult,
  MikroEventOptions,
  Target,
  TargetUpdate
} from './interfaces/index.js';

/**
 * @description Narrow an unknown thrown value to a proper Error.
 */
const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

/**
 * @description Internal, resolved form of MikroEventOptions
 * where everything we rely on is guaranteed to be present.
 */
type ResolvedMikroEventOptions = {
  errorHandler: (error: Error | string, eventName?: string, data?: any) => void;
  isSilent: boolean;
  fetchTimeout: number;
};

const DEFAULT_MAX_LISTENERS = 10;
const DEFAULT_FETCH_TIMEOUT = 10000;
/** Maximum accepted size (in bytes) for a raw HTTP request body. */
const DEFAULT_MAX_BODY_SIZE = 1024 * 1024; // 1 MB

/**
 * @description MikroEvent is an ultra-lightweight, Node-native
 * way to handle events, both in-process (as EventEmitter events)
 * or across systems via HTTP(S) using Fetch.
 *
 * @example
 * const events = new MikroEvent();
 * const events = new MikroEvent({ isSilent: true }); // For muting non-critical messages
 *
 * events.addTarget({ name: 'internal', events: ['user.created'] });
 * events.addTarget({ name: 'external', url: 'https://api.mydomain.com', events: ['user.created'] });
 *
 * const handler = () => { console.log('This runs in response to the user.created event') };
 * events.on('user.created', handler);
 *
 * await events.emit('user.created', { id: '123', name: 'Test User' });
 */
export class MikroEvent {
  private emitter: EventEmitter;
  private targets: Record<string, Target> = {};
  private options: ResolvedMikroEventOptions;
  /**
   * @description Tracks the wrapped listener per original handler and event
   * name, so that `off()` can remove the exact listener that was added.
   * Handlers are wrapped to route rejected promises from async listeners
   * into the configured error handler instead of crashing the process.
   */
  private wrappedHandlers = new Map<
    (data: any) => void | Promise<void>,
    Map<string, (data: any) => void>
  >();

  constructor(options?: MikroEventOptions) {
    this.emitter = new EventEmitter();

    const maxListeners = options?.maxListeners;

    if (maxListeners === undefined)
      this.emitter.setMaxListeners(DEFAULT_MAX_LISTENERS);
    else if (!Number.isInteger(maxListeners) || maxListeners < 0)
      throw new RangeError(
        'maxListeners must be a non-negative integer (0 means unlimited).'
      );
    // Handle literal zero (unlimited listeners)
    else this.emitter.setMaxListeners(maxListeners);

    this.options = {
      errorHandler: options?.errorHandler || ((error) => console.error(error)),
      isSilent: options?.isSilent || false,
      fetchTimeout: options?.fetchTimeout ?? DEFAULT_FETCH_TIMEOUT
    };
  }

  /**
   * @description Log a non-critical (informational) message,
   * unless `isSilent` has been enabled.
   */
  private log(message: string): void {
    if (!this.options.isSilent) console.error(message);
  }

  /**
   * @description Wrap a user-provided handler so that:
   * - synchronous errors are re-thrown (callers that already wrap
   *   `emitter.emit()` in try/catch keep handling them as before)
   * - asynchronous (rejected promise) errors are routed to the
   *   configured error handler instead of crashing the process
   */
  private wrapHandler(
    handler: (data: any) => void | Promise<void>,
    eventName: string
  ): (data: any) => void {
    return (data: any) => {
      const result = handler(data);

      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((error: unknown) => {
          this.options.errorHandler(toError(error), eventName, data);
        });
      }
    };
  }

  private rememberWrappedHandler(
    handler: (data: any) => void | Promise<void>,
    eventName: string,
    wrapped: (data: any) => void
  ): void {
    let perEvent = this.wrappedHandlers.get(handler);
    if (!perEvent) {
      perEvent = new Map();
      this.wrappedHandlers.set(handler, perEvent);
    }
    perEvent.set(eventName, wrapped);
  }

  private getWrappedHandler(
    handler: (data: any) => void | Promise<void>,
    eventName: string
  ): ((data: any) => void) | undefined {
    const wrapped = this.wrappedHandlers.get(handler)?.get(eventName);

    if (wrapped) {
      const perEvent = this.wrappedHandlers.get(handler);
      perEvent?.delete(eventName);
      if (perEvent && perEvent.size === 0) this.wrappedHandlers.delete(handler);
    }

    return wrapped;
  }

  /**
   * @description Add one or more Targets for events.
   * @example
   * // Add single Target that is triggered on all events
   * events.addTarget({ name: 'my-internal-api', events: ['*'] });
   * // Add single Target using HTTPS fetch
   * events.addTarget({ name: 'my-external-api', url: 'https://api.mydomain.com', events: ['*'] });
   * // Add multiple Targets, responding to multiple events (single Target shown)
   * events.addTarget([{ name: 'my-internal-api', events: ['user.added', 'user.updated'] }]);
   * @returns Boolean that expresses if all Targets were successfully added.
   */
  public addTarget(target: Target | Target[]): boolean {
    const targets = Array.isArray(target) ? target : [target];

    const results = targets.map((target) => {
      if (
        !target ||
        typeof target.name !== 'string' ||
        target.name.trim() === ''
      ) {
        this.log('Target must have a non-empty name.');
        return false;
      }

      if (this.targets[target.name]) {
        this.log(`Target with name '${target.name}' already exists.`);
        return false;
      }

      this.targets[target.name] = {
        name: target.name,
        url: target.url,
        headers: target.headers || {},
        events: target.events || []
      };

      return true;
    });

    return results.every((result) => result === true);
  }

  /**
   * @description Update an existing Target.
   * @example
   * events.updateTarget('system_a', { url: 'http://localhost:8000', events: ['user.updated'] });
   * @returns Boolean that expresses if the Target was successfully updated.
   */
  public updateTarget(name: string, update: TargetUpdate): boolean {
    if (!this.targets[name]) {
      this.log(`Target with name '${name}' does not exist.`);
      return false;
    }

    const target = this.targets[name];

    if (update.url !== undefined) target.url = update.url;

    if (update.headers)
      target.headers = { ...target.headers, ...update.headers };

    if (update.events) target.events = update.events;

    return true;
  }

  /**
   * @description Remove a Target.
   * @example
   * events.removeTarget('system_a');
   * @returns Boolean that expresses if the Target was successfully removed.
   */
  public removeTarget(name: string): boolean {
    if (!this.targets[name]) {
      this.log(`Target with name '${name}' does not exist.`);
      return false;
    }

    delete this.targets[name];
    return true;
  }

  /**
   * @description Add one or more events to an existing Target.
   * @example
   * events.addEventToTarget('system_a', ['user.updated', 'user.deleted']);
   * @returns Boolean that expresses if all events were successfully added.
   */
  public addEventToTarget(name: string, events: string | string[]): boolean {
    if (!this.targets[name]) {
      this.log(`Target with name '${name}' does not exist.`);
      return false;
    }

    const eventsArray = Array.isArray(events) ? events : [events];
    const target = this.targets[name];

    eventsArray.forEach((event) => {
      if (!target.events.includes(event)) target.events.push(event);
    });

    return true;
  }

  /**
   * @description Register an event handler for internal events.
   * Handlers may be synchronous or async. Async rejections are
   * routed to the configured error handler.
   */
  public on<T = any>(
    eventName: string,
    handler: (data: T) => void | Promise<void>
  ): this {
    const wrapped = this.wrapHandler(handler, eventName);
    this.rememberWrappedHandler(handler, eventName, wrapped);
    this.emitter.on(eventName, wrapped);
    return this;
  }

  /**
   * @description Remove an event handler.
   */
  public off<T = any>(
    eventName: string,
    handler: (data: T) => void | Promise<void>
  ): this {
    const wrapped = this.getWrappedHandler(handler, eventName);
    this.emitter.off(eventName, wrapped ?? handler);
    return this;
  }

  /**
   * @description Register a one-time event handler.
   */
  public once<T = any>(
    eventName: string,
    handler: (data: T) => void | Promise<void>
  ): this {
    const wrapped = this.wrapHandler(handler, eventName);
    this.rememberWrappedHandler(handler, eventName, wrapped);
    this.emitter.once(eventName, wrapped);
    return this;
  }

  /**
   * @description Emit an event locally and to its bound Targets.
   * @example
   * await events.emit('user.added', { id: 'abc123', name: 'Sam Person' });
   * @return Returns a result object with success status and any errors.
   */
  public async emit<T = any>(eventName: string, data: T): Promise<EmitResult> {
    const result: EmitResult = {
      success: true,
      errors: []
    };

    const makeError = (
      targetName: string,
      eventName: string,
      error: Error
    ): EmitError => ({
      target: targetName,
      event: eventName,
      error
    });

    const targets = Object.values(this.targets).filter(
      (target) =>
        target.events.includes(eventName) || target.events.includes('*')
    );

    // Emit internal (in-process) events exactly once;
    // multiple internal targets only reflect intent to receive the event.
    const internalTargets = targets.filter((target) => !target.url);

    if (internalTargets.length > 0) {
      try {
        this.emitter.emit(eventName, data);
      } catch (error) {
        const actualError = toError(error);

        for (const target of internalTargets) {
          result.errors.push(makeError(target.name, eventName, actualError));
        }

        this.options.errorHandler(actualError, eventName, data);

        result.success = false;
      }
    }

    // Proceed with external Targets
    const externalTargets = targets.filter(
      (target): target is Target & { url: string } =>
        typeof target.url === 'string' && target.url.length > 0
    );

    if (externalTargets.length > 0) {
      const promises = externalTargets.map(async (target) => {
        try {
          const response = await fetch(target.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...target.headers
            },
            body: JSON.stringify({
              eventName,
              data
            }),
            signal: AbortSignal.timeout(this.options.fetchTimeout)
          });

          // Drain the response body so the connection can be reused
          try {
            await response.body?.cancel();
          } catch {
            // Ignore failures while draining the body
          }

          if (!response.ok) {
            const errorMessage = `HTTP error! Status: ${response.status}: ${response.statusText}`;
            const httpError = new Error(errorMessage);

            result.errors.push(makeError(target.name, eventName, httpError));

            this.options.errorHandler(httpError, eventName, data);

            result.success = false;
          }
        } catch (error) {
          const actualError = toError(error);

          result.errors.push(makeError(target.name, eventName, actualError));

          this.options.errorHandler(actualError, eventName, data);

          result.success = false;
        }
      });

      await Promise.allSettled(promises);
    }

    return result;
  }

  /**
   * @description Handle an incoming event arriving over HTTP.
   * Used for server integrations, when you want to manually handle
   * the incoming event payload.
   *
   * The processing will be async using `process.nextTick()`
   * and running in a non-blocking fashion.
   *
   * Throws if the payload cannot be parsed or is missing a valid
   * `eventName` string.
   * @example
   * await mikroEvent.handleIncomingEvent({
   *   eventName: 'user.created',
   *   data: { id: '123', name: 'Test User' }
   * });
   */
  public async handleIncomingEvent(body: string | object): Promise<void> {
    try {
      const parsed =
        typeof body === 'string'
          ? JSON.parse(body)
          : (body as { eventName?: unknown; data?: unknown });

      const { eventName, data } = parsed as {
        eventName?: unknown;
        data?: any;
      };

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof eventName !== 'string' ||
        eventName.trim() === ''
      ) {
        throw new Error(
          'Invalid event payload: expected an object with a non-empty string "eventName".'
        );
      }

      process.nextTick(() => {
        try {
          this.emitter.emit(eventName, data);
        } catch (error) {
          this.options.errorHandler(toError(error), eventName, data);
        }
      });
    } catch (error) {
      this.options.errorHandler(toError(error), 'parse_event');
      throw error;
    }
  }

  /**
   * @description Create middleware for Express-style servers, i.e.
   * using `req` and `res` objects. This is an approach that replaces
   * using `handleIncomingEvent()` manually.
   *
   * Accepts an optional `maxBodySize` (in bytes) to bound how much
   * of a raw, streaming request body will be buffered. Defaults to 1 MB.
   * @example
   * const middleware = mikroEvent.createMiddleware();
   * await middleware(req, res, next);
   */
  public createMiddleware(options?: { maxBodySize?: number }) {
    const maxBodySize =
      options?.maxBodySize && options.maxBodySize > 0
        ? options.maxBodySize
        : DEFAULT_MAX_BODY_SIZE;

    return async (req: any, res: any, next?: (error?: unknown) => void) => {
      if (req.method !== 'POST') {
        if (next) {
          next();
          return;
        }

        res.statusCode = 405;
        if (typeof res.setHeader === 'function') res.setHeader('Allow', 'POST');
        res.end();
        return;
      }

      const sendInvalidEvent = (error: unknown) => {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Invalid event format' }));
        if (next) next(error);
      };

      if (req.body) {
        try {
          await this.handleIncomingEvent(req.body);
          res.statusCode = 202;
          res.end();
        } catch (error) {
          sendInvalidEvent(error);
        }
      } else {
        let body = '';
        let received = 0;
        let bodyTooLarge = false;

        req.on('data', (chunk: Buffer | string) => {
          received +=
            typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;

          if (received > maxBodySize) {
            if (bodyTooLarge) return;
            bodyTooLarge = true;
            res.statusCode = 413;
            res.end(JSON.stringify({ error: 'Payload too large' }));
            if (typeof req.destroy === 'function') req.destroy();
            return;
          }

          body += chunk.toString();
        });

        req.on('error', (error: unknown) => {
          if (bodyTooLarge) return;
          sendInvalidEvent(error);
        });

        req.on('end', async () => {
          if (bodyTooLarge) return;

          try {
            await this.handleIncomingEvent(body);
            res.statusCode = 202;
            res.end();
          } catch (error) {
            sendInvalidEvent(error);
          }
        });
      }
    };
  }
}
