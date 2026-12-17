#!/usr/bin/env bash
# LocalMCP installer. Desktop bundles Electron; CLI requires Node.js >= 24.
set -euo pipefail

REPO="${LOCALMCP_REPO:-dlaq/local-mcp}"
OS_NAME="$(uname -s)"
ARCH_RAW="$(uname -m)"
TMP_DIR=""
cleanup_tmp_dir() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
}
trap cleanup_tmp_dir EXIT

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print tolower($1) }'
  else
    shasum -a 256 "$1" | awk '{ print tolower($1) }'
  fi
}

resolve_latest_tag() {
  local final_url tag ver_fallback
  final_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" || true)"
  tag="$(printf '%s' "$final_url" | sed -nE 's#.*/releases/tag/(v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?).*#\1#p')"
  if [ -z "$tag" ]; then
    ver_fallback="$(curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/version.json" | sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)".*/\1/p' | head -n 1)"
    if [ -n "$ver_fallback" ]; then
      tag="v${ver_fallback}"
    fi
  fi
  printf '%s' "$tag"
}

verify_asset_sha256() {
  local file_path="$1"
  local asset_name="$2"
  local base_url="$3"
  local extra_sums_name="$4"
  local sums_path="$5"
  local expected_hash=""
  local actual_hash=""

  if curl -fsSL -o "$sums_path" "${base_url}/SHA256SUMS.txt" 2>/dev/null; then
    expected_hash="$(awk -v target="$asset_name" '$2 == target || $2 == ("*" target) { print tolower($1); exit }' "$sums_path" || true)"
  fi
  if [ -z "$expected_hash" ] && [ -n "$extra_sums_name" ] && curl -fsSL -o "$sums_path" "${base_url}/${extra_sums_name}" 2>/dev/null; then
    expected_hash="$(awk -v target="$asset_name" '$2 == target || $2 == ("*" target) { print tolower($1); exit }' "$sums_path" || true)"
  fi

  if [ -n "$expected_hash" ]; then
    echo "[LocalMCP] Verifying SHA-256..."
    actual_hash="$(sha256_file "$file_path")"
    if [ "$actual_hash" != "$expected_hash" ]; then
      echo "[LocalMCP] SHA-256 verification failed! Expected ${expected_hash}, got ${actual_hash}." >&2
      exit 1
    fi
  else
    echo "[LocalMCP] Warning: SHA-256 entry for ${asset_name} not found in release checksums; continuing." >&2
  fi
}

