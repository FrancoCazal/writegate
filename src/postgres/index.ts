import type { AuditEvent, InsertOutcome, Proposal, ProposalStatus, Store } from "../types.js";

/** What the store needs from a database client. PGlite has this shape as it
 *  is; for a `pg` pool, use `fromPgPool`. */
export interface Sql {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
  /** Runs `fn` in one transaction, on one connection, and commits when it
   *  resolves. */
  transaction<T>(fn: (tx: Pick<Sql, "query">) => Promise<T>): Promise<T>;
}

/** The parts of a `pg` Pool the store uses. */
export interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  connect(): Promise<{
    query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
    release(error?: Error | boolean): void;
  }>;
}

/** Adapts a `pg` Pool. */
export function fromPgPool(pool: PgPoolLike): Sql {
  return {
    query: (text, params) => pool.query(text, params),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({ query: (text, params) => client.query(text, params) });
        await client.query("COMMIT");
        client.release();
        return result;
      } catch (error) {
        // A connection whose rollback failed is not handed out again.
        const rollback = await client.query("ROLLBACK").then(
          () => undefined,
          (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
        );
        client.release(rollback ?? false);
        throw error;
      }
    },
  };
}

export interface PostgresStoreOptions {
  /** Prepended to the two table names. Default: "writegate_". */
  tablePrefix?: string;
}

/** Arbitrary, so that the store's advisory locks do not meet the app's. */
const LOCK_NAMESPACE = 0x77677465;

type Row = { data: Record<string, unknown> };

function revive(data: Record<string, unknown>, fields: readonly string[]) {
  const copy = { ...data };
  for (const field of fields) {
    const value = copy[field];
    if (typeof value === "string") copy[field] = new Date(value);
  }
  return copy;
}

const toProposal = (row: Row) =>
  revive(row.data, ["createdAt", "expiresAt", "decidedAt"]) as unknown as Proposal;
const toEvent = (row: Row) => revive(row.data, ["at"]) as unknown as AuditEvent;

/**
 * Proposals and the audit log in Postgres. Each proposal is one row: its
 * status, run and digest in columns, the whole proposal as JSON.
 *
 * - `insert` runs in a transaction that holds an advisory lock on the run, so
 *   two inserts into one run take turns: the duplicate check and the limit
 *   count see each other's rows.
 * - `transition` is one `UPDATE … WHERE status = ANY(…)`: of two approvals
 *   racing for a proposal, one gets the row back, the other nothing.
 *
 * Inputs and outputs are stored as JSON, so a `Date` in a tool's output comes
 * back as a string.
 */
export class PostgresStore implements Store {
  private readonly proposals: string;
  private readonly events_: string;

  constructor(
    private readonly sql: Sql,
    options: PostgresStoreOptions = {},
  ) {
    const prefix = options.tablePrefix ?? "writegate_";
    if (!/^[a-z_][a-z0-9_]*$/.test(prefix)) {
      throw new Error("tablePrefix may only have lowercase letters, digits and _.");
    }
    this.proposals = `${prefix}proposals`;
    this.events_ = `${prefix}events`;
  }

  /** Creates the tables and indexes, when they are not there yet. */
  async migrate(): Promise<void> {
    await this.sql.transaction(async (tx) => {
      await tx.query(`CREATE TABLE IF NOT EXISTS ${this.proposals} (
        id text PRIMARY KEY,
        run_id text NOT NULL,
        digest text NOT NULL,
        status text NOT NULL,
        data jsonb NOT NULL
      )`);
      await tx.query(
        `CREATE INDEX IF NOT EXISTS ${this.proposals}_run ON ${this.proposals} (run_id, status)`,
      );
      await tx.query(`CREATE TABLE IF NOT EXISTS ${this.events_} (
        seq bigserial PRIMARY KEY,
        run_id text NOT NULL,
        proposal_id text,
        data jsonb NOT NULL
      )`);
      await tx.query(
        `CREATE INDEX IF NOT EXISTS ${this.events_}_run ON ${this.events_} (run_id, seq)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS ${this.events_}_proposal ON ${this.events_} (proposal_id, seq)`,
      );
    });
  }

  insert(
    proposal: Proposal,
    options: {
      dedupe: readonly ProposalStatus[] | false;
      live: readonly ProposalStatus[];
      maxLive: number;
    },
  ): Promise<InsertOutcome> {
    return this.sql.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        LOCK_NAMESPACE,
        proposal.runId,
      ]);
      if (options.dedupe) {
        const { rows } = await tx.query<Row>(
          `SELECT data FROM ${this.proposals}
           WHERE run_id = $1 AND digest = $2 AND status = ANY($3::text[])
           LIMIT 1`,
          [proposal.runId, proposal.digest, [...options.dedupe]],
        );
        const [existing] = rows;
        if (existing) return { kind: "duplicate", proposal: toProposal(existing) };
      }
      const { rows } = await tx.query<{ live: number }>(
        `SELECT count(*)::int AS live FROM ${this.proposals}
         WHERE run_id = $1 AND status = ANY($2::text[])`,
        [proposal.runId, [...options.live]],
      );
      if ((rows[0]?.live ?? 0) >= options.maxLive) return { kind: "limit" };
      const inserted = await tx.query<Row>(
        `INSERT INTO ${this.proposals} (id, run_id, digest, status, data)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         RETURNING data`,
        [proposal.id, proposal.runId, proposal.digest, proposal.status, JSON.stringify(proposal)],
      );
      return { kind: "inserted", proposal: toProposal(inserted.rows[0] as Row) };
    });
  }

  async get(id: string): Promise<Proposal | undefined> {
    const { rows } = await this.sql.query<Row>(
      `SELECT data FROM ${this.proposals} WHERE id = $1`,
      [id],
    );
    const [row] = rows;
    return row ? toProposal(row) : undefined;
  }

  async transition(
    id: string,
    from: readonly ProposalStatus[],
    to: ProposalStatus,
    patch: Partial<Proposal> = {},
  ): Promise<Proposal | undefined> {
    const { id: _ignored, ...fields } = patch;
    const { rows } = await this.sql.query<Row>(
      `UPDATE ${this.proposals}
       SET status = $3, data = data || $4::jsonb
       WHERE id = $1 AND status = ANY($2::text[])
       RETURNING data`,
      [id, [...from], to, JSON.stringify({ ...fields, status: to })],
    );
    const [row] = rows;
    return row ? toProposal(row) : undefined;
  }

  async append(event: AuditEvent): Promise<void> {
    await this.sql.query(
      `INSERT INTO ${this.events_} (run_id, proposal_id, data) VALUES ($1, $2, $3::jsonb)`,
      [event.runId, event.proposalId ?? null, JSON.stringify(event)],
    );
  }

  async events(filter: { runId?: string; proposalId?: string } = {}): Promise<AuditEvent[]> {
    const { rows } = await this.sql.query<Row>(
      `SELECT data FROM ${this.events_}
       WHERE ($1::text IS NULL OR run_id = $1) AND ($2::text IS NULL OR proposal_id = $2)
       ORDER BY seq`,
      [filter.runId ?? null, filter.proposalId ?? null],
    );
    return rows.map(toEvent);
  }
}
