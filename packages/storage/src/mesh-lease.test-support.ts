import assert from "node:assert/strict";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";
import { MeshRepository } from "./mesh-repo.js";

export function verifyMeshLeaseWriters(db: DatabaseClient, other: DatabaseClient): void {
  const winner = new MeshRepository(other);
  const key = "mesh-lease-race";
  const start = "2099-01-01T00:00:00.000Z";
  const end = "2099-01-01T00:00:30.000Z";
  // Interleave independent connections at the write boundary. A SELECT-before-INSERT
  // implementation has already observed a missing lease when the winner commits.
  const contender = new MeshRepository({
    dialect: db.dialect,
    exec: db.exec.bind(db),
    close: db.close.bind(db),
    transaction: db.transaction.bind(db),
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!/INSERT INTO mesh_leases/i.test(sql)) return statement;
      return {
        all: statement.all.bind(statement),
        run(...args: unknown[]) {
          winner.acquireLease(key, "node-a", 30, start);
          return statement.run(...args);
        },
        get<T>(...args: unknown[]) {
          winner.acquireLease(key, "node-a", 30, start);
          return statement.get<T>(...args);
        },
      };
    },
  });
  assert.throws(
    () => contender.acquireLease(key, "node-b", 30, start),
    (error) => error instanceof ConflictError && error.code === "STATE_CONFLICT",
  );
  const repo = new MeshRepository(db);
  assert.equal(repo.getLease(key).holderNodeId, "node-a");
  const first = repo.acquireLease(key, "node-a", 30, start);
  assert.equal(first.fencingToken, 1);
  const second = winner.acquireLease(key, "node-a", 30, end);
  assert.equal(second.fencingToken, 2);
  assert.throws(() => repo.renewLease(key, "node-a", 1, 30, end), ConflictError);
  assert.equal(repo.releaseLease(key, "node-a", 1), false);
  assert.equal(winner.releaseLease(key, "node-a", 2), true);
  assert.equal(repo.releaseLease(key, "node-a", 2), false);
  assert.throws(() => repo.getLease(key), NotFoundError);
  assert.equal(
    repo.listLeases().some((lease) => lease.leaseKey === key),
    false,
  );
  const third = repo.acquireLease(key, "node-a", 30, end);
  assert.equal(third.fencingToken, 3);
  assert.throws(() => winner.renewLease(key, "node-a", 2, 30, end), ConflictError);
  assert.equal(winner.releaseLease(key, "node-a", 2), false);
  assert.deepEqual(winner.getLease(key), third);
  assert.equal(repo.releaseLease(key, "node-a", 3), true);
}
