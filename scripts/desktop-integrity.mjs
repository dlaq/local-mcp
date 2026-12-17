import fs from "node:fs";
import path from "node:path";

export const BOOT_RECOVERY_GUARD_MARKER = "BOOT_RECOVERY_GUARD_INSTALLED";

const MODULE_EXT_CANDIDATES = ["", ".cjs", ".js", ".mjs", ".json"];
const MODULE_INDEX_CANDIDATES = ["index.cjs", "index.js", "index.mjs"];

/**
 * Tokenize JS source outside comments & strings and extract static relative module specifiers
 * from require('./...'), import('./...'), and import/export ... from './...'.
 */
export function extractRelativeModuleSpecs(source) {
  const src = String(source || "");
  const tokens = [];
  let i = 0;
  const n = src.length;

  const REGEX_PREV_KEYWORDS = new Set([
    "return",
    "case",
    "throw",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "await",
    "yield",
    "new",
    "else",
    "do",
  ]);
  const REGEX_PREV_PUNCTS = new Set([
    "(",
    "[",
    "{",
    ",",
    ";",
    ":",
    "=",
    "!",
    "?",
    "&",
    "|",
    "^",
    "~",
    "+",
    "-",
    "*",
    "%",
    "<",
    ">",
  ]);

  const canStartRegex = () => {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === "ident") return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === "punct") return REGEX_PREV_PUNCTS.has(prev.value);
    return false;
  };

  const skipRegexLiteral = () => {
    i += 1;
    let inCharClass = false;
    while (i < n) {
      const c = src[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "\n" || c === "\r") break;
      if (c === "[") inCharClass = true;
      else if (c === "]" && inCharClass) inCharClass = false;
      else if (c === "/" && !inCharClass) {
        i += 1;
        while (i < n && /[a-z]/i.test(src[i])) i += 1;
        break;
      }
      i += 1;
    }
  };

  const skipQuoted = (quote) => {
    let val = "";
    i += 1;
    while (i < n) {
      const c = src[i];
      if (c === "\\") {
        if (i + 1 < n) {
          val += src[i + 1];
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (c === quote) {
        i += 1;
        break;
      }
      val += c;
      i += 1;
    }
    return val;
  };

  const scanBlock = (stopOnUnmatchedBrace) => {
    let braceDepth = 0;
    while (i < n) {
      const ch = src[i];
      const next = i + 1 < n ? src[i + 1] : "";

      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "/" && next === "/") {
        i += 2;
        while (i < n && src[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < n) {
          if (src[i] === "*" && i + 1 < n && src[i + 1] === "/") {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "/" && canStartRegex()) {
        skipRegexLiteral();
        tokens.push({ type: "regex", value: "" });
        continue;
      }
      if (ch === "'" || ch === '"') {
        tokens.push({ type: "string", value: skipQuoted(ch) });
        continue;
      }
      if (ch === "`") {
        let val = "";
        let hasTemplateExpr = false;
        i += 1;
        while (i < n) {
          const c = src[i];
          if (c === "\\") {
            if (i + 1 < n) {
              val += src[i + 1];
              i += 2;
            } else {
              i += 1;
            }
            continue;
          }
          if (c === "$" && i + 1 < n && src[i + 1] === "{") {
            hasTemplateExpr = true;
            i += 2;
            tokens.push({ type: "punct", value: "{" });
            scanBlock(true);
            tokens.push({ type: "punct", value: "}" });
            continue;
          }
          if (c === "`") {
            i += 1;
            break;
          }
          val += c;
          i += 1;
        }
        tokens.push({ type: hasTemplateExpr ? "template" : "string", value: val });
        continue;
      }
      if (stopOnUnmatchedBrace) {
        if (ch === "{") {
          braceDepth += 1;
        } else if (ch === "}") {
          if (braceDepth === 0) {
            i += 1;
            return;
          }
          braceDepth -= 1;
        }
      }
      if (/[0-9]/.test(ch)) {
        let end = i + 1;
        while (end < n && /[0-9a-zA-Z_.]/.test(src[end])) end += 1;
        tokens.push({ type: "number", value: src.slice(i, end) });
        i = end;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < n && /[A-Za-z0-9_$]/.test(src[end])) end += 1;
        tokens.push({ type: "ident", value: src.slice(i, end) });
        i = end;
        continue;
      }
      tokens.push({ type: "punct", value: ch });
      i += 1;
    }
  };

  scanBlock(false);

  const specs = new Set();
  const isRelativeSpec = (s) => typeof s === "string" && /^\.{1,2}\/[^\r\n]+$/.test(s.trim());

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    const prev = t > 0 ? tokens[t - 1] : null;

    if (
      tok.type === "ident" &&
      (tok.value === "require" || tok.value === "import") &&
      (!prev || prev.type !== "punct" || prev.value !== ".")
    ) {
      if (
        tokens[t + 1]?.type === "punct" &&
        tokens[t + 1].value === "(" &&
        tokens[t + 2]?.type === "string" &&
        tokens[t + 3]?.type === "punct" &&
        tokens[t + 3].value === ")"
      ) {
        const spec = tokens[t + 2].value.trim();
        if (isRelativeSpec(spec)) specs.add(spec);
      }
    }

    if (tok.type === "ident" && (tok.value === "import" || tok.value === "export")) {
      if (tok.value === "import" && tokens[t + 1]?.type === "string") {
        const spec = tokens[t + 1].value.trim();
        if (isRelativeSpec(spec)) specs.add(spec);
        continue;
      }
      for (let k = t + 1; k < Math.min(tokens.length, t + 40); k += 1) {
        if (tokens[k].type === "punct" && tokens[k].value === ";") break;
        if (tokens[k].type === "ident" && tokens[k].value === "from" && tokens[k + 1]?.type === "string") {
          const spec = tokens[k + 1].value.trim();
          if (isRelativeSpec(spec)) specs.add(spec);
          break;
        }
      }
    }
  }

  return [...specs];
}

/**
 * Resolve a relative module specifier from a source file to an existing file on disk.
 */
export function resolveLocalModuleFile(fromFilePath, spec) {
  const base = path.resolve(path.dirname(fromFilePath), spec);
  for (const ext of MODULE_EXT_CANDIDATES) {
    const candidate = `${base}${ext}`;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  for (const idx of MODULE_INDEX_CANDIDATES) {
    const candidate = path.join(base, idx);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  return "";
}

/**
 * Verify desktop/main.cjs installs its zero-dependency boot recovery guard before any local require().
 */
export function verifyDesktopBootGuardPreamble(mainCjsPath) {
  if (!fs.existsSync(mainCjsPath)) {
    return {
      ok: false,
      reason: `Missing desktop entrypoint: ${mainCjsPath}`,
      markerFound: false,
      unguardedRequires: [],
    };
  }
  const src = fs.readFileSync(mainCjsPath, "utf8");
  const markerIdx = src.indexOf(BOOT_RECOVERY_GUARD_MARKER);
  if (markerIdx < 0) {
    return {
      ok: false,
      reason: `Missing ${BOOT_RECOVERY_GUARD_MARKER} guard marker in desktop/main.cjs`,
      markerFound: false,
      unguardedRequires: [],
    };
  }
  const preamble = src.slice(0, markerIdx);
  const unguardedRequires = extractRelativeModuleSpecs(preamble);
  if (unguardedRequires.length > 0) {
    return {
      ok: false,
      reason: `Unguarded local require/import before ${BOOT_RECOVERY_GUARD_MARKER}: ${unguardedRequires.join(", ")}`,
      markerFound: true,
      unguardedRequires,
    };
  }
  return {
    ok: true,
    reason: "",
    markerFound: true,
    unguardedRequires: [],
  };
}

/**
 * Verify desktop/renderer-dist/index.html and all referenced ./assets/* files exist and are non-empty.
 */
export function verifyDesktopRendererAssets(appDir) {
  const issues = [];
  const distDir = path.join(appDir, "desktop", "renderer-dist");
  const indexHtmlPath = path.join(distDir, "index.html");
  const assetsDir = path.join(distDir, "assets");
  if (!fs.existsSync(indexHtmlPath)) {
    issues.push(`Missing desktop/renderer-dist/index.html in ${appDir}`);
    return { ok: false, issues, indexJsFiles: [], indexCssFiles: [] };
  }
  if (!fs.existsSync(assetsDir)) {
    issues.push(`Missing desktop/renderer-dist/assets in ${appDir}`);
    return { ok: false, issues, indexJsFiles: [], indexCssFiles: [] };
  }
  const assetFiles = fs.readdirSync(assetsDir);
  const indexJsFiles = assetFiles.filter((f) => /^index-[A-Za-z0-9_-]+\.js$/.test(f));
  const indexCssFiles = assetFiles.filter((f) => /^index-[A-Za-z0-9_-]+\.css$/.test(f));
  if (indexJsFiles.length !== 1) {
    issues.push(`Expected 1 index-*.js in renderer-dist/assets, found ${indexJsFiles.length}: [${indexJsFiles.join(", ")}]`);
  }
  if (indexCssFiles.length !== 1) {
    issues.push(`Expected 1 index-*.css in renderer-dist/assets, found ${indexCssFiles.length}: [${indexCssFiles.join(", ")}]`);
  }
  const html = fs.readFileSync(indexHtmlPath, "utf8");
  const refs = [...html.matchAll(/(?:src|href)="\.\/assets\/([^"?#]+)"/g)].map((m) => m[1]);
  if (refs.length < 2) {
    issues.push(`desktop/renderer-dist/index.html has too few ./assets/ references (${refs.length})`);
  }
  for (const relAsset of refs) {
    const full = path.join(assetsDir, relAsset);
    if (!fs.existsSync(full)) {
      issues.push(`desktop/renderer-dist/index.html references missing asset: ${relAsset}`);
    } else if (fs.statSync(full).size <= 0) {
      issues.push(`desktop/renderer-dist/index.html references empty asset: ${relAsset}`);
    }
  }
  if (indexJsFiles.length === 1 && !refs.includes(indexJsFiles[0])) {
    issues.push(`desktop/renderer-dist/index.html does not point to sole JS bundle ${indexJsFiles[0]}`);
  }
  return {
    ok: issues.length === 0,
    issues,
    indexJsFiles,
    indexCssFiles,
  };
}

/**
 * Recursively verify the full local module dependency graph of desktop/*.cjs and src/server.js,
 * plus optional release builder whitelist and renderer-dist asset checks.
 */
export function verifyDesktopModuleGraph(
  appDir,
  {
    checkBootGuard = true,
    checkReleaseBuilders = false,
    checkRendererDist = true,
    throwOnError = false,
    label = "appDir",
  } = {}
) {
  const root = path.resolve(appDir);
  const desktopDir = path.join(root, "desktop");
  const mainCjsPath = path.join(desktopDir, "main.cjs");
  const serverJsPath = path.join(root, "src", "server.js");

  const errors = [];
  const missingModules = [];
  const releaseGaps = [];
  const checkedFiles = [];

  if (!fs.existsSync(desktopDir)) {
    errors.push(`[${label}] Missing desktop directory: ${desktopDir}`);
  }
  if (!fs.existsSync(mainCjsPath)) {
    errors.push(`[${label}] Missing desktop/main.cjs`);
  }
  if (!fs.existsSync(serverJsPath)) {
    errors.push(`[${label}] Missing src/server.js`);
  }

  let preamble = { ok: true, reason: "", markerFound: true, unguardedRequires: [] };
  if (checkBootGuard && fs.existsSync(mainCjsPath)) {
    preamble = verifyDesktopBootGuardPreamble(mainCjsPath);
    if (!preamble.ok) {
      errors.push(`[${label}] Boot Guard Gate failed: ${preamble.reason}`);
    }
  }

  const desktopTopCjs = fs.existsSync(desktopDir)
    ? fs
        .readdirSync(desktopDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".cjs"))
        .map((e) => path.join(desktopDir, e.name))
        .sort()
    : [];

  const queue = [...desktopTopCjs];
  if (fs.existsSync(serverJsPath)) {
    queue.push(serverJsPath);
  }
  const visited = new Set();
  const desktopResolvedDeps = new Set();

  while (queue.length > 0) {
    const filePath = queue.shift();
    const normPath = path.resolve(filePath);
    if (visited.has(normPath)) continue;
    visited.add(normPath);

    const relFromRoot = path.relative(root, normPath).replace(/\\/g, "/");
    checkedFiles.push(relFromRoot);

    let content = "";
    try {
      content = fs.readFileSync(normPath, "utf8");
    } catch (err) {
      errors.push(`[${label}] Failed to read ${relFromRoot}: ${err?.message || err}`);
      continue;
    }

    const fromDesktop = relFromRoot.startsWith("desktop/");
    const specs = extractRelativeModuleSpecs(content);
    for (const spec of specs) {
      const resolved = resolveLocalModuleFile(normPath, spec);
      if (!resolved) {
        const entry = { from: relFromRoot, spec };
        missingModules.push(entry);
        errors.push(`[${label}] Unresolved local module '${spec}' required from ${relFromRoot}`);
        continue;
      }
      const depRel = path.relative(root, resolved).replace(/\\/g, "/");
      if (depRel.startsWith("..")) {
        missingModules.push({ from: relFromRoot, spec });
        errors.push(`[${label}] Module '${spec}' required from ${relFromRoot} escapes app root (${depRel})`);
        continue;
      }
      if (fromDesktop) {
        desktopResolvedDeps.add(depRel);
      }
      if (/\.(?:cjs|js|mjs)$/i.test(resolved) && !visited.has(path.resolve(resolved))) {
        queue.push(resolved);
      }
    }
  }

  if (checkReleaseBuilders) {
    const winReleasePath = path.join(root, "desktop", "build", "build-release.cjs");
    const macReleasePath = path.join(root, "desktop", "build", "build-release-mac.cjs");
    const linuxReleasePath = path.join(root, "desktop", "build", "build-release-linux.cjs");
    const winReleaseSrc = fs.existsSync(winReleasePath) ? fs.readFileSync(winReleasePath, "utf8") : "";
    const macReleaseSrc = fs.existsSync(macReleasePath) ? fs.readFileSync(macReleasePath, "utf8") : "";
    const linuxReleaseSrc = fs.existsSync(linuxReleasePath) ? fs.readFileSync(linuxReleasePath, "utf8") : "";

    const topRelFiles = desktopTopCjs.map((f) => path.relative(root, f).replace(/\\/g, "/"));
    for (const rel of topRelFiles) {
      if (!winReleaseSrc.includes(`"${rel}"`)) {
        const msg = `Release Gate failed: ${rel} is missing from desktop/build/build-release.cjs`;
        releaseGaps.push(msg);
        errors.push(msg);
      }
      if (!macReleaseSrc.includes(`"${rel}"`)) {
        const msg = `Release Gate failed: ${rel} is missing from desktop/build/build-release-mac.cjs`;
        releaseGaps.push(msg);
        errors.push(msg);
      }
      if (!linuxReleaseSrc.includes(`"${rel}"`)) {
        const msg = `Release Gate failed: ${rel} is missing from desktop/build/build-release-linux.cjs`;
        releaseGaps.push(msg);
        errors.push(msg);
      }
    }

    for (const depRel of desktopResolvedDeps) {
      const isBundledSrc = depRel.startsWith("src/");
      const isTopDesktopCjs = /^desktop\/[^/]+\.cjs$/.test(depRel);
      if (!isBundledSrc && !isTopDesktopCjs) {
        const msg = `Release Gate failed: desktop/*.cjs depends on non-packaged path '${depRel}' (only desktop/*.cjs and src/** are bundled)`;
        releaseGaps.push(msg);
        errors.push(msg);
      }
    }
  }

  let renderer = { ok: true, issues: [], indexJsFiles: [], indexCssFiles: [] };
  if (checkRendererDist) {
    renderer = verifyDesktopRendererAssets(root);
    if (!renderer.ok) {
      for (const issue of renderer.issues) {
        errors.push(`[${label}] ${issue}`);
      }
    }
  }

  const result = {
    ok: errors.length === 0,
    checkedFiles,
    missingModules,
    preamble,
    releaseGaps,
    renderer,
    errors,
  };

  if (throwOnError && !result.ok) {
    throw new Error(result.errors.join("\n"));
  }
  return result;
}
