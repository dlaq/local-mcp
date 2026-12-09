import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const ver = String(pkg.version || "").trim();
if (!/^\d+\.\d+\.\d+/.test(ver)) {
  throw new Error(`Invalid version in package.json: ${ver}`);
}

const repoBase = String(pkg.repository?.url || "").replace(/^git\+/, "").replace(/\.git$/, "");
const dlBase = `${repoBase}/releases/download/v${ver}`;

// 1. Sync version.json
const versionJsonPath = path.join(ROOT, "version.json");
if (existsSync(versionJsonPath)) {
  const vj = JSON.parse(readFileSync(versionJsonPath, "utf8"));
  vj.version = ver;
  if (vj.notesI18n && Array.isArray(vj.notesI18n.zh) && vj.notesI18n.zh.length > 0) {
    vj.notes = [...vj.notesI18n.zh];
  } else if (Array.isArray(vj.notes) && vj.notes.length > 0 && !vj.notesI18n) {
    vj.notesI18n = { zh: [...vj.notes], en: [...vj.notes], ja: [...vj.notes] };
  }
  vj.downloads = {
    patch: `${dlBase}/patch-LocalMCP-${ver}-app-patch.zip`,
    patchManifest: `${dlBase}/patch-manifest.json`,
    winSetup: `${dlBase}/LocalMCP-${ver}-win-x64.msi`,
    winPortable: `${dlBase}/LocalMCP-${ver}-win-x64-portable.zip`,
    macZip: `${dlBase}/LocalMCP-${ver}-mac-arm64.zip`,
    macDmg: `${dlBase}/LocalMCP-${ver}-mac-arm64.dmg`,
    linuxDeb: `${dlBase}/LocalMCP-${ver}-linux-amd64.deb`,
    linuxAppImage: `${dlBase}/LocalMCP-${ver}-linux-x64.AppImage`,
  };
  if (repoBase) {
    vj.releasePage = `${repoBase}/releases/latest`;
  }
  writeFileSync(versionJsonPath, JSON.stringify(vj, null, 2) + "\n", "utf8");
}

// 2. Sync docs/badges/version.svg
const badgePath = path.join(ROOT, "docs", "badges", "version.svg");
if (existsSync(badgePath)) {
  const prevSvg = readFileSync(badgePath, "utf8");
  const nextSvg = prevSvg
    .replace(/version: v[\d.]+(?:-[0-9A-Za-z.-]+)?/g, `version: v${ver}`)
    .replace(/>v[\d.]+(?:-[0-9A-Za-z.-]+)?</g, `>v${ver}<`);
  writeFileSync(badgePath, nextSvg, "utf8");
}

// 3. Sync versioned installer links in README.md, docs/README_ZH.md, docs/README_JA.md
for (const rel of ["README.md", "docs/README_ZH.md", "docs/README_JA.md"]) {
  const full = path.join(ROOT, rel);
  if (!existsSync(full)) continue;
  const prev = readFileSync(full, "utf8");
  const next = prev
    .replace(
      /\/releases\/download\/v[\d.]+(?:-[0-9A-Za-z.-]+)?\/LocalMCP-[\d.]+(?:-[0-9A-Za-z.-]+)?-/g,
      `/releases/download/v${ver}/LocalMCP-${ver}-`
    )
    .replace(
      /LocalMCP-[\d.]+(?:-[0-9A-Za-z.-]+)?-(win-x64\.msi|win-x64-setup\.exe|win-x64-portable\.zip|mac-arm64\.dmg|linux-amd64\.deb|linux-x64\.AppImage)/g,
      `LocalMCP-${ver}-$1`
    );
  writeFileSync(full, next, "utf8");
}

console.log(`Synced version v${ver} across version.json, badge, and README download links.`);