install_linux() {
  local mode="${LOCALMCP_INSTALL_MODE:-auto}"
  if [ "$mode" = "auto" ]; then
    if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
      mode="cli"
    elif command -v apt-get >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1; then
      mode="deb"
    else
      mode="appimage"
    fi
  fi

  if [ "$mode" = "cli" ]; then
    echo "[LocalMCP] No active GUI display detected (or CLI mode requested)."
    if command -v npx >/dev/null 2>&1; then
      echo "[LocalMCP] Run headless CLI via: npx -y localmcp-cli"
      echo "[LocalMCP] Or force desktop install via: LOCALMCP_INSTALL_MODE=deb|appimage"
      exit 0
    fi
    echo "[LocalMCP] Install Node.js 24+ and run: npx -y localmcp-cli"
    exit 0
  fi

  if [ "$ARCH_RAW" != "x86_64" ] && [ "$ARCH_RAW" != "amd64" ]; then
    echo "[LocalMCP] Currently Linux x86_64 (amd64) desktop builds are published (detected: ${ARCH_RAW})." >&2
    echo "[LocalMCP] You can run the cross-platform CLI via: npx localmcp-cli" >&2
    exit 1
  fi

  echo "[LocalMCP] Resolving latest release version..."
  local tag ver base_url sums_path
  tag="$(resolve_latest_tag)"
  if [ -z "$tag" ]; then
    echo "[LocalMCP] Failed to resolve latest release tag." >&2
    exit 1
  fi
  ver="${tag#v}"
  base_url="https://github.com/${REPO}/releases/download/${tag}"

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/localmcp-install.XXXXXX")"
  chmod 0755 "$TMP_DIR"
  sums_path="${TMP_DIR}/SHA256SUMS.txt"

  if [ "$mode" = "deb" ]; then
    local deb_name="LocalMCP-${ver}-linux-amd64.deb"
    local deb_path="${TMP_DIR}/${deb_name}"
    echo "[LocalMCP] Downloading ${deb_name} (${tag})..."
    curl -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 -o "$deb_path" "${base_url}/${deb_name}"
    verify_asset_sha256 "$deb_path" "$deb_name" "$base_url" "SHA256SUMS-linux.txt" "$sums_path"
    chmod 0644 "$deb_path"

    pkill -x local-mcp >/dev/null 2>&1 || true
    sleep 1
    echo "[LocalMCP] Installing ${deb_name} via apt-get..."
    if [ "$(id -u)" -eq 0 ]; then
      apt-get install -y "$deb_path" || (dpkg -i "$deb_path" && apt-get install -f -y)
    elif command -v sudo >/dev/null 2>&1; then
      sudo apt-get install -y "$deb_path" || (sudo dpkg -i "$deb_path" && sudo apt-get install -f -y)
    else
      echo "[LocalMCP] Root privileges (sudo) are required to install .deb packages. Alternatively run with LOCALMCP_INSTALL_MODE=appimage." >&2
      exit 1
    fi
    echo "[LocalMCP] Installed successfully (v${ver}). Launch via application menu or: /opt/LocalMCP/local-mcp"
    if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
      nohup /opt/LocalMCP/local-mcp </dev/null >/dev/null 2>&1 &
    fi
    return
  fi

  local appimage_name="LocalMCP-${ver}-linux-x64.AppImage"
  local appimage_dl="${TMP_DIR}/${appimage_name}"
  local install_dir="${HOME}/.local/bin"
  local target_appimage="${install_dir}/LocalMCP.AppImage"

  echo "[LocalMCP] Downloading ${appimage_name} (${tag})..."
  curl -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 -o "$appimage_dl" "${base_url}/${appimage_name}"
  verify_asset_sha256 "$appimage_dl" "$appimage_name" "$base_url" "SHA256SUMS-linux.txt" "$sums_path"

  mkdir -p "$install_dir" "${HOME}/.local/share/applications"
  install -m 0755 "$appimage_dl" "$target_appimage"

  cat > "${HOME}/.local/share/applications/local-mcp.desktop" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=LocalMCP
Name[zh_CN]=本地智控
Comment=Guarded stateless MCP server and desktop client
Exec="${target_appimage}" %U
Terminal=false
Categories=Development;Utility;
MimeType=x-scheme-handler/localmcp;
StartupWMClass=local-mcp
EOF

  echo "[LocalMCP] Installed AppImage to ${target_appimage} (v${ver})."
  if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
    nohup "$target_appimage" </dev/null >/dev/null 2>&1 &
  fi
}

if [ "$OS_NAME" = "Linux" ]; then
  install_linux
  exit 0
fi
if [ "$OS_NAME" != "Darwin" ]; then
  echo "[LocalMCP] Unsupported OS: ${OS_NAME}. Use scripts/install.ps1 on Windows or run: npx localmcp-cli" >&2
  exit 1
fi

ARCH="$(uname -m)"
if [ "$ARCH" != "arm64" ]; then
  echo "[LocalMCP] Currently only Apple Silicon (arm64) desktop builds are published (detected: ${ARCH})." >&2
  echo "[LocalMCP] You can run the cross-platform CLI via: npx localmcp-cli" >&2
  exit 1
fi

echo "[LocalMCP] [1/4] Resolving latest release version..."
FINAL_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" || true)"
TAG="$(printf '%s' "$FINAL_URL" | sed -nE 's#.*/releases/tag/(v[0-9]+\.[0-9]+\.[0-9]+).*#\1#p')"
if [ -z "$TAG" ]; then
  VER_FALLBACK="$(curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/version.json" | sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' | head -n 1)"
  if [ -n "$VER_FALLBACK" ]; then
    TAG="v${VER_FALLBACK}"
  fi
