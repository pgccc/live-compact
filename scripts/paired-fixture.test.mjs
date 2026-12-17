import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import corpus from "./paired-corpus.json" with { type: "json" };
import { fixture, probeTypes, projects, reviewTurns, scenario, score, verifyReads } from "./paired-fixture.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Round 1 snapshots from the original ab7 experiment, including prompts, answers and anchors.
const probeDigests = {
  gin: "cb489797d3f918e6bc71176de5e516b2a1d5c8358d1a848678b4e6fb783da993",
  click: "d885d24b0c36cbc1eb90e0d8e0814ae1b1a1facf843e675b74b5952671673c44",
  zod: "e345e2f10fda0bb6cff8f4b3cc3f9ce6908c7d05fbe27eeb547a11d4785b4160",
  lodash: "87a0e862657714d205adb9a39817b640afa781d0f51e9fd5490f05f5ee20fbf3",
};

test("every project preserves the original questions, order and scoring keys", () => {
  assert.deepEqual(projects, Object.keys(probeDigests));
  assert.equal(new Set(probeTypes).size, 13);
  assert.equal(reviewTurns + probeTypes.length, 19);
  for (const project of projects) {
    const { probes, ticket } = scenario(project, 1);
    assert.deepEqual(probes.map(probe => probe.type), probeTypes);
    assert.equal(digest(probes), probeDigests[project]);
    assert.notEqual(scenario(project, 2).ticket, ticket);
    for (const probe of probes) {
      const correct = probe.json ? JSON.stringify(probe.expected) : probe.expected;
      assert.equal(score(correct, probe), true);
      assert.equal(score("UNKNOWN", probe), probe.type.startsWith("absent"));
      assert.equal(score(correct + ".", probe), false);
    }
  }
});

test("strict JSON scoring ignores key order but rejects extras, reordered lists and markdown", () => {
  const { probes } = scenario("zod", 1);
  const fn = probes.find(q => q.type === "function");
  const followup = probes.find(q => q.type === "followup");
  assert.equal(score('{"values": [0,1,"tag"],"name":"getEnumValues"}', fn), true);
  assert.equal(score('{"values":[0,1,"tag"],"name":"getEnumValues","extra":0}', fn), false);
  assert.equal(score('[0,2,"x"]', followup), false);
  assert.equal(score('["2",0,"x"]', followup), false);
  assert.equal(score('```json\n[2,0,"x"]\n```', followup), false);
});

test("rejects invalid projects, rounds, missing reads and changed commands or bodies", () => {
  assert.throws(() => fixture("../gin", 1), /Unknown paired project/);
  assert.throws(() => fixture("gin", 0), /positive round/);
  assert.throws(() => verifyReads("gin", []), /expected 21/);
  const reads = corpus.gin.reads.map(({ cmd }) => [cmd, "wrong data"]);
  assert.throws(() => verifyReads("gin", reads), /SHA-256 mismatch at read 1/);
  reads[0][0] = "other";
  assert.throws(() => verifyReads("gin", reads), /unexpected command/);
});

const dir = process.env.LIVE_COMPACT_PAIRED_CORPUS;
test("the prepared reads and generated logs replay the complete archived fixtures", {
  skip: dir ? false : "Set LIVE_COMPACT_PAIRED_CORPUS to the directory containing *.reads.json",
}, () => {
  const fixtures = {
    gin: "5e0eb8ee450286fdf1c2709140b0b8ad9bc262ef438f2e6154ac4ca6153ad6c8",
    click: "27d0fd7a077f79b6633a254c7e4ff545ee8096d9794aadeb20e607b353204d62",
    zod: "b4cc726e537be65a14895c1c66dd8cae4b6c8ad141e812356ba3bfab4368bd73",
    lodash: "75d0ab3d0d5245bc1723c12e8cf6dccf8bf1c61ff1e569f6ff9c3806b390741e",
  };
  for (const project of projects) {
    const data = fixture(project, 1, dir);
    assert.equal(data.tools.length, reviewTurns * 4);
    assert.equal(digest(data), fixtures[project]);
  }
});
