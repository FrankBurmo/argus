import fs from "fs";
import path from "path";
import AdmZip from "adm-zip";
import {
  getDb,
  getCacheDir,
  getLastSyncedAt,
  setLastSyncedAt,
  getVulnCountForEcosystem,
  saveDb,
} from "./db";

// ---------------------------------------------------------------------------
// Konfigurasjon
// ---------------------------------------------------------------------------

const OSV_BUCKET = "https://storage.googleapis.com/osv-vulnerabilities";

function syncStateKey(ecosystem: string): string {
  // Eldre Maven-indekser mangler poster med bare eksplisitte versjoner.
  return ecosystem === "Maven" ? "Maven:index-v2" : ecosystem;
}

const DEFAULT_ECOSYSTEMS = [
  "npm",
  "PyPI",
  "Maven",
  "Go",
  "crates.io",
  "NuGet",
  "RubyGems",
];

/** Maks alder i timer før re-synk. Konfigurerbar via OSV_LOCAL_MAX_AGE_HOURS. */
function getMaxAgeHours(): number {
  const val = parseInt(process.env.OSV_LOCAL_MAX_AGE_HOURS ?? "", 10);
  return isNaN(val) ? 24 : val;
}

/** Henter konfigurerte økosystemer fra miljøvariabel eller standardliste. */
function getConfiguredEcosystems(): string[] {
  const envVal = process.env.OSV_LOCAL_ECOSYSTEMS;
  if (envVal) {
    return envVal
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return DEFAULT_ECOSYSTEMS;
}

// ---------------------------------------------------------------------------
// Guard — sikrer at ensureReady() kun kalles én gang per prosesslevetid
// ---------------------------------------------------------------------------

let ready = false;
let readyPromise: Promise<void> | null = null;

// ---------------------------------------------------------------------------
// Logging til stderr
// ---------------------------------------------------------------------------

function log(msg: string): void {
  process.stderr.write(`[osv-local] ${msg}\n`);
}

// ---------------------------------------------------------------------------
// HTTP-nedlasting (innebygd fetch, Node 18+)
// ---------------------------------------------------------------------------

function getIntEnv(name: string, fallback: number, min = 1): number {
  const val = parseInt(process.env[name] ?? "", 10);
  return isNaN(val) ? fallback : Math.max(min, val);
}

/** Tidsavbrudd per enkeltforespørsel (ms). Hindrer at én hengende request blokkerer synken. */
const REQUEST_TIMEOUT_MS = 30_000;
const ZIP_TIMEOUT_MS = 15 * 60_000;

async function fetchOk(url: string, timeoutMs: number): Promise<Response> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ved nedlasting av ${url}`);
  }
  return res;
}

async function downloadToFile(url: string, dest: string): Promise<void> {
  const res = await fetchOk(url, ZIP_TIMEOUT_MS);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
}

async function downloadText(url: string): Promise<string> {
  const res = await fetchOk(url, REQUEST_TIMEOUT_MS * 4);
  return res.text();
}

async function downloadJson(url: string): Promise<any> {
  const res = await fetchOk(url, REQUEST_TIMEOUT_MS);
  return res.json();
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Indeksering av OSV-objekt til SQLite
// ---------------------------------------------------------------------------

interface OsvEvent {
  introduced?: string;
  fixed?: string;
  last_affected?: string;
  limit?: string;
}

interface OsvRange {
  type: string;
  events?: OsvEvent[];
}

interface OsvAffected {
  package?: { name?: string; ecosystem?: string };
  ranges?: OsvRange[];
  versions?: string[];
}

export interface OsvObject {
  id: string;
  affected?: OsvAffected[];
  [key: string]: any;
}

function indexOsvObject(
  db: Awaited<ReturnType<typeof getDb>>,
  obj: OsvObject,
  onlyEcosystem?: string
): void {
  for (const affected of obj.affected ?? []) {
    const pkgName = affected.package?.name;
    const ecosystem = affected.package?.ecosystem;
    if (!pkgName || !ecosystem || (onlyEcosystem && ecosystem !== onlyEcosystem)) continue;

    if (ecosystem === "Maven") {
      if (affected.versions?.length || affected.ranges?.some(range => range.type === "ECOSYSTEM")) {
        db.run("INSERT INTO vulns (id, ecosystem, package_name, raw) VALUES (?, ?, ?, ?)",
          [obj.id, ecosystem, pkgName, JSON.stringify(obj)]);
      }
      continue;
    }

    for (const range of affected.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;

      let introduced: string | null = null;
      let fixed: string | null = null;
      let lastAffected: string | null = null;

      for (const event of range.events ?? []) {
        if ("introduced" in event) introduced = event.introduced ?? null;
        if ("fixed" in event) fixed = event.fixed ?? null;
        if ("last_affected" in event) lastAffected = event.last_affected ?? null;
      }

      db.run(
        `INSERT INTO vulns (id, ecosystem, package_name, introduced, fixed, last_affected, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [obj.id, ecosystem, pkgName, introduced, fixed, lastAffected, JSON.stringify(obj)]
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Full synk — last ned all.zip for et økosystem
// ---------------------------------------------------------------------------

async function fullSync(ecosystem: string): Promise<void> {
  const cacheDir = getCacheDir();
  const zipPath = path.join(cacheDir, `${ecosystem}-all.zip`);
  const url = `${OSV_BUCKET}/${encodeURIComponent(ecosystem)}/all.zip`;

  log(`${ecosystem}: laster ned all.zip...`);
  const dlStart = Date.now();
  let retried = false;
  const attemptDownload = async () => {
    try {
      await downloadToFile(url, zipPath);
    } catch (err) {
      if (!retried) {
        retried = true;
        // Korrupt eller delvis nedlasting — slett og prøv igjen
        if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
        log(`${ecosystem}: ny nedlastingsforsøk...`);
        await downloadToFile(url, zipPath);
      } else {
        throw err;
      }
    }
  };

  await attemptDownload();

  log(
    `${ecosystem}: all.zip lastet ned (${formatMb(fs.statSync(zipPath).size)}) ` +
      `på ${formatDuration(Date.now() - dlStart)} — indekserer poster...`
  );
  const idxStart = Date.now();

  const db = await getDb();
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();
  log(`${ecosystem}: ${entries.length} filer i arkivet.`);

  let count = 0;
  let invalid = 0;
  let lastLog = Date.now();

  // Sett inn i én transaksjon for ytelse
  db.run("BEGIN TRANSACTION");
  try {
    db.run("DELETE FROM vulns WHERE ecosystem = ?", [ecosystem]);
    for (const entry of entries) {
      if (entry.isDirectory || !entry.entryName.endsWith(".json")) continue;
      let obj: OsvObject;
      try {
        obj = JSON.parse(entry.getData().toString("utf8"));
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        invalid++;
        continue;
      }
      if (obj?.id) {
        indexOsvObject(db, obj, ecosystem);
        count++;
      } else {
        invalid++;
      }
      if (Date.now() - lastLog >= 5000) {
        lastLog = Date.now();
        log(`${ecosystem}: indeksert ${count}/${entries.length}...`);
      }
    }
    db.run("COMMIT");
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }

  if (invalid > 0) log(`${ecosystem}: hoppet over ${invalid} ugyldige OSV-poster.`);
  await setLastSyncedAt(syncStateKey(ecosystem), new Date().toISOString());
  log(`${ecosystem}: indeksert ${count} poster på ${formatDuration(Date.now() - idxStart)}.`);

  // Rydd opp zip-filen for å spare diskplass
  try {
    fs.unlinkSync(zipPath);
  } catch {
    // Ikke kritisk
  }
}

// ---------------------------------------------------------------------------
// Delta-synk — hent bare endrede poster siden siste synk
// ---------------------------------------------------------------------------

async function deltaSync(ecosystem: string, lastSyncedAt: string): Promise<void> {
  const csvUrl = `${OSV_BUCKET}/${encodeURIComponent(ecosystem)}/modified_id.csv`;

  log(`${ecosystem}: sjekker endringer siden ${lastSyncedAt}...`);
  const csvStart = Date.now();

  let csvText: string;
  try {
    csvText = await downloadText(csvUrl);
  } catch (err: any) {
    log(`${ecosystem}: kunne ikke hente modified_id.csv (${err.message}) — kjører full synk i stedet.`);
    await fullSync(ecosystem);
    return;
  }
  log(
    `${ecosystem}: modified_id.csv hentet (${formatMb(Buffer.byteLength(csvText))}) ` +
      `på ${formatDuration(Date.now() - csvStart)}.`
  );

  const lastSyncDate = new Date(lastSyncedAt);
  const linesToProcess: string[] = [];

  for (const line of csvText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Format: iso-dato,id
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx === -1) continue;

    const dateStr = trimmed.slice(0, commaIdx);
    const lineDate = new Date(dateStr);

    // Stopp når vi når poster eldre enn siste synk
    if (lineDate <= lastSyncDate) break;

    const id = trimmed.slice(commaIdx + 1).trim();
    if (id) linesToProcess.push(id);
  }

  if (linesToProcess.length === 0) {
    log(`${ecosystem}: ingen endringer — oppdaterer tidsstempel.`);
    await setLastSyncedAt(syncStateKey(ecosystem), new Date().toISOString());
    return;
  }

  const deltaMax = getIntEnv("OSV_LOCAL_DELTA_MAX", 20_000);
  if (linesToProcess.length > deltaMax) {
    log(
      `${ecosystem}: ${linesToProcess.length} endrede poster overstiger OSV_LOCAL_DELTA_MAX=${deltaMax} ` +
        `— kjører full synk i stedet.`
    );
    await fullSync(ecosystem);
    return;
  }

  const concurrency = getIntEnv("OSV_LOCAL_DELTA_CONCURRENCY", 50);
  log(`${ecosystem}: oppdaterer ${linesToProcess.length} poster (${concurrency} parallelle nedlastinger)...`);

  const db = await getDb();

  // Skriver i bolker for å holde transaksjonene små; sql.js er synkront, så
  // flush() kan ikke flettes med andre workers.
  const WRITE_BATCH = 500;
  const pending: OsvObject[] = [];
  let updated = 0;
  let failed = 0;
  let done = 0;
  let firstError: string | null = null;

  const flush = () => {
    if (pending.length === 0) return;
    db.run("BEGIN TRANSACTION");
    try {
      for (const obj of pending) {
        db.run("DELETE FROM vulns WHERE id = ?", [obj.id]);
        indexOsvObject(db, obj);
        updated++;
      }
      db.run("COMMIT");
    } catch (err) {
      db.run("ROLLBACK");
      throw err;
    } finally {
      pending.length = 0;
    }
  };

  const start = Date.now();
  const progress = setInterval(() => {
    const elapsed = Date.now() - start;
    const rate = done / (elapsed / 1000);
    const eta = rate > 0 ? ((linesToProcess.length - done) / rate) * 1000 : 0;
    const pct = ((done / linesToProcess.length) * 100).toFixed(1);
    log(
      `${ecosystem}: ${done}/${linesToProcess.length} (${pct}%) — ${rate.toFixed(0)}/s, ` +
        `${failed} feilet, ca. ${formatDuration(eta)} igjen`
    );
  }, 5000);
  progress.unref();

  let next = 0;
  const worker = async () => {
    while (next < linesToProcess.length) {
      const id = linesToProcess[next++];
      const url = `${OSV_BUCKET}/${encodeURIComponent(ecosystem)}/${encodeURIComponent(id)}.json`;
      try {
        const obj = (await downloadJson(url)) as OsvObject;
        if (obj.id) {
          pending.push(obj);
          if (pending.length >= WRITE_BATCH) flush();
        }
      } catch (err: any) {
        failed++;
        if (!firstError) firstError = `${id}: ${err.message}`;
      }
      done++;
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, linesToProcess.length) }, () => worker())
    );
    flush();
  } finally {
    clearInterval(progress);
  }

  await setLastSyncedAt(syncStateKey(ecosystem), new Date().toISOString());
  log(
    `${ecosystem}: oppdatert ${updated} poster på ${formatDuration(Date.now() - start)}` +
      (failed > 0 ? ` (${failed} feilet, første feil: ${firstError})` : "") +
      "."
  );
}

