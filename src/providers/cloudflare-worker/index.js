// Cloudflare's side of the Worker: thin classes over core.js, which holds all logic.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { handle, outbound, RegistryLogic, SandboxLogic } from './core.js';

export class Sandbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.logic = new SandboxLogic(ctx, { registry: env.REGISTRY.getByName('registry') });
  }
  create(spec) { return this.logic.create(spec); }
  get() { return this.logic.get(); }
  remove() { return this.logic.remove(); }
  startCommand(o) { return this.logic.startCommand(o); }
  readCommand(o) { return this.logic.readCommand(o); }
  killCommand(o) { return this.logic.killCommand(o); }
  writeFile(path, body) { return this.logic.writeFile(path, body); }
  readFile(path) { return this.logic.readFile(path); }
  alarm() { return this.logic.alarm(); }
}

export class Registry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.logic = new RegistryLogic(ctx);
  }
  put(record) { return this.logic.put(record); }
  remove(id) { return this.logic.remove(id); }
  list() { return this.logic.list(); }
}

export class Outbound extends WorkerEntrypoint {
  fetch(request) { return outbound(request, this.ctx.props, (...args) => fetch(...args)); }
}

export default {
  fetch: (request, env) => handle(request, env),
};
