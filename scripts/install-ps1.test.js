import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const INSTALL_PS1_PATH = path.join(REPO_ROOT, "scripts", "install.ps1");

function findAvailableShells() {
  if (process.platform !== "win32") return [];
  const candidates = ["powershell.exe", "pwsh.exe"];
  return candidates.filter((bin) => {
    const res = spawnSync(bin, ["-NoLogo", "-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return res.status === 0;
  });
}

function runPsScript(shellBin, scriptBody, env = {}) {
  const encoded = Buffer.from(scriptBody, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const child = spawn(
      shellBin,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        windowsHide: true,
        env: { ...process.env, ...env },
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

const AST_LOAD_HELPER_FUNCTIONS = `
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:__INSTALL_PS1, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) {
  $errors | ForEach-Object { Write-Error $_.Message }
  exit 1
}
$fnNames = @('ConvertFrom-SumsRaw', 'Get-ExpectedSha256FromText', 'Get-ReleaseSumsText', 'Get-AppPkgVer', 'Get-FileSha256Hex', 'Download-WithResume', 'Download-VerifiedArtifact')
foreach ($fnName in $fnNames) {
  $fnAst = $ast.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $fnName
  }, $true) | Select-Object -First 1
  if (-not $fnAst) {
    throw "Missing function definition: $fnName"
  }
  Invoke-Expression $fnAst.Extent.Text
}
`;

const SHELLS = findAvailableShells();

test("scripts/install.ps1 passes PowerShell AST parser check", { skip: SHELLS.length === 0 }, async () => {
  for (const shellBin of SHELLS) {
    const res = await runPsScript(
      shellBin,
      `
      $tokens = $null; $errors = $null
      [System.Management.Automation.Language.Parser]::ParseFile($env:__INSTALL_PS1, [ref]$tokens, [ref]$errors) | Out-Null
      if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }
      Write-Output "AST_OK"
      `,
      { __INSTALL_PS1: INSTALL_PS1_PATH }
    );
    assert.equal(res.status, 0, `${shellBin} failed AST check: ${res.stderr}`);
    assert.match(res.stdout, /AST_OK/);
  }
});

test("scripts/install.ps1 checksum helpers handle byte[], UTF-8 BOM, CRLF/LF, and *filename entries", { skip: SHELLS.length === 0 }, async () => {
  const sampleHexUpper = "A1B2C3D4E5F60718293A4B5C6D7E8F901234567890ABCDEF1234567890ABCDEF";
  const sampleHexLower = sampleHexUpper.toLowerCase();
  const sampleLf = `0000000000000000000000000000000000000000000000000000000000000000  other.zip\n${sampleHexUpper} *LocalMCP-win-x64.msi\n`;
  const sampleCrlf = `0000000000000000000000000000000000000000000000000000000000000000  other.zip\r\n${sampleHexUpper}  LocalMCP-win-x64.msi\r\n`;

  for (const shellBin of SHELLS) {
    const script = `
    ${AST_LOAD_HELPER_FUNCTIONS}

    # 1. byte[] with UTF-8 BOM + LF + *prefix
    $lfBytes = [System.Text.Encoding]::UTF8.GetBytes($env:__SAMPLE_LF)
    $bom = [byte[]]@(0xEF, 0xBB, 0xBF)
    $bomBytes = New-Object byte[] ($bom.Length + $lfBytes.Length)
    [Array]::Copy($bom, 0, $bomBytes, 0, $bom.Length)
    [Array]::Copy($lfBytes, 0, $bomBytes, $bom.Length, $lfBytes.Length)

    $decodedBom = ConvertFrom-SumsRaw -Raw $bomBytes
    if ($decodedBom[0] -eq [char]0xFEFF) { throw "BOM not stripped from byte[] input" }
    $hash1 = Get-ExpectedSha256FromText -SumsText $decodedBom -ArtifactName 'LocalMCP-win-x64.msi'

    # 2. string with UTF-8 BOM + CRLF
    $bomString = ([string][char]0xFEFF) + $env:__SAMPLE_CRLF
    $decodedStr = ConvertFrom-SumsRaw -Raw $bomString
    if ($decodedStr[0] -eq [char]0xFEFF) { throw "BOM not stripped from string input" }
    $hash2 = Get-ExpectedSha256FromText -SumsText $decodedStr -ArtifactName 'LocalMCP-win-x64.msi'

    # 3. Missing artifact returns empty string
    $hashMissing = Get-ExpectedSha256FromText -SumsText $decodedStr -ArtifactName 'missing.msi'
    if ($hashMissing -ne '') { throw "Expected empty string for missing artifact" }

    Write-Output "$hash1|$hash2"
    `;
    const res = await runPsScript(shellBin, script, {
      __INSTALL_PS1: INSTALL_PS1_PATH,
      __SAMPLE_LF: sampleLf,
      __SAMPLE_CRLF: sampleCrlf,
    });
    assert.equal(res.status, 0, `${shellBin} failed helper test: ${res.stderr}`);
    const [h1, h2] = res.stdout.trim().split("|");
    assert.equal(h1, sampleHexLower);
    assert.equal(h2, sampleHexLower);
    assert.match(h1, /^[0-9a-f]{64}$/);
  }
});

test("Get-ReleaseSumsText handles application/octet-stream via curl.exe, Invoke-WebRequest fallback, and cleans temp files", { skip: SHELLS.length === 0 }, async (t) => {
  const expectedHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const payload = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(`${expectedHex}  LocalMCP-win-x64.msi\r\n`, "utf8"),
  ]);

  let rejectCurl = false;
  const server = http.createServer((req, res) => {
    const ua = String(req.headers["user-agent"] || "");
    if (rejectCurl && ua.toLowerCase().includes("curl")) {
      res.writeHead(404, { "Content-Type": "text/plain", Connection: "close" });
      res.end("simulated curl failure");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(payload.length),
      Connection: "close",
    });
    res.end(payload);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-ps1-sums-"));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  });

  const url = `http://127.0.0.1:${server.address().port}/SHA256SUMS.txt`;

  for (const shellBin of SHELLS) {
    // Case A: curl.exe primary path
    rejectCurl = false;
    const resCurl = await runPsScript(
      shellBin,
      `
      ${AST_LOAD_HELPER_FUNCTIONS}
      $txt = Get-ReleaseSumsText -Url $env:__TEST_URL -TempRoot $env:__TEST_TMP
      $hash = Get-ExpectedSha256FromText -SumsText $txt -ArtifactName 'LocalMCP-win-x64.msi'
      Write-Output $hash
      `,
      { __INSTALL_PS1: INSTALL_PS1_PATH, __TEST_URL: url, __TEST_TMP: tmpDir }
    );
    assert.equal(resCurl.status, 0, `${shellBin} curl path failed: ${resCurl.stderr}`);
    assert.equal(resCurl.stdout.trim(), expectedHex);
    assert.deepEqual(await readdir(tmpDir), []);

    // Case B: curl.exe fails -> falls back to Invoke-WebRequest with application/octet-stream (System.Byte[])
    rejectCurl = true;
    const resFallback = await runPsScript(
      shellBin,
      `
      ${AST_LOAD_HELPER_FUNCTIONS}
      $txt = Get-ReleaseSumsText -Url $env:__TEST_URL -TempRoot $env:__TEST_TMP
      $hash = Get-ExpectedSha256FromText -SumsText $txt -ArtifactName 'LocalMCP-win-x64.msi'
      Write-Output $hash
      `,
      { __INSTALL_PS1: INSTALL_PS1_PATH, __TEST_URL: url, __TEST_TMP: tmpDir }
    );
    assert.equal(resFallback.status, 0, `${shellBin} fallback path failed: ${resFallback.stderr}`);
    assert.match(resFallback.stdout.trim(), new RegExp(`${expectedHex}$`));
    assert.deepEqual(await readdir(tmpDir), []);

    // Case C: Explicit Invoke-WebRequest (-SkipCurl) with application/octet-stream
    rejectCurl = false;
    const resDirectIwr = await runPsScript(
      shellBin,
      `
      ${AST_LOAD_HELPER_FUNCTIONS}
      $raw = (Invoke-WebRequest -Uri $env:__TEST_URL -UseBasicParsing -TimeoutSec 20).Content
      if (-not ($raw -is [byte[]])) { throw "Expected Invoke-WebRequest to return byte[] for octet-stream, got $($raw.GetType().FullName)" }
      $txt = Get-ReleaseSumsText -Url $env:__TEST_URL -TempRoot $env:__TEST_TMP -SkipCurl
      $hash = Get-ExpectedSha256FromText -SumsText $txt -ArtifactName 'LocalMCP-win-x64.msi'
      Write-Output $hash
      `,
      { __INSTALL_PS1: INSTALL_PS1_PATH, __TEST_URL: url, __TEST_TMP: tmpDir }
    );
    assert.equal(resDirectIwr.status, 0, `${shellBin} SkipCurl path failed: ${resDirectIwr.stderr}`);
    assert.equal(resDirectIwr.stdout.trim(), expectedHex);
  }
});

test("scripts/install.ps1 includes 1618 retry, portable zip fallback, and Download-VerifiedArtifact auto-cleans corrupt .part", { skip: SHELLS.length === 0 }, async (t) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const ps1Text = await readFile(INSTALL_PS1_PATH, "utf8");
  assert.match(ps1Text, /\$msiExitCode -eq 1618/);
  assert.match(ps1Text, /LocalMCP-win-x64-portable\.zip/);
  assert.match(ps1Text, /Test-Path -LiteralPath \$canonExePre/);

  const goodBytes = Buffer.from("valid-installer-bytes-clean");
  const goodSha = (await import("node:crypto")).createHash("sha256").update(goodBytes).digest("hex");
  const server = http.createServer((req, res) => {
    if (req.url === "/artifact.bin") {
      if (req.headers.range) {
        res.writeHead(416, { "content-range": `bytes */${goodBytes.length}` });
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(goodBytes.length) });
      return res.end(goodBytes);
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-ps1-part-"));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  });

  const destPath = path.join(tmpDir, "artifact.bin");
  await writeFile(`${destPath}.part`, "corrupt-oversized-partial-bytes-that-trigger-416-or-mismatch");
  const url = `http://127.0.0.1:${server.address().port}/artifact.bin`;
  const res = await runPsScript(
    SHELLS[0],
    `
    ${AST_LOAD_HELPER_FUNCTIONS}
    Download-VerifiedArtifact -Url $env:__TEST_URL -DestPath $env:__TEST_DEST -ExpectedHash $env:__TEST_SHA -Label 'artifact.bin'
    Write-Output "VERIFIED_OK"
    `,
    { __INSTALL_PS1: INSTALL_PS1_PATH, __TEST_URL: url, __TEST_DEST: destPath, __TEST_SHA: goodSha }
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /VERIFIED_OK/);
  assert.equal(await readFile(destPath, "utf8"), "valid-installer-bytes-clean");
});