// ---------------------------------------------------------------------------
// Finner foreldet/manglende økosystemer
// ---------------------------------------------------------------------------

async function getStaleEcosystems(ecosystems: string[]): Promise<string[]> {
  const maxAgeMs = getMaxAgeHours() * 60 * 60 * 1000;
  const now = Date.now();
  const stale: string[] = [];

  for (const eco of ecosystems) {
    const lastSynced = await getLastSyncedAt(syncStateKey(eco));
    if (!lastSynced) {
      stale.push(eco);
      continue;
    }
    const age = now - new Date(lastSynced).getTime();
    if (age > maxAgeMs) {
      stale.push(eco);
      continue;
    }
    // sync_state finnes men vulns-tabell er tom → tving full synk
    if ((await getVulnCountForEcosystem(eco)) === 0) {
      stale.push(eco);
    }
  }

  return stale;
}

// ---------------------------------------------------------------------------
// Hjelpefunksjon for begrenset parallellitet
// ---------------------------------------------------------------------------

/**
 * Kjører et sett med asynkrone oppgaver med maks `concurrency` parallelt.
 * Trygt i Node.js — JavaScript er entrådet, så index-telleren er atomisk.
 */
async function runConcurrent<T>(
  tasks: (() => Promise<T>)[],
  concurrency: number
): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let index = 0;

  async function worker(): Promise<void> {
    while (index < tasks.length) {
      const i = index++;
      results[i] = await tasks[i]();
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, tasks.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Synkronisering av økosystemer
// ---------------------------------------------------------------------------

async function syncEcosystems(ecosystems: string[]): Promise<void> {
  const concurrency = Math.max(
    1,
    parseInt(process.env.OSV_LOCAL_SYNC_CONCURRENCY ?? "3", 10)
  );
  log(`Synkroniserer ${ecosystems.length} økosystem(er) med maks ${concurrency} parallelt...`);
  const syncStart = Date.now();

  const tasks = ecosystems.map((eco) => async () => {
    const lastSynced = await getLastSyncedAt(syncStateKey(eco));
    const hasData = (await getVulnCountForEcosystem(eco)) > 0;

    try {
      if (lastSynced && hasData) {
        await deltaSync(eco, lastSynced);
      } else {
        log(hasData
          ? `${eco}: bygger opp indeksen på nytt med full synk.`
          : `${eco}: database mangler, synkroniserer...`);
        await fullSync(eco);
      }
    } catch (err: any) {
      // Nettverket utilgjengelig — sjekk om vi har eksisterende data
      if (hasData) {
        log(`${eco}: synk feilet (${err.message}) — bruker eksisterende data.`);
      } else {
        throw new Error(
          `OSV-database for ${eco} mangler og kan ikke lastes ned: ${err.message}`
        );
      }
    }
  });

  await runConcurrent(tasks, concurrency);

  // Lagre databasen til disk én gang etter at alle synker er ferdige
  log(`Lagrer database til disk...`);
  const saveStart = Date.now();
  saveDb();
  log(`Database lagret på ${formatDuration(Date.now() - saveStart)}. Total synk: ${formatDuration(Date.now() - syncStart)}.`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let _ecosystems: string[] | null = null;

export interface InitOptions {
  ecosystems?: string[];
}

/** Initialiserer modulen med ønskede økosystemer. Idempotent. */
export async function init(opts?: InitOptions): Promise<void> {
  const newEcosystems = opts?.ecosystems ?? getConfiguredEcosystems();

  // Kun reset hvis økosystemlisten faktisk endres
  const current = JSON.stringify(_ecosystems ?? []);
  const next = JSON.stringify(newEcosystems);
  if (current === next && ready) return;

  _ecosystems = newEcosystems;

  if (current !== next) {
    ready = false;
    readyPromise = null;
  }
}

/**
 * Sikrer at databasen er oppdatert for alle konfigurerte økosystemer.
 * Kalles automatisk fra query() — trenger ikke kalles manuelt.
 */
export async function ensureReady(ecosystems?: string[]): Promise<void> {
  if (ready) return;

  if (readyPromise) {
    await readyPromise;
    return;
  }

  const ecos = ecosystems ?? _ecosystems ?? getConfiguredEcosystems();

  readyPromise = (async () => {
    const stale = await getStaleEcosystems(ecos);
    if (stale.length > 0) {
      await syncEcosystems(stale);
    }
    ready = true;
    log("Klar.");
  })();

  await readyPromise;
}
