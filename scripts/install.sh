#!/usr/bin/env bash
set -euo pipefail

REPO="${LOCALMCP_REPO:-dlaq/local-mcp}"
OS_NAME="$(uname -s)"
ARCH_RAW="$(uname -m)"
TMP_DIR=""

cleanup_tmp_dir() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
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

install_macos() {
  if [ "$ARCH_RAW" != "arm64" ]; then
    echo "[LocalMCP] Currently only Apple Silicon (arm64) desktop builds are published (detected: ${ARCH_RAW})." >&2
    echo "[LocalMCP] You can run the cross-platform CLI via: npx localmcp-cli" >&2
    exit 1
  fi

  echo "[LocalMCP] Resolving latest release version..."
  local tag ver zip_name base_url zip_url zip_path sums_path extract_dir src_app app_basename target_app
  tag="$(resolve_latest_tag)"
  if [ -z "$tag" ]; then
    echo "[LocalMCP] Failed to resolve latest release tag." >&2
    exit 1
  fi
  ver="${tag#v}"
  zip_name="LocalMCP-${ver}-mac-arm64.zip"
  base_url="https://github.com/${REPO}/releases/download/${tag}"
  zip_url="${base_url}/${zip_name}"

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/localmcp-install.XXXXXX")"
  zip_path="${TMP_DIR}/${zip_name}"
  sums_path="${TMP_DIR}/SHA256SUMS.txt"

  echo "[LocalMCP] Downloading ${zip_name} (${tag})..."
  curl -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 -o "$zip_path" "$zip_url"
  verify_asset_sha256 "$zip_path" "$zip_name" "$base_url" "SHA256SUMS-mac.txt" "$sums_path"

  extract_dir="${TMP_DIR}/extract"
  mkdir -p "$extract_dir"
  echo "[LocalMCP] Extracting app bundle..."
  /usr/bin/ditto -x -k "$zip_path" "$extract_dir"

  src_app="$(find "$extract_dir" -maxdepth 2 -name '*.app' -type d | head -n 1)"
  if [ -z "$src_app" ]; then
    echo "[LocalMCP] No .app bundle found inside ${zip_name}." >&2
    exit 1
  fi
  app_basename="$(basename "$src_app")"
  target_app="/Applications/${app_basename}"

  osascript -e 'tell application "本地智控" to quit' >/dev/null 2>&1 || true
  osascript -e 'tell application "LocalMCP" to quit' >/dev/null 2>&1 || true
  sleep 1

  echo "[LocalMCP] Installing to ${target_app}..."
  if [ -w "/Applications" ]; then
    rm -rf "$target_app"
    /usr/bin/ditto "$src_app" "$target_app"
    /usr/bin/xattr -cr "$target_app" || true
  else
    sudo rm -rf "$target_app"
    sudo /usr/bin/ditto "$src_app" "$target_app"
    sudo /usr/bin/xattr -cr "$target_app" || true
  fi

  for vol in /Volumes/本地智控* /Volumes/LocalMCP*; do
    if [ -d "$vol" ]; then
      /usr/bin/hdiutil detach "$vol" -quiet 2>/dev/null || true
    fi
  done

  echo "[LocalMCP] Launching ${target_app}..."
  open "$target_app"
  echo "[LocalMCP] Installed successfully (v${ver})."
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
    echo "[LocalMCP] Install Node.js 20+ and run: npx -y localmcp-cli"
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
StartupWMClass=local-mcp
EOF

  echo "[LocalMCP] Installed AppImage to ${target_appimage} (v${ver})."
  if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
    nohup "$target_appimage" </dev/null >/dev/null 2>&1 &
  fi
}

case "$OS_NAME" in
  Darwin)
    install_macos
    ;;
  Linux)
    install_linux
    ;;
  *)
    echo "[LocalMCP] Unsupported OS: ${OS_NAME}. Use scripts/install.ps1 on Windows or run: npx localmcp-cli" >&2
    exit 1
    ;;
esac
