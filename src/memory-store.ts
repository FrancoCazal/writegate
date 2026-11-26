import type {
  AuditEvent,
  InsertOutcome,
  Proposal,
  ProposalStatus,
  Store,
} from "./types.js";

/** A store in this process's memory, for tests, the benchmark and
 *  single-process apps. Each method runs to completion without yielding, so
 *  it is atomic in Node. Proposals are copied on the way in and out: a caller
 *  cannot change a stored one by holding a reference. */
export class MemoryStore implements Store {
  private readonly proposals = new Map<string, Proposal>();
  private readonly log: AuditEvent[] = [];

  insert(
    proposal: Proposal,
    options: {
      dedupe: readonly ProposalStatus[] | false;
      live: readonly ProposalStatus[];
      maxLive: number;
    },
  ): Promise<InsertOutcome> {
    let live = 0;
    for (const existing of this.proposals.values()) {
      if (existing.runId !== proposal.runId) continue;
      if (
        options.dedupe &&
        existing.digest === proposal.digest &&
        options.dedupe.includes(existing.status)
      ) {
        return Promise.resolve({ kind: "duplicate", proposal: structuredClone(existing) });
      }
      if (options.live.includes(existing.status)) live += 1;
    }
    if (live >= options.maxLive) return Promise.resolve({ kind: "limit" });
    this.proposals.set(proposal.id, structuredClone(proposal));
    return Promise.resolve({ kind: "inserted", proposal: structuredClone(proposal) });
  }

  get(id: string): Promise<Proposal | undefined> {
    const found = this.proposals.get(id);
    return Promise.resolve(found ? structuredClone(found) : undefined);
  }

  transition(
    id: string,
    from: readonly ProposalStatus[],
    to: ProposalStatus,
    patch: Partial<Proposal> = {},
  ): Promise<Proposal | undefined> {
    const current = this.proposals.get(id);
    if (!current || !from.includes(current.status)) return Promise.resolve(undefined);
    const next: Proposal = { ...current, ...structuredClone(patch), id: current.id, status: to };
    this.proposals.set(id, next);
    return Promise.resolve(structuredClone(next));
  }

  append(event: AuditEvent): Promise<void> {
    this.log.push(structuredClone(event));
    return Promise.resolve();
  }

  events(filter: { runId?: string; proposalId?: string } = {}): Promise<AuditEvent[]> {
    const matches = this.log.filter(
      (event) =>
        (filter.runId === undefined || event.runId === filter.runId) &&
        (filter.proposalId === undefined || event.proposalId === filter.proposalId),
    );
    return Promise.resolve(structuredClone(matches));
  }
}
