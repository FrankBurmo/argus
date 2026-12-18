import semver from "semver";
import { ComparableVersion } from "maven-artifact-version";
import { getDb } from "./db";
import { ensureReady, type OsvObject } from "./sync";

// ---------------------------------------------------------------------------
// Interfaces — identisk med osv.dev v1/query
// ---------------------------------------------------------------------------

export interface OsvQueryRequest {
  version: string;
  package: {
    name: string;
    ecosystem: string;
  };
}

export interface OsvQueryResponse {
  vulns?: any[];
}

// ---------------------------------------------------------------------------
// Semver-matching
// ---------------------------------------------------------------------------

function isVersionAffected(
  version: string,
  introduced: string | null,
  fixed: string | null,
  lastAffected: string | null
): boolean {
  const v = semver.valid(semver.coerce(version));
  if (!v) return false;

  const introducedV = introduced && introduced !== "0" ? semver.coerce(introduced) : null;
  const introducedOk =
    !introduced ||
    introduced === "0" ||
    (introducedV ? semver.gte(v, introducedV.version) : true);

  if (!introducedOk) return false;

  if (fixed) {
    const fixedV = semver.coerce(fixed);
    if (!fixedV) return false;
    return semver.lt(v, fixedV.version);
  }

  if (lastAffected) {
    const lastV = semver.coerce(lastAffected);
    if (!lastV) return false;
    return semver.lte(v, lastV.version);
  }

  // Ingen upper bound — alt fra introduced og oppover er berørt
  return true;
}

function isMavenVersionAffected(
  vuln: OsvObject,
  name: string,
  version: ComparableVersion
): boolean {
  for (const affected of vuln.affected ?? []) {
    if (affected.package?.ecosystem !== "Maven" ||
        affected.package.name?.toLowerCase() !== name) continue;
    if (affected.versions?.includes(version.version)) return true;

    for (const range of affected.ranges ?? []) {
      if (range.type !== "ECOSYSTEM") continue;
      const events = range.events ?? [];
      const limits = events.flatMap(({ limit }) => limit === undefined ? [] : [limit]);
      if (limits.length && !limits.some(limit =>
        limit === "*" || version.compareTo(new ComparableVersion(limit)) < 0
      )) continue;

      const boundaries = events.flatMap(({ introduced, fixed, last_affected }) => {
        const boundary = introduced ?? fixed ?? last_affected;
        if (boundary === undefined) return [];
        return [{
          at: introduced === "0" ? null : new ComparableVersion(boundary),
          starts: introduced !== undefined,
          inclusiveEnd: last_affected !== undefined,
        }];
      }).sort((a, b) => a.at ? (b.at ? a.at.compareTo(b.at) : 1) : (b.at ? -1 : 0));

      let inRange = false;
      for (const { at, starts, inclusiveEnd } of boundaries) {
        const order = at ? version.compareTo(at) : 1;
        if (order > 0 || (order === 0 && !inclusiveEnd)) inRange = starts;
      }
      if (inRange) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

interface VulnRow {
  id: string;
  ecosystem: string;
  package_name: string;
  introduced: string | null;
  fixed: string | null;
  last_affected: string | null;
  raw: string;
}

export async function query(req: OsvQueryRequest): Promise<OsvQueryResponse> {
  await ensureReady();

  const db = await getDb();
  const stmt = db.prepare(
    "SELECT * FROM vulns WHERE ecosystem = ? COLLATE NOCASE AND package_name = ? COLLATE NOCASE"
  );
  stmt.bind([req.package.ecosystem, req.package.name]);

  const matchedIds = new Set<string>();
  const vulns: any[] = [];
  const mavenVersion = req.package.ecosystem.toLowerCase() === "maven"
    ? new ComparableVersion(req.version)
    : null;
  const packageName = req.package.name.toLowerCase();

  try {
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as VulnRow;
      if (matchedIds.has(row.id)) continue;
      if (!mavenVersion && !isVersionAffected(req.version, row.introduced, row.fixed, row.last_affected)) continue;

      let vuln: OsvObject;
      try {
        vuln = JSON.parse(row.raw);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        if (mavenVersion) console.error(`[osv-local] Maven: ugyldig JSON for ${row.id}.`);
        continue;
      }
      if (mavenVersion && !isMavenVersionAffected(vuln, packageName, mavenVersion)) continue;
      matchedIds.add(row.id);
      vulns.push(vuln);
    }
  } finally {
    stmt.free();
  }

  return vulns.length > 0 ? { vulns } : {};
}

export async function queryBatch(
  requests: OsvQueryRequest[]
): Promise<{ results: OsvQueryResponse[] }> {
  await ensureReady();

  return {
    results: await Promise.all(requests.map((r) => query(r))),
  };
}
