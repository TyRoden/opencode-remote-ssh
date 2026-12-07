import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostStubStore } from "./hostStubs.js";
import type { HostStubRecord } from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function record(overrides: Partial<HostStubRecord> = {}): HostStubRecord {
  return {
    hostKey: "host1",
    stubHash: "abc123",
    glibc: "2.19",
    arch: "x86_64",
    verifiedAt: 1000,
    ...overrides,
  };
}

function testStoreRoundTrip() {
  const dir = mkdtempSync(join(tmpdir(), "hoststubs-"));
  const file = join(dir, "hosts.json");
  try {
    const store = new HostStubStore(file);
    store.set(record());
    store.set(record({ hostKey: "host2", stubHash: "def456", glibc: "2.35", arch: "aarch64" }));

    const reloaded = new HostStubStore(file);
    const got = reloaded.get("host1");
    assert(got !== undefined, "expected host1 record to reload");
    assertEqual(got.stubHash, "abc123", "expected stubHash to persist");
    assertEqual(got.glibc, "2.19", "expected glibc to persist");
    const got2 = reloaded.get("host2");
    assert(got2 !== undefined, "expected host2 record to reload");
    assertEqual(got2.arch, "aarch64", "expected arch to persist");
    assertEqual(reloaded.get("missing"), undefined, "expected an unknown host to return undefined");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testStoreIgnoresMalformedFile() {
  const dir = mkdtempSync(join(tmpdir(), "hoststubs-"));
  const file = join(dir, "hosts.json");
  try {
    writeFileSync(file, "{ this is not valid json", "utf8");
    // A corrupt sidecar must not throw at startup and must not surface phantom records.
    const store = new HostStubStore(file);
    assertEqual(store.list().length, 0, "expected a malformed file to yield no records, not throw");
    // The store must remain usable afterwards.
    store.set(record());
    const reloaded = store.get("host1");
    assert(reloaded !== undefined, "expected the store to remain usable after a malformed load");
    assertEqual(reloaded.stubHash, "abc123", "expected the stubHash to persist");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testStoreSkipsInvalidRecords() {
  const dir = mkdtempSync(join(tmpdir(), "hoststubs-"));
  const file = join(dir, "hosts.json");
  try {
    writeFileSync(
      file,
      JSON.stringify({
        good: record(),
        badNoHash: { hostKey: "x" },
        badNotObject: "string",
      }),
      "utf8",
    );
    const store = new HostStubStore(file);
    // Records are keyed by their own hostKey field, not the JSON object key: the valid record
    // (hostKey "host1") must load, the record without a stubHash must be skipped.
    assert(store.get("host1") !== undefined, "expected the valid record to load");
    assertEqual(store.get("x"), undefined, "expected a record without stubHash to be skipped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testStoreDelete() {
  const dir = mkdtempSync(join(tmpdir(), "hoststubs-"));
  const file = join(dir, "hosts.json");
  try {
    const store = new HostStubStore(file);
    store.set(record());
    store.delete("host1");
    assertEqual(store.get("host1"), undefined, "expected a deleted record to be gone");
    const reloaded = new HostStubStore(file);
    assertEqual(reloaded.get("host1"), undefined, "expected the deletion to persist");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run() {
  testStoreRoundTrip();
  testStoreIgnoresMalformedFile();
  testStoreSkipsInvalidRecords();
  testStoreDelete();
  console.log("hostStubs.test.ts: ok");
}

run();