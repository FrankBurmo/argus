"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { before, after, test } = require("node:test");
const AdmZip = require("adm-zip");
const { closeDb, init, query } = require("../dist");
const { getDb, setLastSyncedAt } = require("../dist/db");

const mavenPackage = (name) => ({ ecosystem: "Maven", name: `no.example:${name}` });
const npmPackage = { ecosystem: "npm", name: "test-package" };
const range = (...events) => ({ type: "ECOSYSTEM", events });
const advisory = (name, affected) => ({
  id: `TEST-${name}`,
  affected: [{ package: mavenPackage(name), ...affected }],
});

const dataDir = mkdtempSync(path.join(os.tmpdir(), "argus-osv-maven-"));
process.env.OSV_LOCAL_DATA_DIR = dataDir;
process.env.OSV_OFFLINE = "true";

before(async ({ mock }) => {
  const db = await getDb();
  const now = new Date().toISOString();
  await setLastSyncedAt("Maven", now);
  await setLastSyncedAt("npm", now);
  db.run(
    "INSERT INTO vulns (id, ecosystem, package_name, introduced, fixed, raw) VALUES (?, ?, ?, ?, ?, ?)",
    ["TEST-npm", "npm", npmPackage.name, "1.0.0", "1.0.2", '{"id":"TEST-npm"}']
  );
  db.run("INSERT INTO vulns (id, ecosystem, package_name, raw) VALUES (?, ?, ?, ?)",
    ["TEST-old", "Maven", mavenPackage("versions").name, '{"id":"TEST-old"}']);

  const archive = new AdmZip();
  const records = [
    advisory("ranges", { ranges: [range(
      { fixed: "1.0.0.12" }, { introduced: "2.0.0-rc1" },
      { introduced: "0" }, { fixed: "2.0.0" },
    )] }),
    advisory("versions", { versions: ["3.0.0.Final"] }),
    advisory("inclusive", { ranges: [range({ introduced: "0" }, { last_affected: "4.0.0.6" })] }),
  ];
  records[1].affected.push({ package: mavenPackage("other"), versions: ["3.0.1"] });
  for (const record of records) archive.addFile(`${record.id}.json`, Buffer.from(JSON.stringify(record)));

  mock.method(globalThis, "fetch", async (url) => {
    assert.match(url, /\/Maven\/all\.zip$/);
    return new Response(archive.toBuffer());
  });
  await init({ ecosystems: ["Maven", "npm"] });
});

after(() => {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

async function ids(pkg, version) {
  return (await query({ package: pkg, version })).vulns?.map(({ id }) => id) ?? [];
}

test("Maven-indeksen oppgraderes og matcher hele versjoner og OSV-intervaller", async () => {
  assert.deepEqual(await ids(mavenPackage("ranges"), "1.0.0.10"), ["TEST-ranges"]);
  assert.deepEqual(await ids(mavenPackage("ranges"), "1.0.0.12"), []);
  assert.deepEqual(await ids(mavenPackage("ranges"), "2.0.0-RC2"), ["TEST-ranges"]);
  assert.deepEqual(await ids(mavenPackage("ranges"), "2.0.0"), []);
  assert.deepEqual(await ids(mavenPackage("inclusive"), "4.0.0.6"), ["TEST-inclusive"]);
  assert.deepEqual(await ids(mavenPackage("inclusive"), "4.0.0.7"), []);
  assert.deepEqual(await ids(mavenPackage("versions"), "3.0.0.Final"), ["TEST-versions"]);
  assert.deepEqual(await ids(mavenPackage("versions"), "3.0.1"), []);
  assert.deepEqual(await ids(npmPackage, "1.0.1"), ["TEST-npm"]);
  assert.deepEqual(await ids(npmPackage, "1.0.2"), []);
});

test("dep-vulns sjekker flere Maven-moduler og bruker riktig versjon fra klassifiserte artefakter", async () => {
  const check = require("../../bitbucket-audit/checks/depVulns");
  const files = {
    "pom.xml": "<project/>",
    "resolved/pom.xml": "<project><dependencies><dependency><groupId>no.example</groupId><artifactId>inclusive</artifactId><version>4.0.0.6</version></dependency></dependencies></project>",
    "resolved/mvn-dependency-list.txt": "[INFO] no.example:ranges:jar:jdk17:1.0.0.10:runtime -- module demo",
    "other/mvn-dependency-list.txt": "none",
    "other/pom.xml": "<project><dependencies><dependency><groupId>no.example</groupId><artifactId>versions</artifactId><version>3.0.0.Final</version></dependency></dependencies></project>",
  };
  const request = async (apiPath) => {
    if (apiPath.includes("/files?")) return { values: Object.keys(files), isLastPage: true };
    const file = apiPath.split("/browse/")[1].split("?")[0];
    assert.ok(Object.hasOwn(files, file));
    return { lines: [{ text: files[file] }], isLastPage: true };
  };

  const hits = await check.collectVulnerabilities("TEST", "maven-modules", request);
  assert.deepEqual(hits.map(({ id }) => id).sort(), ["TEST-ranges", "TEST-versions"]);
});
