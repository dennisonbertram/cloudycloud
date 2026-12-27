# Server drivers

A driver orders, looks up and returns whole servers at one provider: bare metal, or virtual servers with nested virtualization (/dev/kvm). `src/servers.mjs` owns everything else: records, prices shown to the user, the SSH setup and the return time. Each driver is `src/servers/NAME.mjs` and exports `createDriver(env, { fetchFn, now, sleep, signal })`.

```js
{
  name, currency, minimumMinutes, sshUser, keyNames: ['VULTR_API_KEY'],
  check(),        // one or more reads -> { account }, readable, and the same text only for the same account
  types(),        // -> [{ type, regions: [], cores, memoryGb, diskGb, price: { hourly, once, extras: [{ name, hourly }] } }]
  order({ marker, type, region, sshPublicKey, returnAt }), // -> { id }
  find(marker, region), // -> server | undefined; `region` is the one of the order, which the settings may no longer name
  get(id),        // -> server | undefined
  list(),         // -> [server], only the ones with a Cloudy Cloud marker
  release(id),    // -> undefined; `id` is opaque and may carry more than the provider's id
  leftovers({ id, marker }), // -> [{ kind, id, price }]
}
// server: { id, marker, type, region, address, state: 'pending' | 'running' | 'failed' | 'releasing', createdAt }
```

Rules, tested by `test/driver-contract.mjs`:

- `types()` lists only x86_64 servers that are in stock and billed by the hour or less. A price that is not known is `null`, never 0. `once` is a one-time charge. A charge by use without a limit, such as traffic per GB, is an extra with `hourly: null`, so only the user can agree to it. Every call reads the prices again.
- `order()` sends the paid request once and never retries it. It throws an error with `ordered: false` only when the provider certainly did not order (a 4xx answer other than 408 and 409, or a failure before the request was sent). Anything else, such as a lost connection or a 5xx answer, has no `ordered` property.
- The marker is `cc-<8 hex>-<8 hex>` and goes into the tag, label or name of everything that is ordered. Whatever else the order needs, such as an SSH key saved at the provider, carries the marker too and is removed by `release()`.
- `get()` returns `undefined` only when the provider says that the server does not exist. Every other failure throws.
- `list()` and `find()` read every region and page, and throw when any of them fails: a short list must never look complete.
- `release()` succeeds when the server is already gone. It also returns the addresses and disks ordered with it, and deletes no other server, address or disk, also not one with the same marker. What may or may not have come with the order is not deleted; it stays in `leftovers()`. It is called again until `get()` returns `undefined` and `leftovers()` is empty.
- Errors have a `code`: `no_key`, `forbidden`, `not_found`, `rate_limited`, `quota_exceeded`, `out_of_stock`, `payment_required`, `transient` or `bad_request`. The message says what happened and, when the user can act, ends with `Next step:`. It never holds a key, a token or a request body.
- The address of the API is fixed in the driver. Requests use `redirect: 'error'` and a timeout. Reads are retried on 429 and 5xx; writes are not. Shared code is in `http.mjs`.
