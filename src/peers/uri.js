// Canonical LocalMCP peer pairing URI codec shared across backend, desktop, and UI layers.
export {
  buildLocalMcpJoinUri,
  buildPairingUri,
  buildPeerJoinRequestBody,
  extractLocalMcpMatchesFromText,
  extractLocalMcpUriFromText,
  isSafeLocalMcpOrigin,
  LOCALMCP_PROTOCOL_SCHEME,
  parseLocalMcpUri,
  parsePairingUri,
  toLocalMcpProtocolUri,
  toLocalMcpWebUrl,
} from "../ui/public/peer-uri.js";