fi
if [ -z "$TAG" ]; then
  echo "[LocalMCP] Failed to resolve latest release tag." >&2
  exit 1
fi
VER="${TAG#v}"

INSTALLED_PKG="/Applications/LocalMCP.app/Contents/Resources/app/package.json"
if [ "${LOCALMCP_FORCE_INSTALL:-0}" != "1" ] && [ -f "$INSTALLED_PKG" ] && [ -d "/Applications/LocalMCP.app/Contents/MacOS" ]; then
  INSTALLED_VER="$(sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' "$INSTALLED_PKG" | head -n 1)"
  if [ "$INSTALLED_VER" = "$VER" ]; then
    echo "[LocalMCP] Already up to date (v${INSTALLED_VER}); refreshing attributes & launching..."
    if [ -w "/Applications/LocalMCP.app" ]; then
      /usr/bin/xattr -cr "/Applications/LocalMCP.app" 2>/dev/null || true
    fi
    open "/Applications/LocalMCP.app"
    exit 0
  fi
fi

ZIP_NAME="LocalMCP-${VER}-mac-arm64.zip"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
ZIP_URL="${BASE_URL}/${ZIP_NAME}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/localmcp-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

ZIP_PATH="${TMP_DIR}/${ZIP_NAME}"
SUMS_PATH="${TMP_DIR}/SHA256SUMS.txt"

echo "[LocalMCP] [2/4] Downloading ${ZIP_NAME} (${TAG})..."
if ! curl -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 -o "$ZIP_PATH" "$ZIP_URL"; then
  echo "[LocalMCP] Interrupted or 416 resume failure; restarting clean download..."
  rm -f "$ZIP_PATH"
  curl -fSL --retry 4 --retry-delay 2 --connect-timeout 15 -o "$ZIP_PATH" "$ZIP_URL"
fi

EXPECTED_HASH=""
if curl -fsSL -o "$SUMS_PATH" "${BASE_URL}/SHA256SUMS.txt" 2>/dev/null; then
  EXPECTED_HASH="$(awk -v target="$ZIP_NAME" '$2 == target || $2 == ("*" target) { print tolower($1); exit }' "$SUMS_PATH" || true)"
fi
if [ -z "$EXPECTED_HASH" ] && curl -fsSL -o "$SUMS_PATH" "${BASE_URL}/SHA256SUMS-mac.txt" 2>/dev/null; then
  EXPECTED_HASH="$(awk -v target="$ZIP_NAME" '$2 == target || $2 == ("*" target) { print tolower($1); exit }' "$SUMS_PATH" || true)"
fi

if [ -n "$EXPECTED_HASH" ]; then
  echo "[LocalMCP] [3/4] Verifying SHA-256..."
  ACTUAL_HASH="$(shasum -a 256 "$ZIP_PATH" | awk '{ print tolower($1) }')"
  if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
    echo "[LocalMCP] Checksum mismatch; cleaning partial archive and retrying cleanly once..."
    rm -f "$ZIP_PATH"
    curl -fSL --retry 4 --retry-delay 2 --connect-timeout 15 -o "$ZIP_PATH" "$ZIP_URL"
    ACTUAL_HASH="$(shasum -a 256 "$ZIP_PATH" | awk '{ print tolower($1) }')"
    if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
      echo "[LocalMCP] SHA-256 verification failed! Expected ${EXPECTED_HASH}, got ${ACTUAL_HASH}." >&2
      exit 1
    fi
  fi
else
  echo "[LocalMCP] Refusing to install without official SHA-256 checksum for ${ZIP_NAME}." >&2
  exit 1
fi

