import { contentIdentity, contentKeyOf, sourceKeyOf } from '../catalog/share.js';

export class Departures {
  #active = new Map();
  #content = new Map();
  #members = new Map();
  #meter;
  #shelf;
  #conditions;
  #transport;
  #emit;
  #shares;

  constructor({ meter, shelf, conditions, transport, emit, shares = null }) {
    this.#meter = meter;
    this.#shelf = shelf;
    this.#conditions = conditions;
    this.#transport = transport;
    this.#emit = emit;
    this.#shares = shares;
  }

  #identity(selection) {
    return contentIdentity(selection);
  }

  #contentKey(selection) {
    return this.#shares?.contentKeyOf?.(selection) ?? contentKeyOf(selection);
  }

  #sourceSelection(selection) {
    if (this.#shares) {
      return this.#shares.sourceOf(selection);
    }
    // Without a share registry the first requester owns the physical trip;
    // inline content declarations still coalesce by content identity.
    return selection;
  }

  inspect(selection) {
    const conditions = this.#conditions.snapshot();
    const identity = this.#identity(selection);
    const contentKey = this.#contentKey(selection);
    const base = { profile: conditions.profile, key: selection.key, contentKey };
    if (!conditions.allowsWarm) {
      return { ...base, allowed: false, reason: conditions.reason };
    }
    if (this.#shelf.has(selection)) {
      return { ...base, allowed: false, reason: 'retained' };
    }
    if (this.#shelf.has({ key: contentKey, revision: identity.revision })) {
      return { ...base, allowed: false, reason: 'retained' };
    }
    if (this.#content.has(identity.id) || this.#active.has(selection.key)) {
      return { ...base, allowed: false, reason: 'in-flight' };
    }
    return { ...base, ...this.#meter.quote(selection.bytes) };
  }

  async attempt(selection, trigger = { kind: 'manual' }) {
    const conditions = this.#conditions.snapshot();
    const identity = this.#identity(selection);
    const contentKey = this.#contentKey(selection);
    const base = { profile: conditions.profile, key: selection.key, contentKey };
    if (!conditions.allowsWarm) {
      const decision = { ...base, allowed: false, reason: conditions.reason };
      this.#emit('warm-skipped', { ...decision, trigger });
      return decision;
    }
    if (
      this.#shelf.has(selection)
      || this.#shelf.has({ key: contentKey, revision: identity.revision })
    ) {
      const decision = { ...base, allowed: false, reason: 'retained' };
      this.#emit('warm-skipped', { ...decision, trigger });
      return decision;
    }

    // Two co-branded stations qualifying for the same shared body at the same
    // time join one in-flight trip instead of starting a second request and
    // reserving a second allowance.
    const joining = this.#content.get(identity.id);
    if (joining) {
      joining.members.add(selection.key);
      this.#members.set(selection.key, joining);
      this.#emit('warm-joined', {
        key: selection.key,
        contentKey,
        receipt: joining.flight.id,
        members: [...joining.members],
        trigger,
      });
      try {
        const result = await joining.done;
        return {
          allowed: true,
          ready: true,
          receipt: result.id,
          shared: true,
          joined: true,
          key: selection.key,
          contentKey,
        };
      } catch (error) {
        return {
          allowed: true,
          ready: false,
          reason: error.message,
          shared: true,
          joined: true,
          key: selection.key,
          contentKey,
        };
      }
    }

    // The canonical source owns the physical trip only while it actually
    // points at the same revision. A co-branded station that has since
    // published its own independent revision must fetch that issue under its
    // own key and must never be served the canonical station's old body.
    const canonical = this.#sourceSelection(selection);
    const source = canonical !== selection && canonical.revision !== selection.revision
      ? selection
      : canonical;
    const reservation = this.#meter.reserve(source.key ?? sourceKeyOf(selection), source.bytes);
    if (!reservation.allowed) {
      const decision = { ...base, ...reservation };
      this.#emit('warm-skipped', { ...decision, trigger });
      return reservation;
    }
    let flight;
    const row = {
      contentKey,
      revision: identity.revision,
      key: source.key,
      flight: null,
      done: null,
      ticket: reservation.ticket,
      profile: conditions.profile,
      estimate: source.bytes,
      members: new Set([selection.key]),
    };
    try {
      flight = this.#transport.start(source, 'warm', conditions.profile, bytes => {
        this.#meter.progress(reservation.ticket, bytes);
        this.#emit('warm-progress', {
          key: source.key,
          bytes,
          ticket: reservation.ticket,
        });
      });
      row.flight = flight;
      row.done = flight.done;
      this.#active.set(source.key, row);
      this.#content.set(identity.id, row);
      this.#members.set(selection.key, row);
      this.#members.set(source.key, row);
      this.#emit('warm-start', {
        key: source.key,
        contentKey,
        receipt: flight.id,
        profile: conditions.profile,
        trigger,
        members: [...row.members],
      });
      const { brief, id } = await flight.done;
      this.#shelf.put(source, brief, id);
      this.#emit('warm-ready', {
        key: source.key,
        contentKey,
        receipt: id,
        bytes: brief.bytes,
        members: [...row.members],
      });
      return {
        allowed: true,
        ready: true,
        receipt: id,
        key: selection.key,
        contentKey,
        shared: source.key !== selection.key,
      };
    } catch (error) {
      this.#emit('warm-lost', {
        key: source.key,
        contentKey,
        receipt: flight?.id,
        reason: error.message,
      });
      return {
        allowed: true,
        ready: false,
        reason: error.message,
        key: selection.key,
        contentKey,
      };
    } finally {
      this.#active.delete(source.key);
      this.#content.delete(identity.id);
      for (const memberKey of row.members) {
        this.#members.delete(memberKey);
      }
      this.#members.delete(source.key);
      const settlement = this.#meter.finish(reservation.ticket);
      this.#emit('warm-settled', settlement);
    }
  }

  stop(key) {
    const row = this.#active.get(key) ?? this.#members.get(key);
    if (!row || !row.flight) {
      return false;
    }
    row.flight.cancel();
    this.#emit('warm-stop', { key: row.key, contentKey: row.contentKey, receipt: row.flight.id });
    return true;
  }

  snapshot() {
    return Array.from(this.#content.values(), row => ({
      key: row.key,
      contentKey: row.contentKey,
      revision: row.revision,
      ticket: row.ticket,
      profile: row.profile,
      receipt: row.flight?.id ?? null,
      estimate: row.estimate,
      members: [...row.members],
    }));
  }
}