if command -v zipinfo >/dev/null 2>&1; then
  if zipinfo -1 "$ZIP_PATH" | grep -Eq '(^|[\\/])\.\.([\\/]|$)|^/|\\|^[A-Za-z]:'; then
    echo "[LocalMCP] Unsafe path detected inside archive ${ZIP_NAME}." >&2
    exit 1
  fi
fi

EXTRACT_DIR="${TMP_DIR}/extract"
mkdir -p "$EXTRACT_DIR"
echo "[LocalMCP] Extracting app bundle..."
/usr/bin/ditto -x -k "$ZIP_PATH" "$EXTRACT_DIR"

if find "$EXTRACT_DIR" -type l -print0 | /usr/bin/perl -MCwd=abs_path -e '
  my $root = abs_path($ARGV[0]);
  exit 1 unless defined $root;
  local $/ = "\0";
  while (my $line = <STDIN>) {
    chomp $line;
    next unless length $line;
    my $t = abs_path($line);
    if (!defined $t || ($t ne $root && index($t, $root . "/") != 0)) {
      exit 2;
    }
  }
  exit 0;
' "$EXTRACT_DIR"; then
  :
else
  echo "[LocalMCP] Symlink escape detected in extracted bundle." >&2
  exit 1
fi

SRC_APP="$(find "$EXTRACT_DIR" -maxdepth 2 -name '*.app' -type d | head -n 1)"
if [ -z "$SRC_APP" ] || [ ! -d "$SRC_APP/Contents/MacOS" ] || [ ! -f "$SRC_APP/Contents/Resources/app/desktop/main.cjs" ]; then
  echo "[LocalMCP] Invalid .app bundle inside ${ZIP_NAME}." >&2
  exit 1
fi
APP_BASENAME="$(basename "$SRC_APP")"
TARGET_APP="/Applications/${APP_BASENAME}"
STAGE_APP="${TARGET_APP}.staging.$$"
BACKUP_APP="${TARGET_APP}.bak.$$"

osascript -e 'tell application "本地智控" to quit' >/dev/null 2>&1 || true
osascript -e 'tell application "LocalMCP" to quit' >/dev/null 2>&1 || true
sleep 1

echo "[LocalMCP] Installing to ${TARGET_APP}..."
if [ -w "/Applications" ]; then
  rm -rf "$STAGE_APP" "$BACKUP_APP"
  /usr/bin/ditto "$SRC_APP" "$STAGE_APP"
  /usr/bin/xattr -cr "$STAGE_APP" || true
  if [ -e "$TARGET_APP" ]; then
    mv "$TARGET_APP" "$BACKUP_APP"
  fi
  if mv "$STAGE_APP" "$TARGET_APP"; then
    rm -rf "$BACKUP_APP"
  else
    rm -rf "$TARGET_APP" "$STAGE_APP"
    if [ -d "$BACKUP_APP" ]; then mv "$BACKUP_APP" "$TARGET_APP"; fi
    exit 1
  fi
else
  sudo rm -rf "$STAGE_APP" "$BACKUP_APP"
  sudo /usr/bin/ditto "$SRC_APP" "$STAGE_APP"
  sudo /usr/bin/xattr -cr "$STAGE_APP" || true
  if [ -e "$TARGET_APP" ]; then
    sudo mv "$TARGET_APP" "$BACKUP_APP"
  fi
  if sudo mv "$STAGE_APP" "$TARGET_APP"; then
    sudo rm -rf "$BACKUP_APP"
  else
    sudo rm -rf "$TARGET_APP" "$STAGE_APP"
    if [ -d "$BACKUP_APP" ]; then sudo mv "$BACKUP_APP" "$TARGET_APP"; fi
    exit 1
  fi
fi

for vol in /Volumes/本地智控* /Volumes/LocalMCP*; do
  if [ -d "$vol" ]; then
    /usr/bin/hdiutil detach "$vol" -quiet 2>/dev/null || true
  fi
done

echo "[LocalMCP] [4/4] Launching ${TARGET_APP}..."
open "$TARGET_APP"
echo "[LocalMCP] Installed successfully (v${VER})."
